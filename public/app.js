const DATA_URL = "./data/set16.json";
const BREAKPOINT_URL = "./data/set16_trait_breakpoints.json";
const TRAIT_TYPES_URL = "./data/set16_trait_origins.json";
const CHAMPION_LOCALE = "en_US";
const CP_SAT_API_URL = "/api/solve/cp-sat";

const MAX_RESULTS = 100;
const MAX_RESULTS_CONSTRAINED = 250;
const MAX_RESULTS_GUARANTEED = 500;
const BASE_BEAM_WIDTH = 420;
const CONSTRAINED_BEAM_WIDTH = 2800;
const CANDIDATE_LIMIT = 82;
const MAX_BOARDS_PER_TRAIT_WEB = 250;
const ENABLE_LOCAL_GUANTEE_SOLVER = false;

const els = {
  modePicker: document.getElementById("modePicker"),
  levelSelect: document.getElementById("levelSelect"),
  sortSelect: document.getElementById("sortSelect"),
  guaranteeToggle: document.getElementById("guaranteeToggle"),
  emblemOriginList: document.getElementById("emblemOriginList"),
  emblemClassList: document.getElementById("emblemClassList"),
  requiredOriginList: document.getElementById("requiredOriginList"),
  requiredClassList: document.getElementById("requiredClassList"),
  unitSearch: document.getElementById("unitSearch"),
  unitCostButtons: document.getElementById("unitCostButtons"),
  unitList: document.getElementById("unitList"),
  statusText: document.getElementById("statusText"),
  resultList: document.getElementById("resultList"),
  resultTemplate: document.getElementById("resultTemplate"),
  debugPanel: document.getElementById("debugPanel"),
  debugLog: document.getElementById("debugLog"),
};

const state = {
  mode: "ryze",
  level: 9,
  sort: "ryzePriority",
  guaranteeWeb: false,
  emblemCounts: new Map(),
  requiredTraits: new Set(),
  unitStateById: new Map(),
  unitSearch: "",
  unitCostFilter: null,
};

const model = {
  champions: [],
  byUnitId: new Map(),
  traits: [],
  traitById: new Map(),
  traitIndex: new Map(),
  originTraitIds: [],
  classTraitIds: [],
  ryzeUnitId: null,
  galioUnitId: null,
  targonTraitId: null,
  demaciaTraitId: null,
  dataPatch: "",
};

let solveQueued = false;
let solveToken = 0;
const DEBUG_QUERY = new URLSearchParams(window.location.search).has("debug");
const debugLines = [];

function debugLog(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  debugLines.push(line);
  if (debugLines.length > 80) debugLines.shift();
  console.log(`[TFT Solver] ${message}`);
  if (els.debugLog) {
    els.debugLog.textContent = debugLines.join("\n");
  }
}

function setStatus(text) {
  if (els.statusText) {
    els.statusText.textContent = text;
  }
}

function requireUiElements() {
  const required = [
    "modePicker",
    "levelSelect",
    "sortSelect",
    "emblemOriginList",
    "emblemClassList",
    "requiredOriginList",
    "requiredClassList",
    "unitSearch",
    "unitCostButtons",
    "unitList",
    "resultList",
    "resultTemplate",
  ];

  const missing = required.filter((key) => !els[key]);
  if (missing.length > 0) {
    throw new Error(
      `Missing DOM elements: ${missing.join(", ")}. Ensure latest public/index.html is being served.`
    );
  }
}

async function fetchJson(url, label) {
  debugLog(`Fetching ${label}: ${url}`);
  const response = await fetch(url);
  debugLog(`${label} response: ${response.status} ${response.statusText}`);

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `${label} failed (${response.status}) at ${url}. Body: ${String(body).slice(0, 180)}`
    );
  }

  try {
    const data = await response.json();
    debugLog(`${label} parsed successfully`);
    return data;
  } catch (error) {
    throw new Error(`${label} JSON parse failed at ${url}: ${error}`);
  }
}

function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeAlphaNum(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function extractDdToken(ddKey) {
  const raw = String(ddKey ?? "").split("/").pop() ?? "";
  return raw.replace(/^TFT\d+_/i, "");
}

function buildChampionSquareUrlMap(championData, patch) {
  const lookup = new Map();

  for (const champ of Object.values(championData?.data ?? {})) {
    const imageFull = champ?.image?.full;
    if (!imageFull) continue;
    const url = `https://ddragon.leagueoflegends.com/cdn/${patch}/img/champion/${imageFull}`;

    const keys = [
      normalizeAlphaNum(champ?.id),
      normalizeAlphaNum(champ?.key),
      normalizeAlphaNum(champ?.name),
    ];

    for (const key of keys) {
      if (key) lookup.set(key, url);
    }
  }

  return lookup;
}

function getUnitState(unitId) {
  return state.unitStateById.get(unitId) ?? 0;
}

function setUnitState(unitId, nextState) {
  state.unitStateById.set(unitId, nextState);
}

function isRyzeLocked(unitId) {
  return state.mode === "ryze" && unitId === model.ryzeUnitId;
}

function cycleUnitState(unitId, delta) {
  const locked = isRyzeLocked(unitId);
  const current = getUnitState(unitId);
  let next;

  if (locked) {
    next = 1;
  } else {
    next = (current + delta + 3) % 3;
  }

  setUnitState(unitId, next);
}

function getTraitCount(traitId) {
  return state.emblemCounts.get(traitId) ?? 0;
}

function setTraitCount(traitId, nextCount) {
  const clamped = Math.max(0, Math.min(9, nextCount));
  if (clamped === 0) {
    state.emblemCounts.delete(traitId);
  } else {
    state.emblemCounts.set(traitId, clamped);
  }
}

function queueSolve() {
  if (solveQueued) return;
  solveQueued = true;
  requestAnimationFrame(() => {
    solveQueued = false;
    runSolve();
  });
}

function makeIcon(url, alt, className) {
  const img = document.createElement("img");
  img.className = className;
  img.loading = "lazy";
  img.decoding = "async";
  img.src = url;
  img.alt = alt;
  return img;
}

function renderSortOptionState() {
  const ryzeSort = els.sortSelect.querySelector("option[value='ryzePriority']");
  if (!ryzeSort) return;
  const enabled = state.mode === "ryze";
  ryzeSort.disabled = !enabled;
  if (!enabled && state.sort === "ryzePriority") {
    state.sort = "costAsc";
    els.sortSelect.value = "costAsc";
  }
}

function renderGuaranteeState() {
  if (!els.guaranteeToggle) return;
  els.guaranteeToggle.checked = state.guaranteeWeb;
}

function isGalio(unit) {
  return unit?.id === model.galioUnitId;
}

function getUnitSlotCost(unit) {
  return isGalio(unit) ? 0 : 1;
}

function applyUnitTraits(counts, unit, delta) {
  for (const idx of unit.traitIndexes) {
    counts[idx] += delta;
  }
}

function isTargonUnit(unit) {
  return Boolean(model.targonTraitId && unit?.traitIds?.includes(model.targonTraitId));
}

function getResultUnitLabel(unit) {
  return isTargonUnit(unit) ? "Targon unit" : unit.name;
}

function getResultUnitIcon(unit) {
  if (isTargonUnit(unit)) {
    return model.traitById.get(model.targonTraitId)?.iconUrl || unit.iconUrl;
  }
  return unit.iconUrl;
}

function unitTraitSignature(unit) {
  return unit.traitIds.slice().sort().join("|");
}

function isDemaciaActive(counts) {
  if (!model.demaciaTraitId) return true;
  const demaciaIdx = model.traitIndex.get(model.demaciaTraitId);
  if (demaciaIdx == null) return true;
  const demaciaNeed = model.traitById.get(model.demaciaTraitId)?.firstBreakpoint ?? 0;
  return (counts[demaciaIdx] ?? 0) >= demaciaNeed;
}

function getSharedNonUniqueTrait(units) {
  if (units.length === 0) return null;
  const shared = new Set(
    units[0].traits.filter((trait) => trait.category !== "unique").map((trait) => trait.id)
  );

  for (let i = 1; i < units.length; i += 1) {
    const next = new Set(
      units[i].traits.filter((trait) => trait.category !== "unique").map((trait) => trait.id)
    );
    for (const traitId of Array.from(shared)) {
      if (!next.has(traitId)) shared.delete(traitId);
    }
    if (shared.size === 0) return null;
  }

  const sharedTraits = Array.from(shared)
    .map((traitId) => model.traitById.get(traitId))
    .filter(Boolean);
  const origins = sharedTraits
    .filter((trait) => trait.category === "origin")
    .sort((a, b) => a.name.localeCompare(b.name));
  if (origins.length > 0) return origins[0];

  const classes = sharedTraits
    .filter((trait) => trait.category === "class")
    .sort((a, b) => a.name.localeCompare(b.name));
  return classes[0] ?? null;
}

function activeTraitWebKey(counts) {
  const parts = [];
  for (let i = 0; i < model.traits.length; i += 1) {
    const trait = model.traits[i];
    if (trait.category === "unique") continue;
    const count = counts[i] ?? 0;
    if (count < trait.firstBreakpoint) continue;
    parts.push(`${trait.id}:${count}`);
  }
  return parts.join("|");
}

function computeFlexSlots(entry, requiredIds, disabledIds) {
  const usedIds = new Set(entry.units.map((unit) => unit.id));
  const candidatePool = model.champions.filter((unit) => !disabledIds.has(unit.id));
  const boardWebKey = activeTraitWebKey(entry.counts);
  const slots = [];

  for (const unit of entry.units) {
    if (requiredIds.has(unit.id)) {
      slots.push({ type: "single", unit });
      continue;
    }

    const baseCounts = entry.counts.slice();
    applyUnitTraits(baseCounts, unit, -1);
    const alternatives = [unit];

    for (const candidate of candidatePool) {
      if (candidate.id === unit.id) continue;
      if (usedIds.has(candidate.id)) continue;
      if (getUnitSlotCost(candidate) !== getUnitSlotCost(unit)) continue;

      const nextCounts = baseCounts.slice();
      applyUnitTraits(nextCounts, candidate, +1);

      if (isGalio(candidate) && !isDemaciaActive(nextCounts)) continue;
      if (!isBoardValid(nextCounts, state.requiredTraits)) continue;

      const stats = getObjective(nextCounts, state.mode);
      if (stats.objective !== entry.objective) continue;
      if (stats.activeOrigins !== entry.activeOrigins) continue;
      if (stats.activeClasses !== entry.activeClasses) continue;
      if (stats.activeNonUnique !== entry.activeNonUnique) continue;
      if (activeTraitWebKey(nextCounts) !== boardWebKey) continue;

      alternatives.push(candidate);
    }

    if (alternatives.length <= 1) {
      slots.push({ type: "single", unit });
      continue;
    }

    const sharedTrait = getSharedNonUniqueTrait(alternatives);
    if (sharedTrait) {
      slots.push({ type: "traitFlex", trait: sharedTrait, options: alternatives });
      continue;
    }

    slots.push({ type: "single", unit });
  }

  return slots;
}

function createLevelOptions() {
  for (let level = 5; level <= 11; level += 1) {
    const option = document.createElement("option");
    option.value = String(level);
    option.textContent = String(level);
    if (level === state.level) option.selected = true;
    els.levelSelect.appendChild(option);
  }
}

function renderModeButtons() {
  for (const btn of els.modePicker.querySelectorAll("button[data-mode]")) {
    btn.classList.toggle("active", btn.dataset.mode === state.mode);
  }
}

function renderCostButtons() {
  if (!els.unitCostButtons) return;
  for (const btn of els.unitCostButtons.querySelectorAll("button[data-cost]")) {
    btn.classList.toggle("active", state.unitCostFilter === btn.dataset.cost);
  }
}

function renderTraitGrid(container, traitIds, countTextFor, activeFor, onLeftClick, onRightClick, titleFor) {
  container.innerHTML = "";
  const fragment = document.createDocumentFragment();

  for (const traitId of traitIds) {
    const trait = model.traitById.get(traitId);
    if (!trait) continue;

    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    if (activeFor(trait)) chip.classList.add("active");
    if (titleFor) chip.title = titleFor(trait);

    const main = document.createElement("span");
    main.className = "chip-main";

    if (trait.iconUrl) {
      main.appendChild(makeIcon(trait.iconUrl, trait.name, "chip-icon"));
    }

    const name = document.createElement("span");
    name.textContent = trait.name;
    main.appendChild(name);

    const count = document.createElement("span");
    count.className = "count";
    count.textContent = countTextFor(trait);

    chip.appendChild(main);
    chip.appendChild(count);

    chip.addEventListener("click", () => onLeftClick(trait));
    chip.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (onRightClick) onRightClick(trait);
    });

    fragment.appendChild(chip);
  }

  container.appendChild(fragment);
}

