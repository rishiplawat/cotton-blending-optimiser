"""
The cotton mixing optimiser.

Bale counts are the decision variables, and they are whole numbers. Solving for
weights and rounding to bales afterwards would be simpler, but the rounding
happens outside the model: the rounded answer drifts off the weight asked for,
and can break a quality limit that the unrounded one just met. Here, the answer
the solver returns is the answer a mill can lay down.

Two things follow from that:

1. Whole bales rarely add up to exactly 10,000 kg, so the quantity is a band
   around the target.

2. "No mix exists" is harder to explain, so an impossible request comes back
   with a reason for each limit that cannot be met.

The objective is total spend and the quantity is a band, so the cheapest answer
sits at the bottom of it: ask for 10,000 kg within 2% and expect about 9,800. A
mill that wants to land nearer the target sets a tighter tolerance.

The quality limits themselves are not in the public version (see withheld.py).
"""

import time
from typing import Optional

import pulp

from .schemas import (
    BaleSolveRequest,
    BaleSolveResponse,
    CottonInput,
    CottonResult,
    Diagnostic,
    PickedBale,
    PropertyTarget,
    SolveRequest,
    SolveResponse,
    SolveStatus,
    TestMode,
    VarietyResult,
    WeightBasis,
)
from .withheld import add_quality_limits, best_achievable, spinning_consistency_index

# Properties shared by both test modes.
COMMON_PROPERTIES = [
    "micronaire", "strength", "reflectance", "maturity_perc", "short_fibre_perc",
    "uniformity_index", "elongation", "yellowness",
]

# Length properties, which differ by instrument.
LENGTH_PROPERTIES = {
    TestMode.ICC: ["two_point_five_perc_span_length", "fifty_perc_span_length"],
    TestMode.HVI: ["upper_half_mean_length", "mean_length"],
}

# Bale-wise mixing stops once the cost is proved to be within this share of the
# best possible.
BALE_GAP = 0.01

# Human-readable names for messages and diagnostics.
LABELS = {
    "micronaire": "Micronaire",
    "strength": "Strength",
    "reflectance": "Reflectance",
    "maturity_perc": "Maturity %",
    "short_fibre_perc": "Short fibre %",
    "uniformity_index": "Uniformity index",
    "elongation": "Elongation",
    "yellowness": "Yellowness (+b)",
    "two_point_five_perc_span_length": "2.5% span length",
    "fifty_perc_span_length": "50% span length",
    "upper_half_mean_length": "Upper half mean length",
    "mean_length": "Mean length",
}


def pick_solver(time_limit: Optional[float] = None, gap: Optional[float] = None):
    """Pick the best available LP backend.

    HiGHS is preferred: it is a stronger mixed-integer solver than CBC and,
    unlike PuLP's bundled `PULP_CBC_CMD`, is not deprecated for removal in
    PuLP 4.0. CBC remains the fallback so the service still runs on a host
    where HiGHS was not installed.

    Ask `available()` rather than catching an exception: when highspy is
    missing, PuLP still hands back a HiGHS object, and it fails only when it is
    asked to solve.
    """
    options = {}
    if time_limit is not None:
        options["timeLimit"] = time_limit
    if gap is not None:
        options["gapRel"] = gap
    highs = pulp.getSolver("HiGHS", msg=False, **options)
    if highs.available():
        return highs
    return pulp.PULP_CBC_CMD(msg=False, **options)


def _solver(time_limit: Optional[float] = None):
    """The backend for a mixing.

    `time_limit` (seconds) is for the bale-wise model, which has one binary
    per bale; the lot model is small enough never to need it. Proving the last
    fraction of a per cent of cost optimal can take minutes among
    near-identical bales, so that model stops within 1% of the best possible
    cost, or at the time limit with the best found.
    """
    if time_limit is None:
        return pick_solver()
    return pick_solver(time_limit=time_limit, gap=BALE_GAP)


def ran_out_of_time(prob: pulp.LpProblem) -> bool:
    """The solver stopped without an answer either way.

    Not the same as infeasible: nothing was proved, so the user must not be
    told that their requirements cannot be met.
    """
    return prob.status in (pulp.LpStatusNotSolved, pulp.LpStatusUndefined)


def stopped_early(prob: pulp.LpProblem) -> bool:
    """There is a valid answer, but the time limit came before it was proved
    to be within the cost gap."""
    return prob.status == pulp.LpStatusOptimal and prob.sol_status == pulp.LpSolutionIntegerFeasible


