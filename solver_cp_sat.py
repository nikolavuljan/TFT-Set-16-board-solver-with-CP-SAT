#!/usr/bin/env python3
import json
import os
import re
import sys
from dataclasses import dataclass
from typing import Dict, List, Set, Tuple

try:
    from ortools.sat.python import cp_model
except Exception as exc:  # pragma: no cover
    print(
        json.dumps(
            {
                "error": (
                    "Python package 'ortools' is required. "
                    "Install with: pip install ortools"
                ),
                "detail": str(exc),
            }
        )
    )
    sys.exit(0)


def slugify(value: str) -> str:
    text = str(value or "").strip().lower()
    text = re.sub(r"[^a-z0-9]+", "-", text)
    return re.sub(r"^-+|-+$", "", text)


@dataclass
class Trait:
    id: str
    name: str
    category: str
    first_breakpoint: int


@dataclass
class Champion:
    id: str
    name: str
    cost: int
    trait_ids: List[str]


def infer_trait_category(trait_name_slug: str, trait_id: str, type_lookup: Dict[str, Set[str]]) -> str:
    if trait_name_slug in type_lookup["origins"]:
        return "origin"
    if trait_name_slug in type_lookup["classes"]:
        return "class"
    if trait_name_slug in type_lookup["unique"]:
        return "unique"
    if "Teamup" in trait_id or "Unique" in trait_id or "Trait" in trait_id:
        return "unique"
    return "class"


def load_model() -> Dict[str, object]:
    root = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(root, "public/data/set16.json"), "r", encoding="utf-8") as f:
        raw = json.load(f)
    with open(
        os.path.join(root, "public/data/set16_trait_breakpoints.json"),
        "r",
        encoding="utf-8",
    ) as f:
        breakpoints = json.load(f)
    with open(
        os.path.join(root, "public/data/set16_trait_origins.json"),
        "r",
        encoding="utf-8",
    ) as f:
        trait_types = json.load(f)

    type_lookup = {
        "origins": set(trait_types.get("origins", [])),
        "classes": set(trait_types.get("classes", [])),
        "unique": set(trait_types.get("unique", [])),
    }

    trait_by_id: Dict[str, Trait] = {}
    for champ in raw.get("champions", []):
        for raw_trait in champ.get("traits", []):
            tid = raw_trait["id"]
            if tid in trait_by_id:
                continue
            name = str(raw_trait.get("name", tid)).strip()
            first_bp = int((breakpoints.get(tid) or [1])[0] or 1)
            trait_by_id[tid] = Trait(
                id=tid,
                name=name,
                category=infer_trait_category(slugify(name), tid, type_lookup),
                first_breakpoint=first_bp,
            )

    champions: List[Champion] = []
    for champ in raw.get("champions", []):
        traits = [t["id"] for t in champ.get("traits", []) if t["id"] in trait_by_id]
        champions.append(
            Champion(
                id=champ["id"],
                name=str(champ.get("name", "")).strip(),
                cost=int(champ.get("cost", 0)),
                trait_ids=traits,
            )
        )

    champions.sort(key=lambda c: (c.cost, c.name))
    by_unit_id = {c.id: c for c in champions}

    ryze = next((c for c in champions if slugify(c.name) == "ryze"), None)
    galio = next((c for c in champions if slugify(c.name) == "galio"), None)
    demacia_trait = next(
        (t for t in trait_by_id.values() if slugify(t.name) == "demacia"),
        None,
    )
    origin_trait_ids = sorted(
        [t.id for t in trait_by_id.values() if t.category == "origin"],
        key=lambda tid: trait_by_id[tid].name,
    )
    class_trait_ids = sorted(
        [t.id for t in trait_by_id.values() if t.category == "class"],
        key=lambda tid: trait_by_id[tid].name,
    )

    return {
        "traits": trait_by_id,
        "champions": champions,
        "by_unit_id": by_unit_id,
        "ryze_id": ryze.id if ryze else None,
        "galio_id": galio.id if galio else None,
        "demacia_trait_id": demacia_trait.id if demacia_trait else None,
        "origin_trait_ids": origin_trait_ids,
        "class_trait_ids": class_trait_ids,
    }


MODEL = load_model()


