import { api } from './api'
import type {
  BaleMixResult,
  CottonLot,
  MixCottonInput,
  MixResult,
  MixSummary,
  PropertyKey,
  Targets,
  TestMode,
  WeightBasis,
} from '@/types'

/** The nine fibre properties, in the order a mill reads them off an HVI report. */
export const PROPERTY_KEYS = [
  'twoPointFivePercSpanLength',
  'fiftyPercSpanLength',
  'upperHalfMeanLength',
  'meanLength',
  'micronaire',
  'strength',
  'reflectance',
  'maturityPerc',
  'shortFibrePerc',
] as const

export const PROPERTY_LABELS: Record<string, string> = {
  twoPointFivePercSpanLength: '2.5% span length',
  fiftyPercSpanLength: '50% span length',
  upperHalfMeanLength: 'Upper half mean length',
  meanLength: 'Mean length',
  micronaire: 'Micronaire',
  strength: 'Strength',
  reflectance: 'Reflectance',
  maturityPerc: 'Maturity',
  shortFibrePerc: 'Short fibre',
  uniformityIndex: 'Uniformity index',
  elongation: 'Elongation',
  yellowness: 'Yellowness (+b)',
}

/**
 * Spinner step per fibre property.
 *
 * The browser default of 1 is useless here — nudging micronaire from 3.4 to
 * 4.4, or a span length by a whole millimetre, overshoots the entire useful
 * range.
 *
 * Note the browser snaps to the step grid on first press, so a standard value
 * of 77.5 steps to 77.6 or 77.4 rather than 77.7/77.3. That is intended: the
 * grid is what makes repeated presses land on round numbers.
 */
export const PROPERTY_STEP = 0.2

/**
 * Decimal places every fibre-property value is normalised to when its field
 * loses focus.
 *
 * This is what makes a column line up by place value. Right alignment alone
 * does not: "30" and "27.5" both end flush right, putting the 0 of one under
 * the 5 of the other and the decimal points a column apart. One decimal also
 * matches how HVI and ICC reports quote these figures.
 */
export const PROPERTY_DECIMALS = 1

export const PROPERTY_UNITS: Record<string, string> = {
  twoPointFivePercSpanLength: 'mm',
  fiftyPercSpanLength: 'mm',
  upperHalfMeanLength: 'mm',
  meanLength: 'mm',
  micronaire: 'µg/in',
  strength: 'g/tex',
  reflectance: 'Rd',
  maturityPerc: '%',
  shortFibrePerc: '%',
  uniformityIndex: '%',
  elongation: '%',
  yellowness: '+b',
}

/** Which length properties apply, given the instrument used. */
export function lengthKeysFor(testMode: TestMode) {
  return testMode === 'ICC'
    ? (['twoPointFivePercSpanLength', 'fiftyPercSpanLength'] as const)
    : (['upperHalfMeanLength', 'meanLength'] as const)
}

/** All properties relevant to a test mode: its lengths, then the shared five. */
export function propertyKeysFor(testMode: TestMode) {
  return [
    ...lengthKeysFor(testMode),
    'micronaire',
    'strength',
    'reflectance',
    'maturityPerc',
    'shortFibrePerc',
  ] as const
}

/* ── Inventory ─────────────────────────────────────────────────────── */

export async function listCottons(includeRetired = false): Promise<CottonLot[]> {
  const { data } = await api.get('/cottons', { params: { includeRetired } })
  return data.cottons
}

export async function createCotton(input: Partial<CottonLot>): Promise<CottonLot> {
  const { data } = await api.post('/cottons', input)
  return data.cotton
}

export async function updateCotton(id: string, input: Partial<CottonLot>): Promise<CottonLot> {
  const { data } = await api.patch(`/cottons/${id}`, input)
  return data.cotton
}

/** Retire, not delete — a lot named by a past mix must stay resolvable. */
export async function retireCotton(id: string, retire = true): Promise<CottonLot> {
  const { data } = await api.post(`/cottons/${id}/${retire ? 'retire' : 'restore'}`)
  return data.cotton
}

/* ── Mixing ───────────────────────────────────────────────────────── */

export interface MixRequest {
  /** Extraction rates for the laydown. The blow room and the comber both work
   *  on blended stock, so each is one rate for the mix and replaces whatever a
   *  cotton carried, including a saved lot's own stored figure. */
  lintLossPerc?: number
  comberNoilPerc?: number
  testMode: TestMode
  targetWeight: number | string
  weightBasis: WeightBasis
  weightTolerancePerc: number | string
  targetSource: 'system' | 'user'
  spunCount?: number | string
  usterLevel?: number | string
  /** Ring or open-end (rotor); open-end may carry spinning waste up to maxWastePerc. */
  spinningSystem?: 'ring' | 'oe'
  maxWastePerc?: number | string
  targets: Partial<Targets>
  cottons: MixCottonInput[]
  title?: string
  notes?: string
}

/** Compute a mix. Writes nothing — available to the demo account. */
export async function solveMix(
  request: MixRequest
): Promise<{ result: MixResult; canSave: boolean }> {
  const { data } = await api.post('/mixes/solve', request)
  return { result: data.result, canSave: data.canSave }
}

/** Record a mix. The server re-solves rather than trusting a posted result. */
export async function saveMix(request: MixRequest): Promise<{ _id: string }> {
  const { data } = await api.post('/mixes', request)
  return data.mix
}

export async function listMixes(limit = 50): Promise<{ mixes: MixSummary[]; total: number }> {
  const { data } = await api.get('/mixes', { params: { limit } })
  return { mixes: data.mixes, total: data.total }
}

export async function getMix(id: string) {
  const { data } = await api.get(`/mixes/${id}`)
  return data.mix
}

/** The standard targets for a count, so the wizard can preview them. */
export async function standardTargets(
  testMode: TestMode,
  usterLevel: number,
  spunCount: number,
  spinningSystem: 'ring' | 'oe' = 'ring'
): Promise<{ targets: Targets }> {
  const { data } = await api.get('/mixes/standard-targets', {
    params: { testMode, usterLevel, spunCount, spinningSystem },
  })
  return { targets: data.targets }
}

/* ── Bale-wise mixing ─────────────────────────────────────────────── */

export interface BaleMixRequest {
  testMode: TestMode
  targetWeight: number
  weightBasis: WeightBasis
  weightTolerancePerc: number
  lintLossPerc: number
  comberNoilPerc: number
  targetSource: 'user' | 'system'
  targets?: Partial<Record<PropertyKey, { min: number | null; max: number | null }>>
  spunCount?: number
  usterLevel?: number
  bales: {
    baleNo: string
    variety: string
    lot?: string
    weight: number
    cost: number
    trashPerc?: number | null
    properties: Partial<Record<PropertyKey, number | null>>
  }[]
}

/** Pick individual bales from bale-wise test data. Computes; saves nothing. */
export async function solveBaleMix(request: BaleMixRequest): Promise<BaleMixResult> {
  const { data } = await api.post('/mixes/bales/solve', request)
  return data.result as BaleMixResult
}

/**
 * Which way each property is better. Higher: length, strength, Rd, maturity,
 * uniformity, elongation. Lower: micronaire, short fibre, +b.
 */
export const LOWER_IS_BETTER: readonly string[] = ['micronaire', 'shortFibrePerc', 'yellowness']
export const BALE_EXTRA_KEYS = ['uniformityIndex', 'elongation', 'yellowness'] as const
