"""What a set of bales blends to, and whether that meets a requirement.

This is the arithmetic any mill would do by hand to check a mixing. It knows
nothing about how the bales were chosen.
"""

from dataclasses import dataclass

LINT_LOSS_PERC = 2.0  # lost in the blow room, whatever the cotton


@dataclass(frozen=True)
class Bale:
    no: str
    variety: str
    kg: float
    trash: float  # %
    length: float  # upper half mean length, mm
    mic: float  # micronaire
    strength: float  # g/tex
    cost: int

    @property
    def clean_kg(self) -> float:
        """What is left to spin. Trash weighs, but adds nothing to the yarn."""
        return self.kg * (1 - (self.trash + LINT_LOSS_PERC) / 100)


@dataclass(frozen=True)
class Limits:
    kg: float  # clean weight wanted
    tolerance: float  # +/- %
    min_length: float
    mic_min: float
    mic_max: float
    min_strength: float


@dataclass(frozen=True)
class Blend:
    clean_kg: float
    cost: int
    length: float
    mic: float
    strength: float


def blend(bales: list[Bale]) -> Blend:
    """Averages by clean weight. Micronaire is fineness, weight per length, so
    it averages harmonically: half 3.0 and half 5.0 makes 3.75, not 4.0."""
    clean = [b.clean_kg for b in bales]
    total = sum(clean)
    return Blend(
        clean_kg=total,
        cost=sum(b.cost for b in bales),
        length=sum(c * b.length for c, b in zip(clean, bales, strict=True)) / total,
        mic=total / sum(c / b.mic for c, b in zip(clean, bales, strict=True)),
        strength=sum(c * b.strength for c, b in zip(clean, bales, strict=True)) / total,
    )


def broken_limits(b: Blend, want: Limits, eps: float = 1e-6) -> list[str]:
    """Which requirements a blend fails, in words. Empty when it meets them all."""
    lo, hi = want.kg * (1 - want.tolerance / 100), want.kg * (1 + want.tolerance / 100)
    checks = [
        (lo - eps <= b.clean_kg <= hi + eps, f"clean weight {b.clean_kg:.1f} kg is outside {lo:.0f} to {hi:.0f}"),
        (b.length >= want.min_length - eps, f"length {b.length:.3f} mm is under {want.min_length}"),
        (want.mic_min - eps <= b.mic <= want.mic_max + eps, f"micronaire {b.mic:.3f} is outside {want.mic_min} to {want.mic_max}"),
        (b.strength >= want.min_strength - eps, f"strength {b.strength:.3f} g/tex is under {want.min_strength}"),
    ]
    return [message for ok, message in checks if not ok]
