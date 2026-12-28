/**
 * Cotton pricing units.
 *
 * Mirrors backend/data/cottonUnits.js. Duplicated rather than shared because
 * the browser needs to show the derived figure live as someone types, before
 * anything is sent — and a round trip per keystroke to avoid one constant
 * would be a worse trade.
 */

/** One candy in kilograms: 784 lb, which the trade rounds to 355.62. */
export const CANDY_KG = 355.62

export function candyRateToBaleCost(costPerCandy: number, weightPerBale: number): number | null {
  if (!(costPerCandy > 0) || !(weightPerBale > 0)) return null
  return (costPerCandy * weightPerBale) / CANDY_KG
}

export function baleCostToCandyRate(costPerBale: number, weightPerBale: number): number | null {
  if (!(costPerBale > 0) || !(weightPerBale > 0)) return null
  return (costPerBale * CANDY_KG) / weightPerBale
}

export type CostBasis = 'candy' | 'bale'

/**
 * The figure the user did not type, worked out from the one they did.
 *
 * Returns null when there is not enough to compute it, so the field can show a
 * dash rather than a confident zero.
 */
export function derivedCost(
  basis: CostBasis,
  entered: string,
  weightPerBale: string
): number | null {
  const value = Number(entered)
  const weight = Number(weightPerBale)
  if (!Number.isFinite(value) || !Number.isFinite(weight)) return null
  return basis === 'candy'
    ? candyRateToBaleCost(value, weight)
    : baleCostToCandyRate(value, weight)
}