def active_properties(request: SolveRequest) -> tuple[list[str], list[str]]:
    """Split the mode's properties into those we can model and those we cannot.

    A property is only usable when *every* cotton reports it: a blend average
    over a missing value is undefined, and guessing one would produce a
    confident answer resting on an invented number. Dropped properties are
    reported back so the user knows the constraint was not applied.
    """
    candidates = LENGTH_PROPERTIES[request.test_mode] + COMMON_PROPERTIES
    usable, ignored = [], []

    for prop in candidates:
        target: PropertyTarget = getattr(request.targets, prop)
        if not target.is_active:
            continue  # user set no bound; not a constraint at all
        if all(getattr(c.properties, prop) is not None for c in request.cottons):
            usable.append(prop)
        else:
            ignored.append(prop)

    return usable, ignored


def _weight_bounds(request: SolveRequest) -> tuple[float, float]:
    tol = request.weight_tolerance_perc / 100.0
    return request.target_weight * (1 - tol), request.target_weight * (1 + tol)


def _basis_weight_per_bale(cotton: CottonInput, basis: WeightBasis) -> float:
    return (
        cotton.clean_weight_per_bale
        if basis == WeightBasis.CLEAN
        else cotton.weight_per_bale
    )


def _blend_value(prop: str, cottons: list[CottonInput], clean_weights: list[float]) -> Optional[float]:
    """Achieved blend value for a property, given realised clean weights."""
    total = sum(clean_weights)
    if total <= 0:
        return None

    values = [getattr(c.properties, prop) for c in cottons]
    if any(v is None for v in values):
        return None

    if prop == "micronaire":
        denominator = sum(w / v for w, v in zip(clean_weights, values) if v)
        return total / denominator if denominator else None

    return sum(v * w for v, w in zip(values, clean_weights)) / total


def _diagnose(request: SolveRequest, props: list[str]) -> list[Diagnostic]:
    """Explain an infeasible problem, one property at a time.

    Naming the requirement that cannot be met, and what the available cottons
    could reach instead, is the difference between a dead end and something the
    mill can act on.
    """
    diagnostics: list[Diagnostic] = []

    # A weight target below one bale of the cheapest cotton can never be met.
    smallest = min(_basis_weight_per_bale(c, request.weight_basis) for c in request.cottons)
    _, hi = _weight_bounds(request)
    if hi < smallest:
        diagnostics.append(
            Diagnostic(
                property="target_weight",
                requested_max=hi,
                best_achievable=smallest,
                message=(
                    f"The target of {request.target_weight:g} kg is smaller than a single bale "
                    f"({smallest:.1f} kg of usable weight). Raise the target or widen the tolerance."
                ),
            )
        )

    # Forced minimums alone may already exceed the target.
    forced = sum(
        c.min_bales * _basis_weight_per_bale(c, request.weight_basis) for c in request.cottons
    )
    if forced > hi:
        diagnostics.append(
            Diagnostic(
                property="min_bales",
                requested_max=hi,
                best_achievable=forced,
                message=(
                    f"The minimum bales you require already come to {forced:.0f} kg, above the "
                    f"{hi:.0f} kg upper limit of your target band."
                ),
            )
        )

    for prop in props:
        target: PropertyTarget = getattr(request.targets, prop)
        label = LABELS.get(prop, prop)

        if target.min is not None:
            best = best_achievable(request, prop, maximise=True)
            if best is not None and best < target.min:
                diagnostics.append(
                    Diagnostic(
                        property=prop,
                        requested_min=target.min,
                        best_achievable=round(best, 3),
                        message=(
                            f"{label}: you need at least {target.min:g}, but the best these "
                            f"cottons can blend to is {best:.2f}. Add a cotton with higher {label.lower()}."
                        ),
                    )
                )
        if target.max is not None:
            best = best_achievable(request, prop, maximise=False)
            if best is not None and best > target.max:
                diagnostics.append(
                    Diagnostic(
                        property=prop,
                        requested_max=target.max,
                        best_achievable=round(best, 3),
                        message=(
                            f"{label}: you need at most {target.max:g}, but the lowest these "
                            f"cottons can blend to is {best:.2f}. Add a cotton with lower {label.lower()}."
                        ),
                    )
                )

    if not diagnostics:
        diagnostics.append(
            Diagnostic(
                property="combination",
                message=(
                    "Each requirement is reachable on its own, but not all of them together. "
                    "Relax whichever matters least, or widen the weight tolerance."
                ),
            )
        )
    return diagnostics


def _found(time_limited: bool) -> str:
    return "Best mix found in the time allowed" if time_limited else "Optimal mix found"