def get_unit_slot_cost(champ: Champion, galio_id: str) -> int:
    return 0 if galio_id and champ.id == galio_id else 1


def build_cp_model(
    payload: Dict,
    fixed_origin_count: int = None,
    fixed_class_count: int = None,
    objective_mode: str = "origin",
    force_galio: int = None,
):
    traits: Dict[str, Trait] = MODEL["traits"]
    by_unit_id: Dict[str, Champion] = MODEL["by_unit_id"]
    champions: List[Champion] = MODEL["champions"]
    ryze_id: str = MODEL["ryze_id"]
    galio_id: str = MODEL["galio_id"]
    demacia_trait_id: str = MODEL["demacia_trait_id"]
    origin_trait_ids: List[str] = MODEL["origin_trait_ids"]
    class_trait_ids: List[str] = MODEL["class_trait_ids"]

    mode = str(payload.get("mode", "ryze"))
    if mode != "ryze":
        return {"error": "CP-SAT solver currently supports Ryze mode only."}

    level = int(payload.get("level", 8))
    required_trait_ids = set(payload.get("requiredTraitIds", []))
    emblem_counts = payload.get("emblems", {}) or {}
    required_unit_ids = set(payload.get("requiredUnitIds", []))
    disabled_unit_ids = set(payload.get("disabledUnitIds", []))

    if ryze_id:
        required_unit_ids.add(ryze_id)

    if required_unit_ids & disabled_unit_ids:
        return {"error": "A unit is both required and disabled."}

    required_units = []
    for uid in required_unit_ids:
        champ = by_unit_id.get(uid)
        if not champ:
            return {"error": f"Unknown required unit id: {uid}"}
        required_units.append(champ)

    required_slots = sum(get_unit_slot_cost(u, galio_id) for u in required_units)
    if required_slots > level:
        return {"error": f"Required units need {required_slots} slots, but level {level} has {level}."}

    slots_left = level - required_slots

    base_counts = {tid: int(emblem_counts.get(tid, 0) or 0) for tid in traits.keys()}
    for unit in required_units:
        for tid in unit.trait_ids:
            base_counts[tid] = base_counts.get(tid, 0) + 1

    optional_units = [
        champ
        for champ in champions
        if champ.id not in required_unit_ids and champ.id not in disabled_unit_ids
    ]

    model = cp_model.CpModel()
    x = {u.id: model.NewBoolVar(f"x_{u.id}") for u in optional_units}

    slot_expr = sum(get_unit_slot_cost(u, galio_id) * x[u.id] for u in optional_units)
    model.Add(slot_expr == slots_left)

    trait_count_expr = {}
    for tid in traits.keys():
        expr = base_counts.get(tid, 0) + sum((1 if tid in u.trait_ids else 0) * x[u.id] for u in optional_units)
        trait_count_expr[tid] = expr

    for tid in required_trait_ids:
        trait = traits.get(tid)
        if not trait:
            return {"error": f"Unknown required trait id: {tid}"}
        model.Add(trait_count_expr[tid] >= trait.first_breakpoint)

    if galio_id and demacia_trait_id and galio_id in x:
        demacia_bp = traits[demacia_trait_id].first_breakpoint
        model.Add(trait_count_expr[demacia_trait_id] >= demacia_bp * x[galio_id])
    if force_galio is not None and galio_id and galio_id in x:
        model.Add(x[galio_id] == int(force_galio))

    y_origin = {}
    for tid in origin_trait_ids:
        trait = traits[tid]
        y = model.NewBoolVar(f"origin_active_{tid}")
        y_origin[tid] = y
        max_count = base_counts.get(tid, 0) + sum(1 for u in optional_units if tid in u.trait_ids)
        bp = trait.first_breakpoint
        model.Add(trait_count_expr[tid] >= bp * y)
        model.Add(trait_count_expr[tid] <= (bp - 1) + max_count * y)

    origin_sum = sum(y_origin.values())
    y_class = {}
    for tid in class_trait_ids:
        trait = traits[tid]
        y = model.NewBoolVar(f"class_active_{tid}")
        y_class[tid] = y
        max_count = base_counts.get(tid, 0) + sum(1 for u in optional_units if tid in u.trait_ids)
        bp = trait.first_breakpoint
        model.Add(trait_count_expr[tid] >= bp * y)
        model.Add(trait_count_expr[tid] <= (bp - 1) + max_count * y)
    class_sum = sum(y_class.values())

    if fixed_origin_count is not None:
        model.Add(origin_sum == int(fixed_origin_count))
    if fixed_class_count is not None:
        model.Add(class_sum == int(fixed_class_count))

    if objective_mode == "origin":
        model.Maximize(origin_sum)
    elif objective_mode == "class":
        model.Maximize(class_sum)

    return {
        "model": model,
        "x": x,
        "origin_sum": origin_sum,
        "class_sum": class_sum,
        "required_units": required_units,
        "optional_units": optional_units,
    }


