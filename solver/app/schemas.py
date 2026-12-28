"""
Request/response contract between the Node backend and this solver.

This module is the single definition of the optimisation problem's shape. It is
deliberately independent of the database: the backend assembles a self-contained
problem, posts it, and gets an answer back. The solver stores nothing.
"""

from enum import Enum
from typing import Optional

from pydantic import BaseModel, Field, model_validator


class TestMode(str, Enum):
    """Which instrument measured the fibre, which decides the length properties.

    ICC reports 2.5% and 50% span length; HVI reports upper-half mean length and
    mean length. The two are not interchangeable, so a mix is solved wholly in
    one mode or the other.
    """

    ICC = "ICC"
    HVI = "HVI"


class WeightBasis(str, Enum):
    """What the requested tonnage refers to.

    CLEAN — spinnable fibre after trash and lint loss. The default, and what a
    mill actually plans production against. Choosing it is what makes trash cost
    money: a dirtier cotton needs more bales to yield the same lint, and the
    objective pays for them.

    GROSS — total bale weight bought, ignoring what is later cleaned out. Useful
    when the binding constraint is physical (a laydown that must fit the machine).
    """

    CLEAN = "clean"
    GROSS = "gross"


class PropertyTarget(BaseModel):
    """A quality requirement on the blended output.

    Both bounds are optional. Supplying neither drops the property from the model
    entirely; supplying one gives a one-sided constraint; supplying both gives a
    band.
    """

    min: Optional[float] = None
    max: Optional[float] = None

    @model_validator(mode="after")
    def _check_order(self):
        if self.min is not None and self.max is not None and self.min > self.max:
            raise ValueError("min cannot exceed max")
        return self

    @property
    def is_active(self) -> bool:
        return self.min is not None or self.max is not None


class FibreProperties(BaseModel):
    """Measured fibre properties. All optional — a property is only constrained
    when every cotton in the mix reports it (a missing value anywhere makes the
    blend average undefined, so the constraint is dropped rather than guessed).
    """

    # ICC length measures (mm)
    two_point_five_perc_span_length: Optional[float] = Field(None, ge=0, le=100)
    fifty_perc_span_length: Optional[float] = Field(None, ge=0, le=100)
    # HVI length measures (mm)
    upper_half_mean_length: Optional[float] = Field(None, ge=0, le=100)
    mean_length: Optional[float] = Field(None, ge=0, le=100)

    # Shared measures
    micronaire: Optional[float] = Field(None, gt=0, le=15)
    strength: Optional[float] = Field(None, ge=0, le=100)  # g/tex
    reflectance: Optional[float] = Field(None, ge=0, le=100)  # Rd
    maturity_perc: Optional[float] = Field(None, ge=0, le=100)
    short_fibre_perc: Optional[float] = Field(None, ge=0, le=100)
    # Further HVI measures. Higher is better for uniformity and elongation;
    # lower is better for yellowness (+b).
    uniformity_index: Optional[float] = Field(None, ge=0, le=100)  # UI %
    elongation: Optional[float] = Field(None, ge=0, le=30)  # %
    yellowness: Optional[float] = Field(None, ge=0, le=40)  # +b