function renderEmblems() {
  renderTraitGrid(
    els.emblemOriginList,
    model.originTraitIds,
    (trait) => String(getTraitCount(trait.id)),
    (trait) => getTraitCount(trait.id) > 0,
    (trait) => {
      setTraitCount(trait.id, getTraitCount(trait.id) + 1);
      renderEmblems();
      queueSolve();
    },
    (trait) => {
      setTraitCount(trait.id, getTraitCount(trait.id) - 1);
      renderEmblems();
      queueSolve();
    },
    (trait) => `Breakpoint ${trait.firstBreakpoint}. Emblems add +1.`
  );

  renderTraitGrid(
    els.emblemClassList,
    model.classTraitIds,
    (trait) => String(getTraitCount(trait.id)),
    (trait) => getTraitCount(trait.id) > 0,
    (trait) => {
      setTraitCount(trait.id, getTraitCount(trait.id) + 1);
      renderEmblems();
      queueSolve();
    },
    (trait) => {
      setTraitCount(trait.id, getTraitCount(trait.id) - 1);
      renderEmblems();
      queueSolve();
    },
    (trait) => `Breakpoint ${trait.firstBreakpoint}. Emblems add +1.`
  );
}

function renderOrigins() {
  const toggle = (trait) => {
    if (state.requiredTraits.has(trait.id)) {
      state.requiredTraits.delete(trait.id);
    } else {
      state.requiredTraits.add(trait.id);
    }
    renderOrigins();
    queueSolve();
  };

  renderTraitGrid(
    els.requiredOriginList,
    model.originTraitIds,
    (trait) => (state.requiredTraits.has(trait.id) ? "ON" : "OFF"),
    (trait) => state.requiredTraits.has(trait.id),
    toggle
  );

  renderTraitGrid(
    els.requiredClassList,
    model.classTraitIds,
    (trait) => (state.requiredTraits.has(trait.id) ? "ON" : "OFF"),
    (trait) => state.requiredTraits.has(trait.id),
    toggle
  );
}

function renderUnits() {
  const query = slugify(state.unitSearch);
  const costFilter = state.unitCostFilter ? Number(state.unitCostFilter) : null;
  const fragment = document.createDocumentFragment();

  for (const unit of model.champions) {
    if (costFilter != null && unit.cost !== costFilter) continue;
    const searchable = `${unit.name} ${unit.traits.map((t) => t.name).join(" ")}`;
    if (query && !slugify(searchable).includes(query)) continue;

    const card = document.createElement("button");
    card.type = "button";
    card.className = "unit";
    const selectedState = getUnitState(unit.id);

    if (selectedState === 1) card.classList.add("required");
    if (selectedState === 2) card.classList.add("disabled");
    if (isRyzeLocked(unit.id)) card.classList.add("locked");

    const line = document.createElement("div");
    line.className = "unit-line";

    const iconBox = document.createElement("div");
    iconBox.className = "unit-icon-box";

    if (unit.iconUrl) {
      iconBox.appendChild(makeIcon(unit.iconUrl, unit.name, "unit-icon-main"));
    }

    const cost = document.createElement("span");
    cost.className = "unit-icon-cost";
    cost.textContent = String(unit.cost);
    iconBox.appendChild(cost);

    const name = document.createElement("span");
    name.className = "unit-icon-name";
    name.textContent = unit.name;
    iconBox.appendChild(name);

    const traitCol = document.createElement("div");
    traitCol.className = "unit-traits-col";
    for (const trait of unit.traits) {
      const traitTag = document.createElement("span");
      traitTag.className = "unit-trait-tag";
      traitTag.textContent = trait.name;
      traitCol.appendChild(traitTag);
    }

    line.appendChild(iconBox);
    line.appendChild(traitCol);
    card.appendChild(line);

    card.addEventListener("click", () => {
      cycleUnitState(unit.id, +1);
      renderUnits();
      queueSolve();
    });

    card.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      cycleUnitState(unit.id, -1);
      renderUnits();
      queueSolve();
    });

    fragment.appendChild(card);
  }

  els.unitList.innerHTML = "";
  els.unitList.appendChild(fragment);
}

function inferTraitCategory(traitNameSlug, traitId, typeLookup) {
  if (typeLookup.origins.has(traitNameSlug)) return "origin";
  if (typeLookup.classes.has(traitNameSlug)) return "class";
  if (typeLookup.unique.has(traitNameSlug)) return "unique";

  if (traitId.includes("Teamup") || traitId.includes("Unique") || traitId.includes("Trait")) {
    return "unique";
  }

  return "class";
}

