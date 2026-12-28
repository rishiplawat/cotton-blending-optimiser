// The mixing API around the solver: what it passes on, what it refuses, and
// what it keeps. The solver is replaced by one that records what it was asked.

const test = require("node:test");
const assert = require("node:assert/strict");
const { as, useDatabase } = require("./helpers");
const solver = require("../services/solverClient");
const MixJob = require("../models/MixJob");

useDatabase(test);

let asked;
test.beforeEach((t) => {
  asked = null;
  t.mock.method(solver, "solve", async (request) => {
    asked = request;
    const [first] = request.cottons;
    return { status: "optimal", message: "ok", cottons: [{ name: first.name, bales: 60, weight: 10200, clean_weight: 9690, cost: 60 * first.cost_per_bale, share_perc: 100 }], total_bales: 60, total_cost: 60 * first.cost_per_bale, achieved: { upper_half_mean_length: 29 } };
  });
  t.mock.method(solver, "solveBales", async (request) => {
    asked = request;
    const [b] = request.bales;
    return { status: "optimal", message: "ok", available_bales: request.bales.length, varieties: [{ variety: b.variety, bales: 1, available: 1, bale_nos: [b.bale_no] }], picked: [{ bale_no: b.bale_no, variety: b.variety, clean_weight: 161 }], achieved: { short_fibre_perc: 8 } };
  });
});

const lot = { name: "Shankar-6", costPerCandy: 60000, weightPerBale: 170, trashPerc: 3, properties: { micronaire: 4 } };
const mix = (changes) => ({ testMode: "HVI", targetWeight: 9700, targets: { micronaire: { max: 4.3 } }, cottons: [lot], ...changes });
const bales = (...list) => ({ testMode: "HVI", targetWeight: 300, targets: {}, bales: list });
const bale = (baleNo, changes) => ({ baleNo, variety: "S6", weight: 170, cost: 28000, ...changes });

test("a price per candy reaches the solver as the cost of one bale", async () => {
  await as("asha", "post", "/mixes/solve").send(mix()).expect(200);
  assert.ok(Math.abs(asked.cottons[0].cost_per_bale - (60000 * 170) / 355.62) < 0.01);
  assert.deepEqual(asked.targets.micronaire, { min: null, max: 4.3 });
});

test("losses that belong to the whole mixing replace whatever a cotton carried", async () => {
  await as("asha", "post", "/mixes/solve").send(mix({ lintLossPerc: 2, comberNoilPerc: 16, cottons: [{ ...lot, lintLossPerc: 9 }] })).expect(200);
  assert.deepEqual([asked.cottons[0].lint_loss_perc, asked.cottons[0].comber_noil_perc, asked.cottons[0].trash_perc], [2, 16, 3]);
});

test("figures no mill could have are refused, not costed", async () => {
  for (const [changes, reason] of [
    [{ lintLossPerc: 40 }, /not plausible/],
    [{ comberNoilPerc: 3 }, /between 8% and 32%/],
    [{ targetWeight: 0 }, /quantity you need/],
    [{ cottons: [] }, /at least one cotton/],
    [{ cottons: [{ ...lot, costPerCandy: 0 }] }, /cost per candy/],
  ]) {
    const res = await as("asha", "post", "/mixes/solve").send(mix(changes)).expect(400);
    assert.match(res.body.message, reason);
  }
  assert.equal(asked, null, "nothing reached the solver");
});

test("bale-wise: each bale goes to the solver once, and the answer names the bales to pick", async () => {
  const res = await as("asha", "post", "/mixes/bales/solve").send(bales(bale("B1"), bale("B2"))).expect(200);
  assert.deepEqual(asked.bales.map((b) => b.bale_no), ["B1", "B2"]);
  assert.deepEqual(res.body.result.varieties[0].baleNos, ["B1"]);
  assert.equal(res.body.result.achieved.shortFibrePerc, 8);

  const twice = await as("asha", "post", "/mixes/bales/solve").send(bales(bale("B1"), bale("B1"))).expect(400);
  assert.match(twice.body.message, /B1 appears more than once/);
  const weightless = await as("asha", "post", "/mixes/bales/solve").send(bales(bale("B1", { weight: 0 }))).expect(400);
  assert.match(weightless.body.message, /B1: enter its weight/);
});

test("a saved mix keeps the prices it was worked out with", async () => {
  const saved = (await as("asha", "post", "/cottons").send({ ...lot, costBasis: "candy" }).expect(201)).body.cotton;
  const { _id } = (await as("asha", "post", "/mixes").send(mix({ title: "40s, June", createdByName: "Not me", cottons: [{ lotId: saved._id }] })).expect(201)).body.mix;
  await as("asha", "patch", `/cottons/${saved._id}`).send({ costPerCandy: 90000 }).expect(200);

  const kept = (await as("ben", "get", `/mixes/${_id}`).expect(200)).body.mix;
  assert.equal(kept.cottons[0].costPerCandy, 60000);
  assert.equal(kept.createdByName, "Asha", "the author comes from the session, not the request");
});

test("one mill cannot read another's mixes or use its cottons", async () => {
  const saved = (await as("asha", "post", "/cottons").send(lot).expect(201)).body.cotton;
  const { _id } = (await as("asha", "post", "/mixes").send(mix()).expect(201)).body.mix;
  await as("stranger", "get", `/mixes/${_id}`).expect(404);
  await as("stranger", "post", "/mixes/solve").send(mix({ cottons: [{ lotId: saved._id }] })).expect(404);
  assert.equal((await as("stranger", "get", "/mixes").expect(200)).body.total, 0);
});

test("a mix can be superseded but never deleted", async () => {
  const { _id } = (await as("asha", "post", "/mixes").send(mix()).expect(201)).body.mix;
  await as("asha", "delete", `/mixes/${_id}`).expect(404);
  await assert.rejects(MixJob.deleteOne({ _id }), /append-only/);
  await assert.rejects(MixJob.findOneAndDelete({ _id }), /append-only/);
  assert.equal((await as("asha", "post", `/mixes/${_id}/supersede`).send({ reason: "Price changed" }).expect(200)).body.mix.superseded, true);
  assert.equal(await MixJob.countDocuments({ _id }), 1);
});

test("the public version says when it is asked for the standard limits", async () => {
  const res = await as("asha", "post", "/mixes/solve").send(mix({ targetSource: "system", spunCount: 40, usterLevel: 25 })).expect(501);
  assert.match(res.body.message, /not included in the public version/);
});