class CottonInput(BaseModel):
    """One cotton lot available to the mix."""

    name: str = Field(..., min_length=1, max_length=128)
    cost_per_bale: float = Field(..., gt=0)
    weight_per_bale: float = Field(..., gt=0)

    # Non-lint matter removed in cleaning, as a percentage of bale weight.
    trash_perc: float = Field(0, ge=0, le=100)
    # Good fibre lost alongside the trash in the blow room. Machine-dependent,
    # so it is set mill-wide rather than per cotton.
    lint_loss_perc: float = Field(0, ge=0, le=100)
    # Short fibre removed by the comber, for combed counts. Zero for carded.
    comber_noil_perc: float = Field(0, ge=0, le=100)

    # Availability and policy limits, in bales.
    min_bales: int = Field(0, ge=0)
    max_bales: Optional[int] = Field(None, ge=0)

    # Open-end mixings take spinning waste (comber noil, flat strips) as well
    # as cotton; the request can cap the share of everything marked waste.
    waste: bool = False

    properties: FibreProperties = Field(default_factory=FibreProperties)

    @model_validator(mode="after")
    def _check(self):
        if self.max_bales is not None and self.max_bales < self.min_bales:
            raise ValueError(
                f"cotton '{self.name}': max_bales ({self.max_bales}) "
                f"is below min_bales ({self.min_bales})"
            )
        total_waste = self.trash_perc + self.lint_loss_perc + self.comber_noil_perc
        if total_waste >= 100:
            raise ValueError(
                f"cotton '{self.name}': trash + lint loss + comber noil is "
                f"{total_waste}% — nothing spinnable would remain"
            )
        return self

    @property
    def waste_factor(self) -> float:
        """Fraction of bale weight lost to trash, lint loss and comber noil."""
        return (self.trash_perc + self.lint_loss_perc + self.comber_noil_perc) / 100.0

    @property
    def clean_weight_per_bale(self) -> float:
        return self.weight_per_bale * (1.0 - self.waste_factor)


class QualityTargets(BaseModel):
    """Desired properties of the blended output, as bounds rather than points."""

    two_point_five_perc_span_length: PropertyTarget = Field(default_factory=PropertyTarget)
    fifty_perc_span_length: PropertyTarget = Field(default_factory=PropertyTarget)
    upper_half_mean_length: PropertyTarget = Field(default_factory=PropertyTarget)
    mean_length: PropertyTarget = Field(default_factory=PropertyTarget)
    micronaire: PropertyTarget = Field(default_factory=PropertyTarget)
    strength: PropertyTarget = Field(default_factory=PropertyTarget)
    reflectance: PropertyTarget = Field(default_factory=PropertyTarget)
    maturity_perc: PropertyTarget = Field(default_factory=PropertyTarget)
    short_fibre_perc: PropertyTarget = Field(default_factory=PropertyTarget)
    uniformity_index: PropertyTarget = Field(default_factory=PropertyTarget)
    elongation: PropertyTarget = Field(default_factory=PropertyTarget)
    yellowness: PropertyTarget = Field(default_factory=PropertyTarget)


class SolveRequest(BaseModel):
    test_mode: TestMode
    cottons: list[CottonInput] = Field(..., min_length=1)

    target_weight: float = Field(..., gt=0)
    weight_basis: WeightBasis = WeightBasis.CLEAN
    # Integer bale counts cannot generally hit an exact tonnage, so the output
    # quantity is a band around the target rather than an equality. Without this
    # the model is infeasible for almost every real input.
    weight_tolerance_perc: float = Field(2.0, gt=0, le=25)

    targets: QualityTargets = Field(default_factory=QualityTargets)

    # The most the components marked as waste may make up of the mixing, % of
    # the output weight. None: no limit.
    max_waste_perc: Optional[float] = Field(None, ge=0, le=100)

    @model_validator(mode="after")
    def _check_names_unique(self):
        names = [c.name for c in self.cottons]
        if len(names) != len(set(names)):
            raise ValueError("cotton names must be unique within a mix")
        return self


class SolveStatus(str, Enum):
    OPTIMAL = "optimal"
    INFEASIBLE = "infeasible"
    UNBOUNDED = "unbounded"
    ERROR = "error"


class CottonResult(BaseModel):
    name: str
    bales: int
    weight: float
    clean_weight: float
    cost: float
    # Share of the blend by clean weight — what a mixing master actually reads.
    share_perc: float


class Diagnostic(BaseModel):
    """Why an infeasible problem could not be solved.

    Each one names a property, the best the available cottons could do, and what
    was asked for.
    """

    property: str
    requested_min: Optional[float] = None
    requested_max: Optional[float] = None
    best_achievable: Optional[float] = None
    message: str