function resolveChampionIconUrl(champ, championSquareUrlMap) {
  const nameKey = normalizeAlphaNum(champ.name);
  const token = extractDdToken(champ.ddKey);
  const tokenKey = normalizeAlphaNum(token);
  const primaryName = normalizeAlphaNum(String(champ.name).split("&")[0]);
  const candidates = [nameKey, tokenKey, primaryName];

  for (const key of candidates) {
    if (!key) continue;
    const found = championSquareUrlMap.get(key);
    if (found) return found;
  }

  return champ.icon?.url ?? "";
}

function buildModel(raw, breakpoints, traitTypes, championSquareUrlMap) {
  const typeLookup = {
    origins: new Set(traitTypes.origins || []),
    classes: new Set(traitTypes.classes || []),
    unique: new Set(traitTypes.unique || []),
  };

  const traitById = new Map();

  for (const champ of raw.champions || []) {
    for (const trait of champ.traits || []) {
      if (traitById.has(trait.id)) continue;

      const traitName = String(trait.name || trait.id).trim();
      const slug = slugify(traitName);
      const bp = breakpoints[trait.id] || [1];
      const firstBreakpoint = Number(bp[0]) || 1;

      traitById.set(trait.id, {
        id: trait.id,
        name: traitName,
        slug,
        breakpoints: bp,
        firstBreakpoint,
        iconUrl: trait.icon?.url ?? "",
        category: inferTraitCategory(slug, trait.id, typeLookup),
      });
    }
  }

  const champions = (raw.champions || []).map((champ) => {
    const traits = (champ.traits || []).map((t) => traitById.get(t.id)).filter(Boolean);
    return {
      id: champ.id,
      name: String(champ.name || "").trim(),
      cost: Number(champ.cost || 0),
      iconUrl: resolveChampionIconUrl(champ, championSquareUrlMap),
      traits,
      traitIds: traits.map((t) => t.id),
      traitIndexes: [],
    };
  });

  champions.sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name));

  const traits = Array.from(traitById.values()).sort((a, b) => {
    if (a.category !== b.category) return a.category.localeCompare(b.category);
    return a.name.localeCompare(b.name);
  });

  const traitIndex = new Map(traits.map((trait, i) => [trait.id, i]));

  for (const champ of champions) {
    champ.traitIndexes = champ.traits.map((trait) => traitIndex.get(trait.id));
  }

  const ryze = champions.find((unit) => slugify(unit.name) === "ryze");
  const galio = champions.find((unit) => slugify(unit.name) === "galio");
  const targonTrait = traits.find((trait) => slugify(trait.name) === "targon");
  const demaciaTrait = traits.find((trait) => slugify(trait.name) === "demacia");

  const originTraitIds = traits
    .filter((t) => t.category === "origin")
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => t.id);
  const classTraitIds = traits
    .filter((t) => t.category === "class")
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => t.id);

  return {
    champions,
    byUnitId: new Map(champions.map((u) => [u.id, u])),
    traits,
    traitById,
    traitIndex,
    originTraitIds,
    classTraitIds,
    ryzeUnitId: ryze?.id ?? null,
    galioUnitId: galio?.id ?? null,
    targonTraitId: targonTrait?.id ?? null,
    demaciaTraitId: demaciaTrait?.id ?? null,
    dataPatch: raw.source?.dataDragon?.patch ?? "",
  };
}

function getObjective(counts, mode) {
  let activeOrigins = 0;
  let activeClasses = 0;
  let activeUnique = 0;

  for (let i = 0; i < model.traits.length; i += 1) {
    const trait = model.traits[i];
    if (counts[i] < trait.firstBreakpoint) continue;
    if (trait.category === "origin") activeOrigins += 1;
    else if (trait.category === "class") activeClasses += 1;
    else activeUnique += 1;
  }

  const activeNonUnique = activeOrigins + activeClasses;
  let redundancyPenalty = 0;

  for (let i = 0; i < model.traits.length; i += 1) {
    const trait = model.traits[i];
    if (trait.category === "unique") continue;
    const count = counts[i] ?? 0;
    if (count <= trait.firstBreakpoint) continue;
    const overflow = count - trait.firstBreakpoint;
    const isSingleTier = (trait.breakpoints?.length ?? 0) <= 1;
    redundancyPenalty += overflow * (isSingleTier ? 2 : 1);
  }

  const objective =
    mode === "ryze"
      ? activeOrigins * 10000 + activeNonUnique * 120 + activeUnique * 4
      : activeNonUnique * 10000 + activeOrigins * 250 + activeClasses * 170 + activeUnique * 4;

  return {
    objective,
    activeOrigins,
    activeClasses,
    activeNonUnique,
    redundancyPenalty,
  };
}

function stateHeuristic(counts, mode, requiredTraits) {
  const stats = getObjective(counts, mode);
  let bonus = 0;

  for (const traitId of requiredTraits) {
    const idx = model.traitIndex.get(traitId);
    if (idx == null) continue;
    const trait = model.traitById.get(traitId);
    const count = counts[idx] ?? 0;
    const progress = Math.min(1, count / Math.max(1, trait.firstBreakpoint));
    bonus += progress * 1200;
    if (count >= trait.firstBreakpoint) bonus += 240;
  }

  for (let i = 0; i < model.traits.length; i += 1) {
    const trait = model.traits[i];
    if (trait.category === "unique") continue;
    const count = counts[i] ?? 0;
    const progress = Math.min(1, count / Math.max(1, trait.firstBreakpoint));

    if (mode === "ryze") {
      bonus += (trait.category === "origin" ? 100 : 45) * progress;
    } else {
      bonus += (trait.category === "origin" ? 65 : 85) * progress;
    }
  }

  return stats.objective + bonus - stats.redundancyPenalty * 35;
}

function isBoardValid(counts, requiredTraits) {
  for (const traitId of requiredTraits) {
    const idx = model.traitIndex.get(traitId);
    if (idx == null) return false;
    const trait = model.traitById.get(traitId);
    if ((counts[idx] ?? 0) < trait.firstBreakpoint) return false;
  }

  return true;
}

function boardTraitRows(counts, category) {
  const out = [];

  for (let i = 0; i < model.traits.length; i += 1) {
    const trait = model.traits[i];
    if (trait.category !== category) continue;
    const count = counts[i] ?? 0;
    if (count < trait.firstBreakpoint) continue;
    out.push({
      trait,
      count,
    });
  }

  out.sort((a, b) => b.count - a.count || a.trait.name.localeCompare(b.trait.name));
  return out;
}

function getRequiredUnits() {
  const required = [];
  const disabled = [];

  for (const champ of model.champions) {
    const unitState = getUnitState(champ.id);
    if (unitState === 1) required.push(champ);
    if (unitState === 2) disabled.push(champ);
  }

  if (state.mode === "ryze" && model.ryzeUnitId) {
    const ryze = model.byUnitId.get(model.ryzeUnitId);
    if (ryze && !required.includes(ryze)) required.push(ryze);
  }

  return { required, disabled };
}

function getBaseCounts() {
  const base = new Int16Array(model.traits.length);
  for (const [traitId, count] of state.emblemCounts.entries()) {
    const idx = model.traitIndex.get(traitId);
    if (idx == null) continue;
    base[idx] += count;
  }
  return base;
}

function chooseCandidateUnits(optionalUnits, requiredTraits) {
  const hasConstraints = requiredTraits.size > 0;

  const weighted = optionalUnits
    .map((unit) => {
      let score = 0;
      for (const trait of unit.traits) {
        const bp = Math.max(1, trait.firstBreakpoint);
        if (trait.category === "origin") score += state.mode === "ryze" ? 7 / bp : 4 / bp;
        else if (trait.category === "class") score += state.mode === "ryze" ? 2 / bp : 4.8 / bp;
        else score += 0.4 / bp;

        if (requiredTraits.has(trait.id)) score += 3.5;
      }
      if (state.mode === "ryze" && unit.cost >= 4) score += 0.8;
      return { unit, score };
    })
    .sort((a, b) => b.score - a.score || a.unit.cost - b.unit.cost)
    .map((entry) => entry.unit);

  if (hasConstraints) {
    const isRelevant = (unit) =>
      unit.traits.some(
        (trait) => requiredTraits.has(trait.id)
      );

    const related = [];
    const fallback = [];

    for (const unit of weighted) {
      if (isRelevant(unit)) related.push(unit);
      else fallback.push(unit);
    }

    const fillerBudget = Math.max(18, state.level * 3);
    const selected = related.concat(fallback.slice(0, fillerBudget));
    return selected;
  }

  return weighted.slice(0, CANDIDATE_LIMIT);
}

