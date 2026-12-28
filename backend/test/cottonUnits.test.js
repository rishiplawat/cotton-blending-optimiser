// Cotton is quoted per candy (355.62 kg) and the optimiser counts bales, so
// there is a conversion between the two. It is worth testing directly because
// getting it wrong is not visible: the numbers stay plausible, the solve still
// succeeds, and the mix it returns is simply the wrong one.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CANDY_KG,
  candyRateToBaleCost,
  baleCostToCandyRate,
  costBasisOf,
} = require("../data/cottonUnits");

test("a candy is 355.62 kg", () => {
  // 784 lb. Rounded as the trade rounds it, so our arithmetic agrees with the
  // costing sheet it will be checked against.
  assert.equal(CANDY_KG, 355.62);
});

test("a candy rate becomes a bale cost via the bale weight", () => {
  // ₹66,000/candy on a 170 kg bale.
  const bale = candyRateToBaleCost(66000, 170);
  assert.ok(Math.abs(bale - 31551) < 1, `got ${bale}`);
  // Which is ₹186/kg — a real cotton price. Read as a per-bale figure the same
  // ₹66,000 would be ₹388/kg, about double anything that trades.
  assert.ok(Math.abs(bale / 170 - 185.6) < 0.5);
});

test("the conversion depends on bale weight, which is the whole point", () => {
  // The same rate against different bales is a different cost per bale.
  // Treating a candy rate as a flat per-bale figure erases this, charges a
  // light bale like a heavy one, and so compares cottons wrongly. A uniformly
  // wrong cost would still pick the right mix; this does not.
  const heavy = candyRateToBaleCost(70000, 170);
  const light = candyRateToBaleCost(70000, 160);
  assert.ok(heavy > light);
  assert.ok(Math.abs(heavy / light - 170 / 160) < 1e-9);
});

test("converting back and forth returns the original", () => {
  const rate = 82500;
  const bale = candyRateToBaleCost(rate, 165);
  assert.ok(Math.abs(baleCostToCandyRate(bale, 165) - rate) < 1e-6);
});

test("a missing or nonsensical input yields null, not a wrong number", () => {
  for (const [rate, weight] of [
    [0, 170],
    [null, 170],
    [66000, 0],
    [66000, null],
    [undefined, undefined],
  ]) {
    assert.equal(candyRateToBaleCost(rate, weight), null);
    assert.equal(baleCostToCandyRate(rate, weight), null);
  }
});

test("an explicit basis is honoured", () => {
  assert.equal(costBasisOf({ costBasis: "bale", costPerCandy: 66000 }), "bale");
  assert.equal(costBasisOf({ costBasis: "candy", costPerBale: 31000 }), "candy");
});

test("an omitted basis is inferred from what is present", () => {
  // The compatibility case that matters: a caller sending only a bale cost
  // means a bale cost. Defaulting it to candy would halve the figure silently.
  assert.equal(costBasisOf({ costPerBale: 31000 }), "bale");
  assert.equal(costBasisOf({ costPerCandy: 66000 }), "candy");
  assert.equal(costBasisOf({}), "candy");
});

test("an unrecognised basis string does not slip through", () => {
  // Falls back to inference rather than being trusted as-is.
  assert.equal(costBasisOf({ costBasis: "kg", costPerBale: 31000 }), "bale");
});