class SolveResponse(BaseModel):
    status: SolveStatus
    message: str

    cottons: list[CottonResult] = Field(default_factory=list)

    total_bales: int = 0
    total_weight: float = 0
    total_clean_weight: float = 0
    total_cost: float = 0
    cost_per_unit_weight: Optional[float] = None
    cost_per_unit_clean_weight: Optional[float] = None
    wastage_perc: Optional[float] = None

    # Achieved blend properties, for comparison against the targets.
    achieved: dict[str, Optional[float]] = Field(default_factory=dict)
    # Properties dropped from the model because some cotton lacked a value.
    ignored_properties: list[str] = Field(default_factory=list)

    # Spinning Consistency Index of the resulting blend — the single-number
    # quality summary mills actually quote. Null when the inputs needed to
    # compute it are absent. Reported, never constrained.
    sci: Optional[float] = None

    diagnostics: list[Diagnostic] = Field(default_factory=list)
    solve_seconds: Optional[float] = None
    # The answer is valid, but the time limit came before its cost was proved
    # to be within the gap of the best possible.
    time_limited: bool = False


# ── Bale-wise mixing ────────────────────────────────────────────────────────
#
# For mills that test every bale. Each bale is its own candidate, taken whole
# or not at all, so the answer is the list of bale numbers to pick rather than
# a count per lot.


class BaleInput(BaseModel):
    """One tested bale."""

    bale_no: str = Field(..., min_length=1, max_length=64)
    variety: str = Field(..., min_length=1, max_length=128)
    lot: Optional[str] = Field(None, max_length=64)
    weight: float = Field(..., gt=0)
    cost: float = Field(..., gt=0)
    trash_perc: float = Field(0, ge=0, le=100)
    properties: FibreProperties = Field(default_factory=FibreProperties)


class BaleSolveRequest(BaseModel):
    test_mode: TestMode
    bales: list[BaleInput] = Field(..., min_length=1)

    target_weight: float = Field(..., gt=0)
    weight_basis: WeightBasis = WeightBasis.CLEAN
    weight_tolerance_perc: float = Field(2.0, gt=0, le=25)
    # Mill-wide extraction rates, applied to every bale (see CottonInput).
    lint_loss_perc: float = Field(0, ge=0, le=100)
    comber_noil_perc: float = Field(0, ge=0, le=100)

    targets: QualityTargets = Field(default_factory=QualityTargets)

    @model_validator(mode="after")
    def _check_bale_numbers_unique(self):
        seen, dupes = set(), set()
        for b in self.bales:
            (dupes if b.bale_no in seen else seen).add(b.bale_no)
        if dupes:
            sample = ", ".join(sorted(dupes)[:5])
            raise ValueError(f"bale numbers must be unique; repeated: {sample}")
        return self


class PickedBale(BaseModel):
    bale_no: str
    variety: str
    lot: Optional[str] = None
    weight: float
    clean_weight: float
    cost: float


class VarietyResult(BaseModel):
    variety: str
    bales: int
    available: int
    weight: float
    clean_weight: float
    cost: float
    share_perc: float
    bale_nos: list[str] = Field(default_factory=list)


class BaleSolveResponse(BaseModel):
    status: SolveStatus
    message: str

    varieties: list[VarietyResult] = Field(default_factory=list)
    picked: list[PickedBale] = Field(default_factory=list)

    available_bales: int = 0
    total_bales: int = 0
    total_weight: float = 0
    total_clean_weight: float = 0
    total_cost: float = 0
    cost_per_unit_weight: Optional[float] = None
    cost_per_unit_clean_weight: Optional[float] = None
    wastage_perc: Optional[float] = None

    achieved: dict[str, Optional[float]] = Field(default_factory=dict)
    ignored_properties: list[str] = Field(default_factory=list)
    sci: Optional[float] = None
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    solve_seconds: Optional[float] = None
    time_limited: bool = False