function boardSignature(units) {
  return units
    .map((unit) => unit.id)
    .sort()
    .join("|");
}

function compareByModePriority(a, b) {
  if (state.mode === "ryze") {
    return (
      b.activeOrigins - a.activeOrigins ||
      b.activeClasses - a.activeClasses ||
      b.activeNonUnique - a.activeNonUnique ||
      a.redundancyPenalty - b.redundancyPenalty ||
      b.objective - a.objective
    );
  }

  return (
    b.activeNonUnique - a.activeNonUnique ||
    b.activeOrigins - a.activeOrigins ||
    b.activeClasses - a.activeClasses ||
    a.redundancyPenalty - b.redundancyPenalty ||
    b.objective - a.objective
  );
}

function enumerateCombinations(items, choose, onCombo) {
  if (choose < 0 || choose > items.length) return;
  if (choose === 0) {
    onCombo([]);
    return;
  }

  const picked = [];
  const walk = (start, left) => {
    if (left === 0) {
      onCombo(picked.slice());
      return;
    }

    for (let i = start; i <= items.length - left; i += 1) {
      picked.push(items[i]);
      walk(i + 1, left - 1);
      picked.pop();
    }
  };

  walk(0, choose);
}

function exactTraitSetBoards({
  optionalUnits,
  optionalGalio,
  baseCounts,
  baseCost,
  required,
  requiredTraits,
  slotsLeft,
  maxBoards,
}) {
  if (slotsLeft < 0) return [];

  const reqTraits = Array.from(requiredTraits).map((traitId) => {
    const idx = model.traitIndex.get(traitId);
    const trait = model.traitById.get(traitId);
    return {
      traitId,
      idx,
      need: trait?.firstBreakpoint ?? 1,
    };
  });

  const weighted = optionalUnits
    .slice()
    .sort((a, b) => {
      const aHits = a.traits.reduce((sum, trait) => sum + (requiredTraits.has(trait.id) ? 1 : 0), 0);
      const bHits = b.traits.reduce((sum, trait) => sum + (requiredTraits.has(trait.id) ? 1 : 0), 0);
      return bHits - aHits || a.cost - b.cost || a.name.localeCompare(b.name);
    });

  const reqCountSize = reqTraits.length;
  const candidateSize = weighted.length;
  const reqTraitPosById = new Map(reqTraits.map((item, i) => [item.traitId, i]));
  const suffix = Array.from({ length: candidateSize + 1 }, () => new Uint16Array(reqCountSize));

  for (let i = candidateSize - 1; i >= 0; i -= 1) {
    suffix[i].set(suffix[i + 1]);
    for (const trait of weighted[i].traits) {
      const pos = reqTraitPosById.get(trait.id);
      if (pos != null) suffix[i][pos] += 1;
    }
  }

  const reqCounts = new Uint8Array(reqCountSize);
  for (let i = 0; i < reqCountSize; i += 1) {
    const traitIdx = reqTraits[i].idx;
    reqCounts[i] = traitIdx != null ? baseCounts[traitIdx] ?? 0 : 0;
  }

  const demaciaIdx =
    model.demaciaTraitId != null ? model.traitIndex.get(model.demaciaTraitId) : null;
  const demaciaRequired =
    model.demaciaTraitId != null ? model.traitById.get(model.demaciaTraitId)?.firstBreakpoint ?? 0 : 0;

  const counts = baseCounts.slice();
  const chosenUnits = [];
  const results = [];

  const isReqSatisfied = () => {
    for (let i = 0; i < reqCountSize; i += 1) {
      if (reqCounts[i] < reqTraits[i].need) return false;
    }
    return true;
  };

  const pushResult = (units, boardCounts, boardCost) => {
    const stats = getObjective(boardCounts, state.mode);
    results.push({
      units: units.slice().sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name)),
      cost: boardCost,
      counts: boardCounts.slice(),
      objective: stats.objective,
      activeOrigins: stats.activeOrigins,
      activeClasses: stats.activeClasses,
      activeNonUnique: stats.activeNonUnique,
      redundancyPenalty: stats.redundancyPenalty,
      origins: boardTraitRows(boardCounts, "origin"),
      classes: boardTraitRows(boardCounts, "class"),
    });
  };

  const dfs = (start, left) => {
    if (results.length >= maxBoards) return;

    for (let k = 0; k < reqCountSize; k += 1) {
      if (reqCounts[k] >= reqTraits[k].need) continue;
      const maxAdditional = Math.min(suffix[start][k], left);
      if (reqCounts[k] + maxAdditional < reqTraits[k].need) return;
    }

    if (left === 0) {
      if (!isReqSatisfied()) return;

      const pickedUnits = required.concat(chosenUnits);
      const boardCost = baseCost + chosenUnits.reduce((sum, unit) => sum + unit.cost, 0);
      pushResult(pickedUnits, counts, boardCost);

      if (optionalGalio && !pickedUnits.some((unit) => unit.id === optionalGalio.id)) {
        const withGalioCounts = counts.slice();
        for (const idx of optionalGalio.traitIndexes) {
          withGalioCounts[idx] += 1;
        }
        if (demaciaIdx != null && (withGalioCounts[demaciaIdx] ?? 0) < demaciaRequired) {
          return;
        }
        pushResult(pickedUnits.concat(optionalGalio), withGalioCounts, boardCost + optionalGalio.cost);
      }
      return;
    }

    for (let i = start; i <= candidateSize - left; i += 1) {
      const unit = weighted[i];
      chosenUnits.push(unit);

      for (const idx of unit.traitIndexes) {
        counts[idx] += 1;
      }
      for (const trait of unit.traits) {
        const pos = reqTraitPosById.get(trait.id);
        if (pos != null) reqCounts[pos] += 1;
      }

      dfs(i + 1, left - 1);

      for (const idx of unit.traitIndexes) {
        counts[idx] -= 1;
      }
      for (const trait of unit.traits) {
        const pos = reqTraitPosById.get(trait.id);
        if (pos != null) reqCounts[pos] -= 1;
      }

      chosenUnits.pop();
      if (results.length >= maxBoards) return;
    }
  };

  dfs(0, slotsLeft);
  return results;
}

function solveRyzeTraitWebGuaranteed({
  optionalUnits,
  optionalGalio,
  baseCounts,
  baseCost,
  required,
  requiredTraits,
  slotsLeft,
}) {
  const originTraitIds = model.originTraitIds.slice();
  const allTraitUnitAvail = new Map(model.traits.map((trait) => [trait.id, 0]));
  const traitUnitAvail = new Map(originTraitIds.map((traitId) => [traitId, 0]));
  for (const unit of optionalUnits) {
    for (const trait of unit.traits) {
      if (allTraitUnitAvail.has(trait.id)) {
        allTraitUnitAvail.set(trait.id, (allTraitUnitAvail.get(trait.id) ?? 0) + 1);
      }
      if (!traitUnitAvail.has(trait.id)) continue;
      traitUnitAvail.set(trait.id, (traitUnitAvail.get(trait.id) ?? 0) + 1);
    }
  }
  const maxRelevantTraitsPerUnit = Math.max(
    1,
    ...optionalUnits.map(
      (unit) => unit.traits.filter((trait) => trait.category === "origin" || trait.category === "class").length
    )
  );

  const baseActiveOrigins = new Set();
  for (const traitId of originTraitIds) {
    const idx = model.traitIndex.get(traitId);
    if (idx == null) continue;
    const trait = model.traitById.get(traitId);
    if ((baseCounts[idx] ?? 0) >= trait.firstBreakpoint) {
      baseActiveOrigins.add(traitId);
    }
  }

  const requiredOriginIds = new Set(
    Array.from(requiredTraits).filter((traitId) => model.traitById.get(traitId)?.category === "origin")
  );

  const mandatoryOrigins = new Set([...baseActiveOrigins, ...requiredOriginIds]);
  const viableOrigins = originTraitIds.filter((traitId) => {
    const trait = model.traitById.get(traitId);
    const idx = model.traitIndex.get(traitId);
    const current = idx == null ? 0 : (baseCounts[idx] ?? 0);
    const available = traitUnitAvail.get(traitId) ?? 0;
    return current + Math.min(slotsLeft, available) >= trait.firstBreakpoint;
  });

  for (const traitId of mandatoryOrigins) {
    if (!viableOrigins.includes(traitId)) {
      debugLog(`Guaranteed trait-web: mandatory origin ${traitId} is not reachable.`);
      return { results: [], guaranteed: true, targetOriginCount: 0, websChecked: 0 };
    }
  }

  const optionalOrigins = viableOrigins.filter((traitId) => !mandatoryOrigins.has(traitId));
  const minTarget = mandatoryOrigins.size;
  const maxTarget = viableOrigins.length;
  let collected = [];
  let targetOriginCount = 0;
  let websChecked = 0;

  for (let target = maxTarget; target >= minTarget; target -= 1) {
    const needExtra = target - mandatoryOrigins.size;
    if (needExtra < 0 || needExtra > optionalOrigins.length) continue;

    const perTargetBoards = [];
    enumerateCombinations(optionalOrigins, needExtra, (pickedOrigins) => {
      const targetOrigins = new Set([...mandatoryOrigins, ...pickedOrigins]);
      const req = new Set(requiredTraits);
      for (const traitId of targetOrigins) req.add(traitId);
      websChecked += 1;

      let impossible = false;
      let deficitSum = 0;
      for (const traitId of req) {
        const idx = model.traitIndex.get(traitId);
        const trait = model.traitById.get(traitId);
        if (idx == null || !trait) {
          impossible = true;
          break;
        }
        const base = baseCounts[idx] ?? 0;
        const need = Math.max(0, trait.firstBreakpoint - base);
        if (need <= 0) continue;
        const avail = allTraitUnitAvail.get(traitId) ?? 0;
        if (avail < need) {
          impossible = true;
          break;
        }
        deficitSum += need;
      }

      if (impossible || deficitSum > slotsLeft * maxRelevantTraitsPerUnit) {
        return;
      }

      const boards = exactTraitSetBoards({
        optionalUnits,
        optionalGalio,
        baseCounts,
        baseCost,
        required,
        requiredTraits: req,
        slotsLeft,
        maxBoards: MAX_BOARDS_PER_TRAIT_WEB,
      });

      if (boards.length > 0) {
        perTargetBoards.push(...boards);
      }
    });

    if (perTargetBoards.length > 0) {
      collected = perTargetBoards;
      targetOriginCount = target;
      break;
    }
  }

  debugLog(
    `Guaranteed trait-web checked ${websChecked} origin webs; best guaranteed origin count ${targetOriginCount}; boards ${collected.length}.`
  );

  return {
    results: collected,
    guaranteed: true,
    targetOriginCount,
    websChecked,
  };
}

