// How cotton is priced, and how that becomes a cost the optimiser can use.
//
// Indian cotton trades per CANDY, a weight unit of 355.62 kg (784 lb). A bale
// is a physical package, commonly 170 kg but varying by press and by station.
// The two are not interchangeable and the difference is not small: a rate
// quoted per candy read as if it were per bale roughly doubles the cost.
//
// Worse, it does not merely inflate the total. Because a candy rate is a rate
// per unit weight, converting it to a bale cost depends on that lot's bale
// weight. Treating the rate as a flat per-bale figure charges a 160 kg bale
// the same as a 170 kg one, so the *relative* costs are wrong and the mix the
// optimiser picks is wrong with them. A uniformly inflated cost would at least
// have left the answer intact; this does not.
//
// The optimiser works in cost per bale, since bales are what it counts. So a
// candy rate is converted on the way in, using the lot's own bale weight.

/**
 * One candy, in kilograms.
 *
 * 784 lb exactly, which is 355.6194... kg. The trade rounds to 355.62 and so
 * does every mill costing sheet, so rounding here keeps our arithmetic
 * agreeing with the paperwork it will be checked against.
 */
const CANDY_KG = 355.62;

/** Cost of one bale, from a candy rate and that lot's bale weight. */
function candyRateToBaleCost(costPerCandy, weightPerBale) {
  if (!(costPerCandy > 0) || !(weightPerBale > 0)) return null;
  return (costPerCandy * weightPerBale) / CANDY_KG;
}

/** The reverse: what a bale cost implies as a candy rate. */
function baleCostToCandyRate(costPerBale, weightPerBale) {
  if (!(costPerBale > 0) || !(weightPerBale > 0)) return null;
  return (costPerBale * CANDY_KG) / weightPerBale;
}

/**
 * Fill in whichever figure was not entered.
 *
 * A mill quotes one or the other depending on where the cotton came from —
 * candy from a trader, per bale from a ginner — so both are stored and either
 * may be the one that was typed. `basis` records which, because that is the
 * number the user is responsible for and the one to show them unrounded.
 */
function resolveCost({ basis, costPerCandy, costPerBale, weightPerBale }) {
  if (basis === "bale") {
    return {
      basis: "bale",
      costPerBale: costPerBale ?? null,
      costPerCandy: baleCostToCandyRate(costPerBale, weightPerBale),
    };
  }
  return {
    basis: "candy",
    costPerCandy: costPerCandy ?? null,
    costPerBale: candyRateToBaleCost(costPerCandy, weightPerBale),
  };
}

/**
 * Which cost figure the caller supplied.
 *
 * An explicit basis wins. Otherwise infer from what is actually present:
 * a request carrying only a bale cost means a bale cost, and defaulting such a
 * request to "candy" would silently reinterpret the number as a rate and halve
 * the cost. Candy is the default only for choosing which field to *ask* for.
 */
function costBasisOf(entry) {
  if (entry.costBasis === "bale" || entry.costBasis === "candy") return entry.costBasis;
  if (Number(entry.costPerCandy) > 0) return "candy";
  if (Number(entry.costPerBale) > 0) return "bale";
  return "candy";
}

module.exports = {
  costBasisOf,
  CANDY_KG,
  candyRateToBaleCost,
  baleCostToCandyRate,
  resolveCost,
};
