"""The checks' own arithmetic, against figures worked out by hand."""

import pytest
from blend import Bale, Limits, blend, broken_limits
from exhaustive import cheapest


def bale(no, *, kg=100, trash=3, length=30, mic=4, strength=30, cost=100):
    return Bale(no, "x", kg, trash, length, mic, strength, cost)


def test_clean_weight_leaves_out_trash_and_lint_loss():
    assert bale("a", kg=170, trash=3).clean_kg == pytest.approx(161.5)


def test_micronaire_averages_harmonically():
    assert blend([bale("a", mic=3), bale("b", mic=5)]).mic == pytest.approx(3.75)


def test_averages_go_by_clean_weight_not_by_bale():
    mix = blend([bale("a", kg=300, length=28), bale("b", kg=100, length=32)])
    assert mix.length == pytest.approx(29)


def test_the_cheapest_mix_is_not_always_the_cheapest_bales():
    want = Limits(kg=190, tolerance=1, min_length=30, mic_min=3, mic_max=5, min_strength=25)
    stock = [bale("cheap", length=28, cost=80), bale("cheap2", length=28.5, cost=85), bale("good", length=32, cost=120)]
    assert cheapest(stock, want) == 200
    assert broken_limits(blend(stock[:2]), want) == ["length 28.250 mm is under 30"]
    assert cheapest(stock[:2], want) is None


def test_it_refuses_a_stock_it_could_never_finish():
    with pytest.raises(ValueError, match="4,294,967,295 mixes"):
        cheapest([bale(str(i)) for i in range(32)], Limits(190, 1, 30, 3, 5, 25))