function collectCandidateBoards({
  optionalUnits,
  optionalGalio,
  baseCounts,
  baseCost,
  required,
  requiredTraits,
  beamWidth,
  slotsLeft,
}) {
  let beam = [
    {
      counts: baseCounts,
      cost: baseCost,
      chosen: [],
      nextPos: 0,
      heuristic: stateHeuristic(baseCounts, state.mode, requiredTraits),
    },
  ];

  for (let step = 0; step < slotsLeft; step += 1) {
    const remaining = slotsLeft - step - 1;
    const next = [];

    for (const current of beam) {
      const maxPos = optionalUnits.length - remaining;
      for (let pos = current.nextPos; pos < maxPos; pos += 1) {
        const unit = optionalUnits[pos];
        const counts = current.counts.slice();

        for (const idx of unit.traitIndexes) {
          counts[idx] += 1;
        }

        next.push({
          counts,
          cost: current.cost + unit.cost,
          chosen: current.chosen.concat(unit.id),
          nextPos: pos + 1,
          heuristic: stateHeuristic(counts, state.mode, requiredTraits),
        });
      }
    }

    if (next.length === 0) {
      beam = [];
      break;
    }

    next.sort((a, b) => b.heuristic - a.heuristic || a.cost - b.cost);
    beam = next.slice(0, beamWidth);
  }

  const results = [];
  const demaciaIdx =
    model.demaciaTraitId != null ? model.traitIndex.get(model.demaciaTraitId) : null;
  const demaciaRequired =
    model.demaciaTraitId != null ? model.traitById.get(model.demaciaTraitId)?.firstBreakpoint ?? 0 : 0;

  const pushBoard = (pickedUnits, counts, cost) => {
    const slotCount = pickedUnits.reduce((sum, unit) => sum + getUnitSlotCost(unit), 0);
    if (slotCount !== state.level) return;
    if (!isBoardValid(counts, requiredTraits)) return;

    const stats = getObjective(counts, state.mode);
    const origins = boardTraitRows(counts, "origin");
    const classes = boardTraitRows(counts, "class");

    results.push({
      units: pickedUnits.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name)),
      cost,
      counts,
      objective: stats.objective,
      activeOrigins: stats.activeOrigins,
      activeClasses: stats.activeClasses,
      activeNonUnique: stats.activeNonUnique,
      redundancyPenalty: stats.redundancyPenalty,
      origins,
      classes,
    });
  };

  for (const stateItem of beam) {
    const pickedUnits = required.concat(
      stateItem.chosen.map((unitId) => model.byUnitId.get(unitId)).filter(Boolean)
    );
    pushBoard(pickedUnits, stateItem.counts, stateItem.cost);

    if (optionalGalio && !pickedUnits.some((unit) => unit.id === optionalGalio.id)) {
      const countsWithGalio = stateItem.counts.slice();
      for (const idx of optionalGalio.traitIndexes) {
        countsWithGalio[idx] += 1;
      }

      if (demaciaIdx != null && (countsWithGalio[demaciaIdx] ?? 0) < demaciaRequired) {
        continue;
      }

      pushBoard(pickedUnits.concat(optionalGalio), countsWithGalio, stateItem.cost + optionalGalio.cost);
    }
  }

  return results;
}

function exactConstrainedFallback({
  optionalUnits,
  optionalGalio,
  baseCounts,
  baseCost,
  required,
  requiredTraits,
  slotsLeft,
}) {
  if (slotsLeft < 0) return [];
  const weighted = optionalUnits
    .slice()
    .sort((a, b) => {
      const aHits = a.traits.reduce((sum, trait) => sum + (requiredTraits.has(trait.id) ? 1 : 0), 0);
      const bHits = b.traits.reduce((sum, trait) => sum + (requiredTraits.has(trait.id) ? 1 : 0), 0);
      const aScore = a.traits.reduce(
        (sum, trait) => sum + (requiredTraits.has(trait.id) ? 2 / Math.max(1, trait.firstBreakpoint) : 0),
        0
      );
      const bScore = b.traits.reduce(
        (sum, trait) => sum + (requiredTraits.has(trait.id) ? 2 / Math.max(1, trait.firstBreakpoint) : 0),
        0
      );
      return bHits - aHits || bScore - aScore || a.cost - b.cost || a.name.localeCompare(b.name);
    });
  const candidates = weighted;

  const reqTraits = Array.from(requiredTraits).map((traitId) => {
    const idx = model.traitIndex.get(traitId);
    const trait = model.traitById.get(traitId);
    return {
      traitId,
      idx,
      need: trait?.firstBreakpoint ?? 1,
    };
  });

  const reqCountSize = reqTraits.length;
  const candidateSize = candidates.length;
  const suffix = Array.from({ length: candidateSize + 1 }, () => new Uint16Array(reqCountSize));
  const reqTraitPosById = new Map(reqTraits.map((item, i) => [item.traitId, i]));

  for (let i = candidateSize - 1; i >= 0; i -= 1) {
    suffix[i].set(suffix[i + 1]);
    for (const trait of candidates[i].traits) {
      const pos = reqTraitPosById.get(trait.id);
      if (pos != null) suffix[i][pos] += 1;
    }
  }

  const reqCounts = new Uint8Array(reqCountSize);
  for (let i = 0; i < reqCountSize; i += 1) {
    const traitIdx = reqTraits[i].idx;
    reqCounts[i] = traitIdx != null ? baseCounts[traitIdx] ?? 0 : 0;
  }

  const demaciaIdx =
    model.demaciaTraitId != null ? model.traitIndex.get(model.demaciaTraitId) : null;
  const demaciaRequired =
    model.demaciaTraitId != null ? model.traitById.get(model.demaciaTraitId)?.firstBreakpoint ?? 0 : 0;

  const chosenUnits = [];
  const counts = baseCounts.slice();
  const results = [];
  const chooseCount = (() => {
    let k = slotsLeft;
    let n = candidateSize;
    if (k < 0 || k > n) return 0;
    if (k === 0 || k === n) return 1;
    k = Math.min(k, n - k);
    let out = 1;
    for (let i = 1; i <= k; i += 1) {
      out = (out * (n - k + i)) / i;
      if (!Number.isFinite(out) || out > 1e12) return 1e12;
    }
    return out;
  })();
  const exhaustiveMode = chooseCount <= 2500000;
  const deadline = exhaustiveMode ? Number.POSITIVE_INFINITY : performance.now() + 8500;
  const maxExplored = exhaustiveMode ? Number.POSITIVE_INFINITY : 8000000;
  const maxCollected = exhaustiveMode ? Number.POSITIVE_INFINITY : 10000;
  let explored = 0;
  let aborted = false;

  const isReqSatisfied = () => {
    for (let i = 0; i < reqCountSize; i += 1) {
      if (reqCounts[i] < reqTraits[i].need) return false;
    }
    return true;
  };

  const pushResult = (units, boardCounts, boardCost) => {
    const stats = getObjective(boardCounts, state.mode);
    results.push({
      units: units.slice().sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name)),
      cost: boardCost,
      counts: boardCounts.slice(),
      objective: stats.objective,
      activeOrigins: stats.activeOrigins,
      activeClasses: stats.activeClasses,
      activeNonUnique: stats.activeNonUnique,
      redundancyPenalty: stats.redundancyPenalty,
      origins: boardTraitRows(boardCounts, "origin"),
      classes: boardTraitRows(boardCounts, "class"),
    });
  };

  const dfs = (start, left) => {
    if (results.length >= maxCollected) return;
    if (performance.now() > deadline) {
      aborted = true;
      return;
    }
    explored += 1;
    if (explored > maxExplored) {
      aborted = true;
      return;
    }

    for (let k = 0; k < reqCountSize; k += 1) {
      if (reqCounts[k] >= reqTraits[k].need) continue;
      const maxAdditional = Math.min(suffix[start][k], left);
      if (reqCounts[k] + maxAdditional < reqTraits[k].need) return;
    }

    if (left === 0) {
      if (!isReqSatisfied()) return;

      const pickedUnits = required.concat(chosenUnits);
      const boardCost = baseCost + chosenUnits.reduce((sum, unit) => sum + unit.cost, 0);
      pushResult(pickedUnits, counts, boardCost);

      if (optionalGalio && !pickedUnits.some((unit) => unit.id === optionalGalio.id)) {
        const withGalioCounts = counts.slice();
        for (const idx of optionalGalio.traitIndexes) {
          withGalioCounts[idx] += 1;
        }

        if (demaciaIdx != null && (withGalioCounts[demaciaIdx] ?? 0) < demaciaRequired) {
          return;
        }

        pushResult(pickedUnits.concat(optionalGalio), withGalioCounts, boardCost + optionalGalio.cost);
      }
      return;
    }

    for (let i = start; i <= candidateSize - left; i += 1) {
      const unit = candidates[i];
      chosenUnits.push(unit);

      for (const idx of unit.traitIndexes) {
        counts[idx] += 1;
      }
      for (const trait of unit.traits) {
        const pos = reqTraitPosById.get(trait.id);
        if (pos != null) reqCounts[pos] += 1;
      }

      dfs(i + 1, left - 1);

      for (const idx of unit.traitIndexes) {
        counts[idx] -= 1;
      }
      for (const trait of unit.traits) {
        const pos = reqTraitPosById.get(trait.id);
        if (pos != null) reqCounts[pos] -= 1;
      }
      chosenUnits.pop();

      if (results.length >= maxCollected || performance.now() > deadline) break;
    }
  };

  dfs(0, slotsLeft);
  debugLog(
    `Exact constrained search (${exhaustiveMode ? "exhaustive" : "bounded"}) explored ${explored} states from C(${candidateSize}, ${slotsLeft})≈${Math.round(
      chooseCount
    )} and found ${results.length} boards${aborted ? " (aborted by limits)" : ""}.`
  );
  return {
    results,
    aborted,
    exhaustiveMode,
    explored,
    candidateSize,
    chooseCount,
  };
}

