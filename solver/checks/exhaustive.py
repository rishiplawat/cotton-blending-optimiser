"""The cheapest valid mix, found the only way that needs no trust: try them all.

Every bale is either in or out, so n bales have 2**n - 1 possible mixes. That is
4,095 for 12 bales, and more than the atoms in the universe for 300, which is
why the product needs an optimiser and why this can only check small cases.
"""

from itertools import combinations

from blend import Bale, Limits, blend, broken_limits

MOST_BALES = 16


def cheapest(bales: list[Bale], want: Limits) -> int | None:
    """Lowest cost of any mix that meets every limit, or None if there is none."""
    if len(bales) > MOST_BALES:
        raise ValueError(f"{len(bales)} bales have {2 ** len(bales) - 1:,} mixes; the most this will try is {MOST_BALES} bales")
    best = None
    for n in range(1, len(bales) + 1):
        for mix in combinations(bales, n):
            result = blend(mix)
            if (best is None or result.cost < best) and not broken_limits(result, want):
                best = result.cost
    return best