class BoardCollector(cp_model.CpSolverSolutionCallback):
    def __init__(self, x_vars: Dict[str, cp_model.IntVar], required_unit_ids: List[str], limit: int):
        super().__init__()
        self._x_vars = x_vars
        self._required = required_unit_ids
        self._limit = limit
        self.boards: List[List[str]] = []

    def on_solution_callback(self):
        selected = [uid for uid, var in self._x_vars.items() if self.Value(var) == 1]
        board = self._required + selected
        self.boards.append(board)
        if len(self.boards) >= self._limit:
            self.StopSearch()


def solve(payload: Dict):
    max_results = int(payload.get("maxResults", 500))
    max_results = max(1, min(max_results, 1200))

    first_pass = build_cp_model(payload, objective_mode="origin")
    if first_pass.get("error"):
        return first_pass

    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 8
    status = solver.Solve(first_pass["model"])

    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return {
            "boards": [],
            "maxOriginCount": 0,
            "status": "infeasible",
        }

    max_origin_count = int(solver.Value(first_pass["origin_sum"]))
    second_pass = build_cp_model(
        payload,
        fixed_origin_count=max_origin_count,
        objective_mode="class",
    )
    if second_pass.get("error"):
        return second_pass
    class_solver = cp_model.CpSolver()
    class_solver.parameters.num_search_workers = 8
    class_status = class_solver.Solve(second_pass["model"])
    if class_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return {
            "boards": [],
            "maxOriginCount": max_origin_count,
            "maxClassCount": 0,
            "status": "infeasible",
        }
    max_class_count = int(class_solver.Value(second_pass["class_sum"]))

    required_unit_ids = [u.id for u in second_pass["required_units"]]
    boards: List[List[str]] = []
    seen: Set[Tuple[str, ...]] = set()
    class_buckets = []
    enum_status = cp_model.UNKNOWN

    for class_count in range(max_class_count, -1, -1):
        if len(boards) >= max_results:
            break

        bucket_count_before = len(boards)
        for force_galio in (0, None):
            if len(boards) >= max_results:
                break

            model_pack = build_cp_model(
                payload,
                fixed_origin_count=max_origin_count,
                fixed_class_count=class_count,
                objective_mode="none",
                force_galio=force_galio,
            )
            if model_pack.get("error"):
                return model_pack

            remain = max_results - len(boards)
            enum_solver = cp_model.CpSolver()
            enum_solver.parameters.enumerate_all_solutions = True
            enum_solver.parameters.num_search_workers = 1
            collector = BoardCollector(model_pack["x"], required_unit_ids, remain)
            enum_status = enum_solver.SearchForAllSolutions(model_pack["model"], collector)

            for board in collector.boards:
                sig = tuple(sorted(board))
                if sig in seen:
                    continue
                seen.add(sig)
                boards.append(board)
                if len(boards) >= max_results:
                    break

        bucket_count = len(boards) - bucket_count_before
        if bucket_count > 0:
            class_buckets.append({"classCount": class_count, "boards": bucket_count})

    return {
        "boards": boards,
        "maxOriginCount": max_origin_count,
        "maxClassCount": max_class_count,
        "classBuckets": class_buckets,
        "status": "optimal" if status == cp_model.OPTIMAL else "feasible",
        "enumerationStatus": int(enum_status),
        "truncated": len(boards) >= max_results,
    }


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception:
        print(json.dumps({"error": "Invalid JSON input to solver."}))
        return

    result = solve(payload)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