function runSolver() {
  const level = state.level;
  const { required, disabled } = getRequiredUnits();
  const requiredSlots = required.reduce((sum, unit) => sum + getUnitSlotCost(unit), 0);
  const requiredIds = new Set(required.map((unit) => unit.id));
  const disabledIds = new Set(disabled.map((unit) => unit.id));

  if (requiredSlots > level) {
    return {
      error: `Required units need ${requiredSlots} slots, but level ${level} only has ${level}.`,
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  const requiredTraits = new Set(state.requiredTraits);
  const displayLimit = state.guaranteeWeb && state.mode === "ryze"
    ? MAX_RESULTS_GUARANTEED
    : requiredTraits.size > 0
      ? MAX_RESULTS_CONSTRAINED
      : MAX_RESULTS;

  const optionalUnitsRaw = model.champions.filter(
    (unit) => !requiredIds.has(unit.id) && !disabledIds.has(unit.id)
  );
  const optionalGalio = optionalUnitsRaw.find((unit) => isGalio(unit)) ?? null;
  const optionalNonGalio = optionalUnitsRaw.filter((unit) => !isGalio(unit));
  const optionalUnits = chooseCandidateUnits(optionalNonGalio, requiredTraits);
  const beamWidth = requiredTraits.size > 0 ? CONSTRAINED_BEAM_WIDTH : BASE_BEAM_WIDTH;

  const baseCounts = getBaseCounts();
  for (const unit of required) {
    for (const idx of unit.traitIndexes) {
      baseCounts[idx] += 1;
    }
  }

  const baseCost = required.reduce((sum, unit) => sum + unit.cost, 0);
  const slotsLeft = level - requiredSlots;
  let constrainedExactExhaustive = true;
  let constrainedSearchAborted = false;
  let guaranteedTraitWeb = false;
  let guaranteedOriginCount = null;
  let guaranteedWebsChecked = null;

  let results;
  if (ENABLE_LOCAL_GUANTEE_SOLVER && state.mode === "ryze" && state.guaranteeWeb) {
    const guaranteed = solveRyzeTraitWebGuaranteed({
      optionalUnits: optionalNonGalio,
      optionalGalio,
      baseCounts,
      baseCost,
      required,
      requiredTraits,
      slotsLeft,
    });
    results = guaranteed.results;
    guaranteedTraitWeb = guaranteed.guaranteed;
    guaranteedOriginCount = guaranteed.targetOriginCount;
    guaranteedWebsChecked = guaranteed.websChecked;

    if (results.length === 0) {
      debugLog("Guaranteed trait-web found no boards. Falling back to constrained exact+beam.");
      results = null;
      guaranteedTraitWeb = false;
    }
  }

  if (!results && requiredTraits.size > 0) {
    debugLog("Running exact constrained search as primary path.");
    const exactOutcome = exactConstrainedFallback({
      optionalUnits: optionalNonGalio,
      optionalGalio,
      baseCounts,
      baseCost,
      required,
      requiredTraits,
      slotsLeft,
    });
    results = exactOutcome.results;
    constrainedExactExhaustive = exactOutcome.exhaustiveMode;
    constrainedSearchAborted = exactOutcome.aborted;

    const shouldSupplement = exactOutcome.aborted || !exactOutcome.exhaustiveMode;
    if (shouldSupplement) {
      const rescueBeamWidth = Math.max(12000, beamWidth * 4);
      debugLog(
        `Exact constrained search was not exhaustive. Running supplemental beam search with full pool (${optionalNonGalio.length}) and beam ${rescueBeamWidth}.`
      );
      const beamResults = collectCandidateBoards({
        optionalUnits: optionalNonGalio,
        optionalGalio,
        baseCounts,
        baseCost,
        required,
        requiredTraits,
        beamWidth: rescueBeamWidth,
        slotsLeft,
      });
      debugLog(`Supplemental beam produced ${beamResults.length} boards.`);
      results = results.concat(beamResults);
    }

    if (results.length === 0) {
      const rescueBeamWidth = Math.max(10000, beamWidth * 4);
      debugLog(
        `Exact constrained search found 0 boards. Retrying beam search with full pool (${optionalNonGalio.length}) and beam ${rescueBeamWidth}.`
      );
      results = collectCandidateBoards({
        optionalUnits: optionalNonGalio,
        optionalGalio,
        baseCounts,
        baseCost,
        required,
        requiredTraits,
        beamWidth: rescueBeamWidth,
        slotsLeft,
      });
    }
  } else if (!results) {
    results = collectCandidateBoards({
      optionalUnits,
      optionalGalio,
      baseCounts,
      baseCost,
      required,
      requiredTraits,
      beamWidth,
      slotsLeft,
    });
  }

  results.sort(
    (a, b) =>
      b.objective - a.objective ||
      a.redundancyPenalty - b.redundancyPenalty ||
      a.cost - b.cost
  );
  const deduped = [];
  const seen = new Set();
  for (const entry of results) {
    const signature = boardSignature(entry.units);
    if (seen.has(signature)) continue;
    seen.add(signature);
    deduped.push(entry);
  }

  if (deduped.length === 0) {
    return {
      error: "No valid board found with these constraints.",
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  let shortlisted = deduped.slice();

  shortlisted.sort((a, b) => {
    const modePriority = compareByModePriority(a, b);
    if (modePriority !== 0) return modePriority;

    if (state.sort === "costDesc") {
      return (
        b.cost - a.cost ||
        a.redundancyPenalty - b.redundancyPenalty ||
        b.objective - a.objective
      );
    }

    return (
      a.cost - b.cost ||
      a.redundancyPenalty - b.redundancyPenalty ||
      b.objective - a.objective
    );
  });

  return {
    results: shortlisted.slice(0, displayLimit),
    totalFound: shortlisted.length,
    truncated: shortlisted.length > displayLimit,
    topObjective: deduped[0].objective,
    guaranteedTraitWeb,
    guaranteedOriginCount,
    guaranteedWebsChecked,
    constrainedExactExhaustive,
    constrainedSearchAborted,
    requiredIds,
    disabledIds,
  };
}

function appendSingleResultTile(parent, unit) {
  const tile = document.createElement("div");
  tile.className = "unit-tile";
  const iconUrl = getResultUnitIcon(unit);
  const label = getResultUnitLabel(unit);

  if (iconUrl) {
    tile.appendChild(makeIcon(iconUrl, label, "unit-tile-icon"));
  } else {
    const fallback = document.createElement("div");
    fallback.className = "unit-tile-icon unit-tile-fallback";
    fallback.textContent = label.charAt(0);
    tile.appendChild(fallback);
  }

  const cost = document.createElement("span");
  cost.className = "unit-tile-cost";
  cost.textContent = String(unit.cost);
  tile.appendChild(cost);

  const name = document.createElement("span");
  name.className = "unit-tile-name";
  name.textContent = label;
  tile.appendChild(name);

  parent.appendChild(tile);
}

function compactUnitLabel(unit) {
  const shortName = unit.name.length > 6 ? `${unit.name.slice(0, 5)}.` : unit.name;
  return `${shortName} ${unit.cost}`;
}

function appendSplitResultTile(parent, leftUnit, rightUnit) {
  const tile = document.createElement("div");
  tile.className = "unit-tile unit-tile-split";

  const leftIcon = getResultUnitIcon(leftUnit);
  if (leftIcon) {
    tile.appendChild(makeIcon(leftIcon, leftUnit.name, "unit-tile-icon split-left"));
  } else {
    const fallback = document.createElement("div");
    fallback.className = "unit-tile-icon unit-tile-fallback split-left";
    fallback.textContent = leftUnit.name.charAt(0);
    tile.appendChild(fallback);
  }

  const rightIcon = getResultUnitIcon(rightUnit);
  if (rightIcon) {
    tile.appendChild(makeIcon(rightIcon, rightUnit.name, "unit-tile-icon split-right"));
  } else {
    const fallback = document.createElement("div");
    fallback.className = "unit-tile-icon unit-tile-fallback split-right";
    fallback.textContent = rightUnit.name.charAt(0);
    tile.appendChild(fallback);
  }

  const leftLabel = document.createElement("span");
  leftLabel.className = "unit-split-label split-label-left";
  leftLabel.textContent = compactUnitLabel(leftUnit);
  tile.appendChild(leftLabel);

  const rightLabel = document.createElement("span");
  rightLabel.className = "unit-split-label split-label-right";
  rightLabel.textContent = compactUnitLabel(rightUnit);
  tile.appendChild(rightLabel);

  parent.appendChild(tile);
}

function appendTraitFlexTile(parent, trait, options) {
  const tile = document.createElement("div");
  tile.className = "unit-tile unit-tile-flex";
  tile.title = options
    .slice()
    .sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name))
    .map((unit) => `${unit.name} (${unit.cost})`)
    .join(", ");

  if (trait.iconUrl) {
    tile.appendChild(makeIcon(trait.iconUrl, `${trait.name} unit`, "unit-tile-icon"));
  } else {
    const fallback = document.createElement("div");
    fallback.className = "unit-tile-icon unit-tile-fallback";
    fallback.textContent = trait.name.charAt(0);
    tile.appendChild(fallback);
  }

  const count = document.createElement("span");
  count.className = "unit-flex-count";
  count.textContent = String(options.length);
  tile.appendChild(count);

  const name = document.createElement("span");
  name.className = "unit-tile-name";
  name.textContent = `${trait.name.toUpperCase()} UNIT`;
  tile.appendChild(name);

  parent.appendChild(tile);
}

function renderResults(outcome) {
  els.resultList.innerHTML = "";

  if (outcome.error) {
    setStatus(outcome.error);
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Adjust required units, traits, disabled units, or emblems and try again.";
    els.resultList.appendChild(empty);
    return;
  }

  const modeLabel = state.mode === "ryze" ? "Ryze" : "Bronze";
  const countLabel = outcome.truncated
    ? `${outcome.results.length}/${outcome.totalFound} boards shown`
    : `${outcome.results.length} boards shown`;
  const searchLabel = outcome.cpSatExact
    ? `cp-sat exact (${outcome.guaranteedOriginCount} origins${outcome.guaranteedWebsChecked ? ` • class buckets ${outcome.guaranteedWebsChecked}` : ""})`
    : outcome.guaranteedTraitWeb
      ? `trait-web exact (${outcome.guaranteedOriginCount} origins, ${outcome.guaranteedWebsChecked} webs)`
    : state.requiredTraits.size > 0
      ? outcome.constrainedExactExhaustive
        ? "exact"
        : outcome.constrainedSearchAborted
          ? "bounded+beam (partial)"
          : "bounded+beam"
      : "beam";
  setStatus(`${countLabel} • ${modeLabel} objective ${outcome.topObjective} • ${searchLabel}`);

  outcome.results.forEach((entry) => {
    const node = els.resultTemplate.content.firstElementChild.cloneNode(true);
    node.querySelector(".result-title").textContent = `ORIGINS ${entry.activeOrigins}  |  CLASSES ${entry.activeClasses}  |  TOTAL COST ${entry.cost}`;
    const scorePill = node.querySelector(".score-pill");
    if (scorePill) scorePill.remove();
    const metaRow = node.querySelector(".meta-row");
    if (metaRow) metaRow.remove();

    const unitRow = node.querySelector(".unit-row");
    const flexSlots = computeFlexSlots(
      entry,
      outcome.requiredIds ?? new Set(),
      outcome.disabledIds ?? new Set()
    );

    for (const slot of flexSlots) {
      if (slot.type === "traitFlex") {
        appendTraitFlexTile(unitRow, slot.trait, slot.options);
        continue;
      }

      if (slot.type === "splitPair") {
        appendSplitResultTile(unitRow, slot.units[0], slot.units[1]);
        continue;
      }

      appendSingleResultTile(unitRow, slot.unit);
    }

    const originsRow = node.querySelector(".origins-row");
    if (entry.origins.length === 0) {
      const empty = document.createElement("span");
      empty.className = "pill";
      empty.textContent = "No active origins";
      originsRow.appendChild(empty);
    } else {
      for (const row of entry.origins) {
        const pill = document.createElement("span");
        pill.className = "pill origin-pill";
        if (row.trait.iconUrl) {
          pill.appendChild(makeIcon(row.trait.iconUrl, row.trait.name, "mini-icon"));
        }
        const txt = document.createElement("span");
        txt.textContent = `${row.trait.name} ${row.count}/${row.trait.firstBreakpoint}`;
        pill.appendChild(txt);
        originsRow.appendChild(pill);
      }
    }

    const classesRow = node.querySelector(".classes-row");
    if (entry.classes.length === 0) {
      const empty = document.createElement("span");
      empty.className = "pill";
      empty.textContent = "No active classes";
      classesRow.appendChild(empty);
    } else {
      for (const row of entry.classes) {
        const pill = document.createElement("span");
        pill.className = "pill class-pill";
        if (row.trait.iconUrl) {
          pill.appendChild(makeIcon(row.trait.iconUrl, row.trait.name, "mini-icon"));
        }
        const txt = document.createElement("span");
        txt.textContent = `${row.trait.name} ${row.count}/${row.trait.firstBreakpoint}`;
        pill.appendChild(txt);
        classesRow.appendChild(pill);
      }
    }

    els.resultList.appendChild(node);
  });
}

function buildBoardEntryFromUnitIds(unitIds) {
  const units = [];
  const seenIds = new Set();
  for (const unitId of unitIds) {
    if (seenIds.has(unitId)) continue;
    seenIds.add(unitId);
    const unit = model.byUnitId.get(unitId);
    if (!unit) return null;
    units.push(unit);
  }

  const counts = getBaseCounts();
  for (const unit of units) {
    for (const idx of unit.traitIndexes) {
      counts[idx] += 1;
    }
  }

  const slotCount = units.reduce((sum, unit) => sum + getUnitSlotCost(unit), 0);
  if (slotCount !== state.level) return null;

  const stats = getObjective(counts, state.mode);
  return {
    units: units.slice().sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name)),
    cost: units.reduce((sum, unit) => sum + unit.cost, 0),
    counts,
    objective: stats.objective,
    activeOrigins: stats.activeOrigins,
    activeClasses: stats.activeClasses,
    activeNonUnique: stats.activeNonUnique,
    redundancyPenalty: stats.redundancyPenalty,
    origins: boardTraitRows(counts, "origin"),
    classes: boardTraitRows(counts, "class"),
  };
}

