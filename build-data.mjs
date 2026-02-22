#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (typeof fetch !== "function") {
  throw new Error("Node 18+ required (global fetch).");
}

/* ------------------------- CLI args ------------------------- */
function argValue(flag, fallback = null) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
function hasFlag(flag) {
  return process.argv.includes(flag);
}

const SET_ARG = argValue("--set", "auto"); // "auto" or number
const LOCALE = argValue("--locale", "en_US");
const OUT = argValue("--out", "public/data/tft.json");
const FORCE_PATCH = argValue("--patch", null);
const MAX_PATCH_SCAN = Number(argValue("--max-scan", "120"));
const CD_TAG_ARG = argValue("--cd", "auto"); // "auto" | "latest" | "16.3" | "pbe"
const INFO_ONLY = hasFlag("--info") || hasFlag("--print-info");

/* ------------------------- URLs ------------------------- */
const DD_VERSIONS_URL = "https://ddragon.leagueoflegends.com/api/versions.json";

function ddChampionsUrl(patch, locale) {
  return `https://ddragon.leagueoflegends.com/cdn/${patch}/data/${locale}/tft-champion.json`;
}
function ddTraitsUrl(patch, locale) {
  return `https://ddragon.leagueoflegends.com/cdn/${patch}/data/${locale}/tft-trait.json`;
}
function ddChampionIconUrl(patch, imageFull) {
  return `https://ddragon.leagueoflegends.com/cdn/${patch}/img/tft-champion/${imageFull}`;
}
function ddTraitIconUrl(patch, imageFull) {
  return `https://ddragon.leagueoflegends.com/cdn/${patch}/img/tft-trait/${imageFull}`;
}

function cdTeamplannerUrl(tag) {
  return `https://raw.communitydragon.org/${tag}/plugins/rcp-be-lol-game-data/global/default/v1/tftchampions-teamplanner.json`;
}
function cdChampionsUrl(tag) {
  return `https://raw.communitydragon.org/${tag}/plugins/rcp-be-lol-game-data/global/default/v1/tftchampions.json`;
}

