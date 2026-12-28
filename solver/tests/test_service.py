"""What the service accepts and refuses, and which engine it would use."""

import pulp
import pytest
from fastapi.testclient import TestClient

from app import model
from app.main import app
from app.schemas import CottonInput, PropertyTarget

client = TestClient(app)


def bale(no, **changes):
    return {"bale_no": no, "variety": "Shankar-6", "weight": 170, "cost": 28000, "trash_perc": 3, "properties": {"micronaire": 4.0}} | changes


def order(bales, **changes):
    return {"test_mode": "HVI", "target_weight": 300, "bales": bales, "targets": {"micronaire": {"max": 4.2}}} | changes


def test_clean_weight_leaves_out_everything_lost_on_the_way():
    lot = CottonInput(name="a", cost_per_bale=1, weight_per_bale=200, trash_perc=3, lint_loss_perc=2, comber_noil_perc=15)
    assert lot.clean_weight_per_bale == pytest.approx(160)


@pytest.mark.parametrize(
    "bad, reason",
    [
        (order([bale("1"), bale("1")]), "repeated: 1"),
        (order([bale("1")], targets={"micronaire": {"min": 4.5, "max": 3.5}}), "min cannot exceed max"),
        (order([bale("1")], lint_loss_perc=-1), "greater than or equal to 0"),
        (order([bale("1", weight=0)]), "greater than 0"),
        (order([]), "at least 1 item"),
    ],
)
def test_a_request_that_makes_no_sense_is_refused_with_a_reason(bad, reason):
    res = client.post("/solve_bales", json=bad)
    assert res.status_code == 422
    assert reason in res.text


def test_too_many_bales_is_refused(monkeypatch):
    monkeypatch.setattr("app.main.MAX_BALES", 2)
    assert client.post("/solve_bales", json=order([bale(str(i)) for i in range(3)])).status_code == 413


def test_the_public_version_says_what_is_missing():
    res = client.post("/solve_bales", json=order([bale("1"), bale("2")]))
    assert res.status_code == 501
    assert "not included in the public version" in res.json()["detail"]


def test_highs_is_preferred_and_cbc_takes_over_without_it(monkeypatch):
    assert isinstance(model.pick_solver(), pulp.HiGHS)
    monkeypatch.setattr(pulp.HiGHS, "available", lambda self: False)
    assert isinstance(model.pick_solver(time_limit=5, gap=0.01), pulp.PULP_CBC_CMD)


def test_bale_wise_mixing_stops_within_one_per_cent_of_the_best_cost():
    assert model.BALE_GAP <= 0.01


@pytest.mark.parametrize(
    "status, sol_status, out_of_time, early",
    [
        (pulp.LpStatusOptimal, pulp.LpSolutionOptimal, False, False),
        (pulp.LpStatusOptimal, pulp.LpSolutionIntegerFeasible, False, True),
        (pulp.LpStatusNotSolved, pulp.LpSolutionNoSolutionFound, True, False),
        (pulp.LpStatusInfeasible, pulp.LpSolutionInfeasible, False, False),
    ],
)
def test_running_out_of_time_is_told_apart_from_impossible(status, sol_status, out_of_time, early):
    prob = pulp.LpProblem("p", pulp.LpMinimize)
    prob.status, prob.sol_status = status, sol_status
    assert model.ran_out_of_time(prob) is out_of_time
    assert model.stopped_early(prob) is early


def test_a_property_is_only_limited_when_every_cotton_reports_it():
    assert not PropertyTarget().is_active
    lots = [{"name": n, "cost_per_bale": 1, "weight_per_bale": 170, "properties": p} for n, p in (("a", {"strength": 30, "micronaire": 4}), ("b", {"micronaire": 4}))]
    request = model.SolveRequest(test_mode="HVI", target_weight=300, cottons=lots, targets={"strength": {"min": 29}, "micronaire": {"max": 4.2}})
    assert model.active_properties(request) == (["micronaire"], ["strength"])