function finalizeOutcomeFromEntries({
  entries,
  requiredIds,
  disabledIds,
  displayLimit,
  guaranteedTraitWeb = false,
  guaranteedOriginCount = null,
  guaranteedWebsChecked = null,
  cpSatExact = false,
}) {
  entries.sort(
    (a, b) =>
      b.objective - a.objective ||
      a.redundancyPenalty - b.redundancyPenalty ||
      a.cost - b.cost
  );

  const deduped = [];
  const seen = new Set();
  for (const entry of entries) {
    const signature = boardSignature(entry.units);
    if (seen.has(signature)) continue;
    seen.add(signature);
    deduped.push(entry);
  }

  if (deduped.length === 0) {
    return {
      error: "No valid board found with these constraints.",
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  const shortlisted = deduped.slice();
  shortlisted.sort((a, b) => {
    const modePriority = compareByModePriority(a, b);
    if (modePriority !== 0) return modePriority;
    if (state.sort === "costDesc") {
      return (
        b.cost - a.cost ||
        a.redundancyPenalty - b.redundancyPenalty ||
        b.objective - a.objective
      );
    }
    return (
      a.cost - b.cost ||
      a.redundancyPenalty - b.redundancyPenalty ||
      b.objective - a.objective
    );
  });

  return {
    results: shortlisted.slice(0, displayLimit),
    totalFound: shortlisted.length,
    truncated: shortlisted.length > displayLimit,
    topObjective: deduped[0].objective,
    guaranteedTraitWeb,
    guaranteedOriginCount,
    guaranteedWebsChecked,
    cpSatExact,
    requiredIds,
    disabledIds,
  };
}

async function runCpSatSolve() {
  const level = state.level;
  const { required, disabled } = getRequiredUnits();
  const requiredSlots = required.reduce((sum, unit) => sum + getUnitSlotCost(unit), 0);
  const requiredIds = new Set(required.map((unit) => unit.id));
  const disabledIds = new Set(disabled.map((unit) => unit.id));

  if (requiredSlots > level) {
    return {
      error: `Required units need ${requiredSlots} slots, but level ${level} only has ${level}.`,
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  const payload = {
    mode: state.mode,
    level: state.level,
    requiredTraitIds: Array.from(state.requiredTraits),
    emblems: Object.fromEntries(state.emblemCounts.entries()),
    requiredUnitIds: Array.from(requiredIds),
    disabledUnitIds: Array.from(disabledIds),
    maxResults: MAX_RESULTS_GUARANTEED,
  };

  let response;
  try {
    response = await fetch(CP_SAT_API_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    debugLog(`CP-SAT request failed: ${error}`);
    return {
      error: "CP-SAT backend is unreachable. Start with `npm run serve:cp` and install python `ortools`.",
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    debugLog(`CP-SAT JSON parse failed: ${error}`);
    return {
      error: "CP-SAT backend returned invalid response.",
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  if (!response.ok || data?.error) {
    const errText = data?.error || `HTTP ${response.status}`;
    debugLog(`CP-SAT backend error: ${errText}`);
    return {
      error: `CP-SAT error: ${errText}`,
      results: [],
      requiredIds,
      disabledIds,
    };
  }

  const rawBoards = Array.isArray(data?.boards) ? data.boards : [];
  const entries = rawBoards.map((boardIds) => buildBoardEntryFromUnitIds(boardIds)).filter(Boolean);
  return finalizeOutcomeFromEntries({
    entries,
    requiredIds,
    disabledIds,
    displayLimit: MAX_RESULTS_GUARANTEED,
    guaranteedTraitWeb: true,
    guaranteedOriginCount: data?.maxOriginCount ?? null,
    guaranteedWebsChecked: data?.classBuckets?.map((b) => `${b.classCount}:${b.boards}`).join(", ") ?? null,
    cpSatExact: true,
  });
}

async function runSolve() {
  const token = ++solveToken;
  const t0 = performance.now();

  let outcome;
  if (state.mode === "ryze" && state.guaranteeWeb) {
    setStatus("Running CP-SAT exact solver...");
    outcome = await runCpSatSolve();
  } else {
    outcome = runSolver();
  }

  if (token !== solveToken) return;

  renderResults(outcome);

  const tookMs = Math.round(performance.now() - t0);
  if (els.statusText) {
    els.statusText.textContent += ` • ${tookMs}ms`;
  }
}

function bindEvents() {
  els.modePicker.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-mode]");
    if (!button) return;

    state.mode = button.dataset.mode;
    renderModeButtons();
    renderSortOptionState();

    if (state.mode === "ryze" && model.ryzeUnitId) {
      const ryzeState = getUnitState(model.ryzeUnitId);
      if (ryzeState !== 1 && ryzeState !== 2) setUnitState(model.ryzeUnitId, 1);
    }

    renderUnits();
    queueSolve();
  });

  els.levelSelect.addEventListener("change", () => {
    state.level = Number(els.levelSelect.value);
    queueSolve();
  });

  els.sortSelect.addEventListener("change", () => {
    state.sort = els.sortSelect.value;
    queueSolve();
  });

  if (els.guaranteeToggle) {
    els.guaranteeToggle.addEventListener("change", () => {
      state.guaranteeWeb = Boolean(els.guaranteeToggle.checked);
      queueSolve();
    });
  }

  els.unitSearch.addEventListener("input", () => {
    state.unitSearch = els.unitSearch.value;
    renderUnits();
  });

  els.unitCostButtons.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-cost]");
    if (!btn) return;
    const next = btn.dataset.cost;
    state.unitCostFilter = state.unitCostFilter === next ? null : next;
    renderCostButtons();
    renderUnits();
  });
}

async function init() {
  if (DEBUG_QUERY && els.debugPanel) {
    els.debugPanel.open = true;
  }

  requireUiElements();
  debugLog(`Init start at ${window.location.href}`);
  debugLog(`Navigator online: ${navigator.onLine}`);

  const [rawData, breakpoints, traitTypes] = await Promise.all([
    fetchJson(DATA_URL, "set16.json"),
    fetchJson(BREAKPOINT_URL, "trait_breakpoints.json"),
    fetchJson(TRAIT_TYPES_URL, "trait_origins.json"),
  ]);

  const patch = rawData?.source?.dataDragon?.patch ?? "16.3.1";
  let championSquareUrlMap = new Map();
  debugLog(`Patch: ${patch}`);

  try {
    const championData = await fetchJson(
      `https://ddragon.leagueoflegends.com/cdn/${patch}/data/${CHAMPION_LOCALE}/champion.json`,
      "champion.json"
    ).catch((error) => {
      debugLog(`champion.json optional fetch failed: ${error}`);
      return null;
    });
    if (championData) {
      championSquareUrlMap = buildChampionSquareUrlMap(championData, patch);
      debugLog(`Square icon map entries: ${championSquareUrlMap.size}`);
    }
  } catch (error) {
    debugLog(`Unexpected champion icon error: ${error}`);
    championSquareUrlMap = new Map();
  }

  Object.assign(model, buildModel(rawData, breakpoints, traitTypes, championSquareUrlMap));
  debugLog(
    `Model loaded: champions=${model.champions.length}, traits=${model.traits.length}, origins=${model.originTraitIds.length}, classes=${model.classTraitIds.length}`
  );

  if (model.champions.length === 0 || model.traits.length === 0) {
    throw new Error("Loaded data is empty. Check JSON files under public/data and hosting paths.");
  }

  if (model.ryzeUnitId) {
    setUnitState(model.ryzeUnitId, 1);
  }

  createLevelOptions();
  if (els.sortSelect) {
    els.sortSelect.value = state.sort;
  }
  state.guaranteeWeb = Boolean(els.guaranteeToggle?.checked) && state.mode === "ryze";
  state.unitCostFilter = null;
  renderModeButtons();
  renderSortOptionState();
  renderGuaranteeState();
  renderCostButtons();
  renderEmblems();
  renderOrigins();
  renderUnits();
  bindEvents();
  runSolve();
  debugLog("Init complete");
}

init().catch((error) => {
  debugLog(`Init failed: ${error}`);
  setStatus(`Failed to load data: ${error}`);
  if (els.debugPanel) els.debugPanel.open = true;
});
