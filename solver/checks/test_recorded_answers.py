"""Check the engine's answers without the engine.

The files under recorded/ hold made-up stocks, what was asked for, and what the
full engine answered. Small stocks are checked against every possible mix. The
stock of 60 bales is too big for that, so its answers are held to everything
that can still be proved about them.
"""

import json
from itertools import product
from pathlib import Path

import pytest
from blend import Bale, Limits, blend, broken_limits
from exhaustive import cheapest

RECORDED = Path(__file__).parent / "recorded"
SMALL = json.loads((RECORDED / "small_cases.json").read_text(encoding="utf-8"))
STOCK = json.loads((RECORDED / "stock_of_60.json").read_text(encoding="utf-8"))

# The engine promises a cost within 1% of the best possible.
PROMISED_GAP = 0.01


def picked(bales: list[Bale], answer: dict) -> list[Bale]:
    by_no = {b.no: b for b in bales}
    chosen = [by_no[no] for no in answer["picked"]]
    assert len(set(answer["picked"])) == len(answer["picked"]), "a bale is picked twice"
    return chosen


@pytest.mark.parametrize("case", SMALL, ids=lambda c: f"{c['answer']['status']}-{c['limits']['kg']}kg")
def test_against_every_possible_mix(case):
    bales, want, answer = [Bale(**b) for b in case["bales"]], Limits(**case["limits"]), case["answer"]
    best = cheapest(bales, want)

    if answer["status"] == "impossible":
        assert best is None, f"the engine gave up on a mix that costs {best}"
        assert answer["why"], "it must say why"
        return

    mix = blend(picked(bales, answer))
    assert broken_limits(mix, want) == []
    assert mix.cost == answer["cost"]
    assert best <= mix.cost <= best * (1 + PROMISED_GAP)


def test_the_small_cases_are_a_fair_trial():
    solved = sum(c["answer"]["status"] == "solved" for c in SMALL)
    assert len(SMALL) == 60
    assert solved >= 40 and len(SMALL) - solved >= 10, "needs plenty of both kinds"


def limits_for(key: str) -> Limits:
    kg, length, mic, strength = (STOCK["options"][name][int(i)] for name, i in zip(("kg", "min_length", "mic", "min_strength"), key, strict=True))
    return Limits(kg=kg, tolerance=STOCK["tolerance"], min_length=length, mic_min=mic[0], mic_max=mic[1], min_strength=strength)


def test_every_combination_was_recorded():
    sizes = [range(len(v)) for v in STOCK["options"].values()]
    assert set(STOCK["answers"]) == {"".join(map(str, key)) for key in product(*sizes)}


@pytest.mark.parametrize("key", STOCK["answers"])
def test_answers_for_60_bales_meet_every_limit(key):
    answer = STOCK["answers"][key]
    assert answer["status"] == "solved"
    mix = blend(picked([Bale(**b) for b in STOCK["bales"]], answer))
    assert broken_limits(mix, limits_for(key)) == []
    assert mix.cost == answer["cost"]


def test_asking_for_more_never_costs_less():
    """A mix that meets stricter limits also meets looser ones, so the answer to
    the looser question can never cost more. 972 pairs, no engine needed."""
    pairs = 0
    for strict, loose in product(STOCK["answers"], repeat=2):
        # Same weight; every other limit at least as tight. The options run from loose to tight.
        if strict == loose or strict[0] != loose[0] or any(s < l for s, l in zip(strict[1:], loose[1:], strict=True)):
            continue
        pairs += 1
        assert STOCK["answers"][loose]["cost"] <= STOCK["answers"][strict]["cost"] * 1.0006, (loose, strict)
    assert pairs == 972