def solve_mix(request: SolveRequest, time_limit: Optional[float] = None) -> SolveResponse:
    """Solve one cotton mixing problem."""
    started = time.perf_counter()
    cottons = request.cottons
    n = len(cottons)

    props, ignored = active_properties(request)

    prob = pulp.LpProblem("cotton_mixing", pulp.LpMinimize)

    # ── Decision variables: integer bale counts ──────────────────────
    bales = [
        prob.add_variable(
            f"bales_{i}",
            lowBound=cottons[i].min_bales,
            upBound=cottons[i].max_bales,
            cat=pulp.LpInteger,
        )
        for i in range(n)
    ]

    # ── Objective: total spend ───────────────────────────────────────
    prob += pulp.lpSum(bales[i] * cottons[i].cost_per_bale for i in range(n)), "total_cost"

    # ── Output quantity, as a band ───────────────────────────────────
    basis_w = [_basis_weight_per_bale(c, request.weight_basis) for c in cottons]
    produced = pulp.lpSum(bales[i] * basis_w[i] for i in range(n))
    lo, hi = _weight_bounds(request)
    prob += produced >= lo, "weight_min"
    prob += produced <= hi, "weight_max"

    # Open-end: spinning waste in the mixing, at most this share of the output.
    if request.max_waste_perc is not None and any(c.waste for c in cottons):
        waste = pulp.lpSum(bales[i] * basis_w[i] for i in range(n) if cottons[i].waste)
        prob += waste <= (request.max_waste_perc / 100.0) * produced, "waste_share_max"

    add_quality_limits(prob, request, bales, props)

    try:
        prob.solve(_solver(time_limit))
    except Exception as exc:
        return SolveResponse(
            status=SolveStatus.ERROR,
            message=f"The solver failed: {exc}",
            ignored_properties=ignored,
            solve_seconds=round(time.perf_counter() - started, 4),
        )

    status = pulp.LpStatus[prob.status]
    elapsed = round(time.perf_counter() - started, 4)

    if status == "Unbounded":
        return SolveResponse(
            status=SolveStatus.UNBOUNDED,
            message="The problem is unbounded, which usually means a cotton has no maximum bale limit and no cost.",
            ignored_properties=ignored,
            solve_seconds=elapsed,
        )

    if ran_out_of_time(prob):
        return SolveResponse(
            status=SolveStatus.ERROR,
            message=(
                "The optimiser ran out of time before it found a mix. This does not mean that "
                "your requirements cannot be met. Try a wider weight tolerance, or fewer cottons "
                "or bales at once."
            ),
            ignored_properties=ignored,
            solve_seconds=elapsed,
        )

    if status != "Optimal":
        return SolveResponse(
            status=SolveStatus.INFEASIBLE,
            message="No mix of these cottons can meet all of your requirements.",
            ignored_properties=ignored,
            diagnostics=_diagnose(request, props),
            solve_seconds=elapsed,
        )

    # ── Realised quantities ──────────────────────────────────────────
    # Round before use: CBC returns integers as floats like 13.999999997, and
    # int() on that silently yields 13 — a whole bale lost to truncation.
    chosen = [int(round(v.value() or 0)) for v in bales]
    gross = [chosen[i] * cottons[i].weight_per_bale for i in range(n)]
    clean = [chosen[i] * cottons[i].clean_weight_per_bale for i in range(n)]
    costs = [chosen[i] * cottons[i].cost_per_bale for i in range(n)]

    total_gross, total_clean, total_cost = sum(gross), sum(clean), sum(costs)

    results = [
        CottonResult(
            name=cottons[i].name,
            bales=chosen[i],
            weight=round(gross[i], 3),
            clean_weight=round(clean[i], 3),
            cost=round(costs[i], 2),
            share_perc=round(clean[i] / total_clean * 100, 2) if total_clean else 0.0,
        )
        for i in range(n)
    ]

    achieved: dict[str, Optional[float]] = {}
    for prop in LENGTH_PROPERTIES[request.test_mode] + COMMON_PROPERTIES:
        value = _blend_value(prop, cottons, clean)
        achieved[prop] = round(value, 3) if value is not None else None

    long_prop, short_prop = LENGTH_PROPERTIES[request.test_mode]
    sci = spinning_consistency_index(
        test_mode=request.test_mode,
        strength=achieved.get("strength"),
        micronaire=achieved.get("micronaire"),
        long_length_mm=achieved.get(long_prop),
        short_length_mm=achieved.get(short_prop),
    )

    basis_label = "clean" if request.weight_basis == WeightBasis.CLEAN else "gross"
    produced_weight = total_clean if request.weight_basis == WeightBasis.CLEAN else total_gross

    return SolveResponse(
        status=SolveStatus.OPTIMAL,
        message=(
            f"{_found(stopped_early(prob))}: {sum(chosen)} bales giving {produced_weight:,.0f} kg "
            f"({basis_label}) at {total_cost:,.0f}."
        ),
        time_limited=stopped_early(prob),
        cottons=results,
        total_bales=sum(chosen),
        total_weight=round(total_gross, 3),
        total_clean_weight=round(total_clean, 3),
        total_cost=round(total_cost, 2),
        cost_per_unit_weight=round(total_cost / total_gross, 4) if total_gross else None,
        cost_per_unit_clean_weight=round(total_cost / total_clean, 4) if total_clean else None,
        wastage_perc=round((1 - total_clean / total_gross) * 100, 4) if total_gross else None,
        achieved=achieved,
        ignored_properties=ignored,
        sci=round(sci, 2) if sci is not None else None,
        solve_seconds=elapsed,
    )


