"""The parts of the engine that are not in the public version.

The calls to these functions, and the code around them, are the real ones.
"""

from typing import Optional

import pulp

from .schemas import SolveRequest


class WithheldError(NotImplementedError):
    """Raised where the public version stops."""

    def __init__(self, what: str):
        super().__init__(f"{what} is not included in the public version. See README.md.")


def add_quality_limits(prob: pulp.LpProblem, request: SolveRequest, bales: list[pulp.LpVariable], props: list[str]) -> None:
    """Add the constraints that keep each blended property within its limits."""
    raise WithheldError("The quality model")


def best_achievable(request: SolveRequest, prop: str, maximise: bool) -> Optional[float]:
    """The best value the available cottons could reach for one property."""
    raise WithheldError("The explanation of impossible mixes")


def spinning_consistency_index(**measures) -> Optional[float]:
    """The blend's Spinning Consistency Index, from its fibre values."""
    raise WithheldError("The spinning index calibration")