/* ------------------------- fetch helpers ------------------------- */
async function fetchJson(url, { timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}
async function tryFetchJson(url, opts) {
  try {
    return await fetchJson(url, opts);
  } catch {
    return null;
  }
}

/* ------------------------- utilities ------------------------- */
function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

// IMPORTANT: normalize IDs like "Maps/.../TFT16_Qiyana" -> "TFT16_Qiyana"
function basenameId(x) {
  const s = String(x ?? "");
  const lastSlash = s.lastIndexOf("/");
  return lastSlash >= 0 ? s.slice(lastSlash + 1) : s;
}

function ddPatchToCdTag(ddPatch) {
  // "16.3.1" -> "16.3"
  const parts = String(ddPatch).split(".");
  if (parts.length >= 2) return `${parts[0]}.${parts[1]}`;
  return ddPatch;
}

function parseSetArg(s) {
  const v = String(s).trim().toLowerCase();
  if (v === "auto") return { mode: "auto", value: null };
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid --set value: ${s} (use "auto" or a positive number)`);
  }
  return { mode: "fixed", value: Math.floor(n) };
}

/* ------------------------- Set detection ------------------------- */
function detectSetCountsFromDdChampData(ddChampData) {
  // returns Map<number, count>
  const counts = new Map();
  for (const [rawKey, champ] of Object.entries(ddChampData)) {
    const key = basenameId(rawKey);
    let m = /^TFT(\d+)_/.exec(key);
    if (m) {
      const setNum = Number(m[1]);
      counts.set(setNum, (counts.get(setNum) || 0) + 1);
      continue;
    }
    // fallback: infer from image filename
    const imgFull = champ?.image?.full || "";
    m = /TFT_Set(\d+)/.exec(imgFull);
    if (m) {
      const setNum = Number(m[1]);
      counts.set(setNum, (counts.get(setNum) || 0) + 1);
    }
  }
  return counts;
}

function pickHighestSet(countsMap) {
  const sets = [...countsMap.keys()].sort((a, b) => a - b);
  return sets.length ? sets[sets.length - 1] : null;
}

function champMatchesSet(rawKey, champ, setNum) {
  const key = basenameId(rawKey);
  if (key.startsWith(`TFT${setNum}_`)) return true;
  const imgFull = champ?.image?.full || "";
  if (imgFull.includes(`TFT_Set${setNum}`)) return true;
  return false;
}

/* ------------------------- Patch selection ------------------------- */
async function getDdVersions() {
  const versions = await fetchJson(DD_VERSIONS_URL, { timeoutMs: 20000 });
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error("Failed to read Data Dragon versions list.");
  }
  return versions;
}

async function loadDdChamps(patch, locale) {
  const j = await fetchJson(ddChampionsUrl(patch, locale));
  return j?.data || {};
}

async function selectPatchAndSet({ setArg, locale }) {
  const versions = await getDdVersions();
  const latestPatch = versions[0];

  if (FORCE_PATCH) {
    const ddChampData = await loadDdChamps(FORCE_PATCH, locale);
    const counts = detectSetCountsFromDdChampData(ddChampData);
    const setNum = setArg.mode === "auto" ? pickHighestSet(counts) : setArg.value;
    return { patch: FORCE_PATCH, latestPatch, ddChampData, setNum, setCounts: counts };
  }

  if (setArg.mode === "auto") {
    const ddChampData = await loadDdChamps(latestPatch, locale);
    const counts = detectSetCountsFromDdChampData(ddChampData);
    const setNum = pickHighestSet(counts);
    return { patch: latestPatch, latestPatch, ddChampData, setNum, setCounts: counts };
  }

  const targetSet = setArg.value;

  for (const patch of versions.slice(0, MAX_PATCH_SCAN)) {
    const ddJson = await tryFetchJson(ddChampionsUrl(patch, locale), { timeoutMs: 25000 });
    const ddChampData = ddJson?.data || null;
    if (!ddChampData) continue;

    const found = Object.entries(ddChampData).some(([k, c]) => champMatchesSet(k, c, targetSet));
    if (found) {
      const counts = detectSetCountsFromDdChampData(ddChampData);
      return { patch, latestPatch, ddChampData, setNum: targetSet, setCounts: counts };
    }
  }

  // Helpful failure message
  const latestData = await tryFetchJson(ddChampionsUrl(latestPatch, locale), { timeoutMs: 25000 });
  const latestChampData = latestData?.data || {};
  const latestCounts = detectSetCountsFromDdChampData(latestChampData);
  const summary = Object.fromEntries([...latestCounts.entries()].sort((a, b) => a[0] - b[0]));

  throw new Error(
    [
      `Could not find Set ${targetSet} in the most recent ${Math.min(MAX_PATCH_SCAN, versions.length)} Data Dragon versions.`,
      `Latest Data Dragon patch: ${latestPatch}`,
      `Sets detected in latest patch (set -> champ count): ${JSON.stringify(summary)}`,
      `Tip: try "--set auto" to build the currently active set.`,
    ].join("\n")
  );
}

/* ------------------------- CommunityDragon parsing ------------------------- */

// teamplanner schema: object keyed by "TFTSet16" etc -> array of champs
function buildTraitsByChampFromTeamplanner(teamplannerJson, setNum) {
  const out = new Map(); // champShortId -> traitToken[]
  const key = `TFTSet${setNum}`;
  const arr = teamplannerJson?.[key];
  if (!Array.isArray(arr)) return out;

  for (const row of arr) {
    const champId = basenameId(row?.character_id || row?.characterId || row?.id || "");
    if (!champId) continue;

    // traits may be array of strings or objects depending on build
    const rawTraits = row?.traits || row?.Traits || [];
    const tokens = [];

    if (Array.isArray(rawTraits)) {
      for (const t of rawTraits) {
        if (!t) continue;
        if (typeof t === "string") tokens.push(basenameId(t));
        else if (typeof t === "object") {
          const tid = t.id || t.apiName || t.api_name || t.key || null;
          const tname = t.name || t.displayName || null;
          tokens.push(basenameId(tid || tname));
        }
      }
    }
    out.set(champId, tokens.filter(Boolean));
  }

  return out;
}

// fallback: tftchampions.json schema varies; we try a few shapes
function buildTraitsByChampFromTftchampions(tftchampionsJson) {
  const out = new Map(); // champShortId -> traitToken[]
  if (!Array.isArray(tftchampionsJson)) return out;

  for (const obj of tftchampionsJson) {
    const rec = obj?.character_record || obj?.characterRecord || obj;
    const champId = basenameId(
      rec?.character_id || rec?.characterId || obj?.character_id || obj?.characterId || obj?.id || ""
    );
    if (!champId) continue;

    const rawTraits = rec?.traits || obj?.traits || [];
    const tokens = [];
    if (Array.isArray(rawTraits)) {
      for (const t of rawTraits) {
        if (!t) continue;
        if (typeof t === "string") tokens.push(basenameId(t));
        else if (typeof t === "object") {
          const tid = t.id || t.apiName || t.api_name || t.key || null;
          const tname = t.name || t.displayName || null;
          tokens.push(basenameId(tid || tname));
        }
      }
    }
    out.set(champId, tokens.filter(Boolean));
  }

  return out;
}

/* ------------------------- main ------------------------- */
async function main() {
  const setArg = parseSetArg(SET_ARG);
  const { patch, latestPatch, ddChampData, setNum, setCounts } =
    await selectPatchAndSet({ setArg, locale: LOCALE });

  if (INFO_ONLY) {
    const summary = Object.fromEntries([...setCounts.entries()].sort((a, b) => a[0] - b[0]));
    console.log(`Latest Data Dragon patch: ${latestPatch}`);
    console.log(`Using patch: ${patch}`);
    console.log(`Detected sets (set -> champ count): ${JSON.stringify(summary, null, 2)}`);
    console.log(`Chosen set: ${setNum ?? "(none)"}`);
    return;
  }

  if (!setNum) {
    throw new Error(`Could not determine a TFT set for patch ${patch}. Try --info to inspect sets.`);
  }

  // Riot traits (icons + translated names)
  const ddTraitsJson = await fetchJson(ddTraitsUrl(patch, LOCALE));
  const ddTraitData = ddTraitsJson?.data || {};

  // Build trait lookup with BOTH raw ids and basename ids
  const traitById = new Map(); // token -> traitObj
  const traitIdByNameLower = new Map(); // lower(name) -> token
  for (const [rawTraitKey, trait] of Object.entries(ddTraitData)) {
    const traitId = basenameId(trait?.id || rawTraitKey);
    const traitName = trait?.name ?? traitId;

    const imgFull = trait?.image?.full ?? null;
    const obj = {
      id: traitId,
      name: traitName,
      icon: imgFull ? { full: imgFull, url: ddTraitIconUrl(patch, imgFull) } : null,
    };

    // map raw + basename to same object
    traitById.set(rawTraitKey, obj);
    traitById.set(basenameId(rawTraitKey), obj);
    traitById.set(traitId, obj);

    traitIdByNameLower.set(String(traitName).toLowerCase(), traitId);
  }

  // Decide CommunityDragon tag
  let cdTag = CD_TAG_ARG;
  if (cdTag === "auto") cdTag = ddPatchToCdTag(patch);

  // 1) Prefer teamplanner mapping for champ->traits
  let teamplanner = await tryFetchJson(cdTeamplannerUrl(cdTag), { timeoutMs: 30000 });
  if (!teamplanner) {
    cdTag = "latest";
    teamplanner = await tryFetchJson(cdTeamplannerUrl(cdTag), { timeoutMs: 30000 });
  }

  let traitsByChamp = new Map();
  let cdSourceUsed = null;

  if (teamplanner) {
    traitsByChamp = buildTraitsByChampFromTeamplanner(teamplanner, setNum);
    cdSourceUsed = `tftchampions-teamplanner.json (${cdTag})`;
  }

  // 2) Fallback if teamplanner missing/empty
  if (!traitsByChamp || traitsByChamp.size === 0) {
    let champsJson = await tryFetchJson(cdChampionsUrl(cdTag), { timeoutMs: 30000 });
    if (!champsJson && cdTag !== "latest") {
      cdTag = "latest";
      champsJson = await fetchJson(cdChampionsUrl(cdTag), { timeoutMs: 30000 });
    }
    traitsByChamp = buildTraitsByChampFromTftchampions(champsJson);
    cdSourceUsed = `tftchampions.json (${cdTag})`;
  }

  // Build champions output
  const champions = [];
  const missingTraits = [];
  const unresolvedTraitTokens = [];

  for (const [rawKey, champ] of Object.entries(ddChampData)) {
    if (!champMatchesSet(rawKey, champ, setNum)) continue;

    // This is the KEY FIX:
    const shortId = basenameId(champ?.id || rawKey);

    const name = champ?.name ?? shortId;
    const cost = champ?.tier ?? null;

    const imgFull = champ?.image?.full ?? null;
    const icon = imgFull ? { full: imgFull, url: ddChampionIconUrl(patch, imgFull) } : null;

    const tokens = traitsByChamp.get(shortId) || traitsByChamp.get(basenameId(rawKey)) || [];
    if (!tokens || tokens.length === 0) missingTraits.push(shortId);

    const traitsResolved = [];
    for (const tokRaw of tokens) {
      const tok = basenameId(tokRaw);

      if (traitById.has(tok)) {
        traitsResolved.push(traitById.get(tok));
        continue;
      }
      const byName = traitIdByNameLower.get(String(tok).toLowerCase());
      if (byName && traitById.has(byName)) {
        traitsResolved.push(traitById.get(byName));
        continue;
      }

      unresolvedTraitTokens.push({ champId: shortId, token: tok });
      traitsResolved.push({ id: null, name: tok, icon: null });
    }

    champions.push({
      // keep both: a stable short id for joins + the raw dd key for debugging
      id: shortId,
      ddKey: rawKey,
      name,
      cost,
      icon,
      traits: traitsResolved,
    });
  }

  champions.sort((a, b) => (a.cost ?? 99) - (b.cost ?? 99) || a.name.localeCompare(b.name));

  const out = {
    source: {
      dataDragon: {
        patch,
        champions: ddChampionsUrl(patch, LOCALE),
        traits: ddTraitsUrl(patch, LOCALE),
      },
      communityDragon: {
        tag: cdTag,
        used: cdSourceUsed,
        teamplanner: cdTeamplannerUrl(cdTag),
        champions: cdChampionsUrl(cdTag),
      },
    },
    set: Number(setNum),
    locale: LOCALE,
    generatedAt: new Date().toISOString(),
    champions,
    warnings: {
      missingTraitsForChampions: missingTraits,
      unresolvedTraitTokens,
    },
  };

  ensureDirForFile(OUT);
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), "utf-8");

  console.log(`Wrote ${champions.length} champions -> ${OUT}`);
  console.log(`Patch: ${patch} | Set: ${setNum} | Locale: ${LOCALE}`);
  console.log(`CommunityDragon source used: ${cdSourceUsed}`);
  if (missingTraits.length) console.log(`WARN champs with no traits found: ${missingTraits.length}`);
  if (unresolvedTraitTokens.length) console.log(`WARN unresolved trait tokens: ${unresolvedTraitTokens.length}`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