def solve_bales(request: BaleSolveRequest, time_limit: float = 25.0) -> BaleSolveResponse:
    """Choose individual bales for one mixing.

    Each bale becomes a cotton bounded to 0..1 bales, so the same least-cost
    model picks whole bales against the same quality targets, using each
    bale's own test values instead of a lot average. The answer is regrouped
    by variety with the bale numbers to pick.
    """
    bales = request.bales
    lot_request = SolveRequest(
        test_mode=request.test_mode,
        target_weight=request.target_weight,
        weight_basis=request.weight_basis,
        weight_tolerance_perc=request.weight_tolerance_perc,
        targets=request.targets,
        cottons=[
            CottonInput(
                name=b.bale_no,
                cost_per_bale=b.cost,
                weight_per_bale=b.weight,
                trash_perc=b.trash_perc,
                lint_loss_perc=request.lint_loss_perc,
                comber_noil_perc=request.comber_noil_perc,
                min_bales=0,
                max_bales=1,
                properties=b.properties,
            )
            for b in bales
        ],
    )
    res = solve_mix(lot_request, time_limit=time_limit)

    available: dict[str, int] = {}
    for b in bales:
        available[b.variety] = available.get(b.variety, 0) + 1

    base = dict(
        status=res.status,
        message=res.message,
        available_bales=len(bales),
        ignored_properties=res.ignored_properties,
        diagnostics=res.diagnostics,
        solve_seconds=res.solve_seconds,
        time_limited=res.time_limited,
    )
    if res.status != SolveStatus.OPTIMAL:
        return BaleSolveResponse(**base)

    taken = {c.name: c for c in res.cottons if c.bales > 0}
    picked = [
        PickedBale(
            bale_no=b.bale_no,
            variety=b.variety,
            lot=b.lot,
            weight=taken[b.bale_no].weight,
            clean_weight=taken[b.bale_no].clean_weight,
            cost=taken[b.bale_no].cost,
        )
        for b in bales
        if b.bale_no in taken
    ]

    groups: dict[str, list[PickedBale]] = {}
    for p in picked:
        groups.setdefault(p.variety, []).append(p)
    total_clean = res.total_clean_weight or 0
    varieties = []
    for variety in available:
        rows = groups.get(variety, [])
        clean_w = sum(r.clean_weight for r in rows)
        varieties.append(
            VarietyResult(
                variety=variety,
                bales=len(rows),
                available=available[variety],
                weight=round(sum(r.weight for r in rows), 3),
                clean_weight=round(clean_w, 3),
                cost=round(sum(r.cost for r in rows), 2),
                share_perc=round(clean_w / total_clean * 100, 2) if total_clean else 0.0,
                bale_nos=[r.bale_no for r in rows],
            )
        )
    varieties.sort(key=lambda v: (-v.bales, v.variety))

    produced = res.total_clean_weight if request.weight_basis == WeightBasis.CLEAN else res.total_weight
    basis_label = "clean" if request.weight_basis == WeightBasis.CLEAN else "gross"
    base["message"] = (
        f"{_found(res.time_limited)}: {len(picked)} of {len(bales)} bales from "
        f"{sum(1 for v in varieties if v.bales)} varieties, giving {produced:,.0f} kg "
        f"({basis_label}) at {res.total_cost:,.0f}."
    )
    return BaleSolveResponse(
        **base,
        varieties=varieties,
        picked=picked,
        total_bales=res.total_bales,
        total_weight=res.total_weight,
        total_clean_weight=res.total_clean_weight,
        total_cost=res.total_cost,
        cost_per_unit_weight=res.cost_per_unit_weight,
        cost_per_unit_clean_weight=res.cost_per_unit_clean_weight,
        wastage_perc=res.wastage_perc,
        achieved=res.achieved,
        sci=res.sci,
    )
