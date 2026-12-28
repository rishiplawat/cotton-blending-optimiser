import type { BaleRow, PropertyKey, TestMode } from '@/types'
import { HEADER_ALIASES } from '@/withheld'

/**
 * Read bale-wise test records out of a spreadsheet.
 *
 * Paste, like the carton import: selecting the rows in Excel and pasting puts
 * tab-separated text on the clipboard, and a .csv file drops through the same
 * parser. Columns are matched by header name, not position, because every
 * mill's HVI or ERP export orders them differently; anything unrecognised is
 * ignored.
 */

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '')

export interface BaleImport {
  rows: BaleRow[]
  testMode: TestMode
  /** Candy rate per variety found in the sheet, when given per bale. */
  candyRates: Record<string, number>
  recognised: string[]
  /** Header cells that matched nothing and were not used. */
  ignored: string[]
  warnings: string[]
}

const toNum = (v: string | undefined) => {
  if (v === undefined) return null
  const s = v.replace(/[,₹\s]/g, '')
  if (s === '' || s === '-') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

export function parseBales(text: string): BaleImport {
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '')
  const warnings: string[] = []
  if (lines.length < 2) {
    return { rows: [], testMode: 'HVI', candyRates: {}, recognised: [], ignored: [], warnings: ['Paste the header row and at least one bale.'] }
  }
  const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(';') && !lines[0].includes(',') ? ';' : ','
  const split = (l: string) => l.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
  const header = split(lines[0]).map(norm)

  const index: Record<string, number> = {}
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const i = header.findIndex((h) => aliases.includes(h))
    if (i >= 0 && !Object.values(index).includes(i)) index[key] = i
  }
  const recognised = Object.keys(index)
  const used = new Set(Object.values(index))
  const rawHeader = split(lines[0])
  const ignored = rawHeader.filter((h, i) => h.trim() !== '' && !used.has(i))
  if (index.baleNo === undefined) warnings.push('No bale number column found (for example "Bale No").')
  if (index.variety === undefined) warnings.push('No variety column found (for example "Variety"); all bales are treated as one variety.')

  const testMode: TestMode =
    index.upperHalfMeanLength !== undefined || index.meanLength !== undefined
      ? 'HVI'
      : index.twoPointFivePercSpanLength !== undefined
        ? 'ICC'
        : 'HVI'

  const propKeys: PropertyKey[] = [
    'twoPointFivePercSpanLength', 'fiftyPercSpanLength', 'upperHalfMeanLength', 'meanLength',
    'micronaire', 'strength', 'reflectance', 'maturityPerc', 'shortFibrePerc',
    'uniformityIndex', 'elongation', 'yellowness',
  ]

  const candyRates: Record<string, number> = {}
  const rows: BaleRow[] = []
  let skipped = 0
  lines.slice(1).forEach((line, n) => {
    const cells = split(line)
    const get = (k: string) => (index[k] === undefined ? undefined : cells[index[k]])
    const baleNo = (get('baleNo') ?? '').trim() || (index.baleNo === undefined ? String(n + 1) : '')
    if (!baleNo) { skipped++; return }
    const variety = (get('variety') ?? '').trim() || 'Cotton'
    const properties: BaleRow['properties'] = {}
    for (const k of propKeys) {
      const v = toNum(get(k))
      if (v !== null) properties[k] = v
    }
    const candy = toNum(get('costPerCandy'))
    if (candy !== null && candyRates[variety] === undefined) candyRates[variety] = candy
    rows.push({
      baleNo,
      variety,
      lot: (get('lot') ?? '').trim(),
      weight: toNum(get('weight')),
      cost: toNum(get('cost')),
      trashPerc: toNum(get('trashPerc')),
      yellowness: toNum(get('yellowness')),
      properties,
    })
  })
  if (skipped) warnings.push(`${skipped} rows without a bale number were skipped.`)
  const seen = new Set<string>(); const dupes = new Set<string>()
  for (const r of rows) (seen.has(r.baleNo) ? dupes : seen).add(r.baleNo)
  if (dupes.size) warnings.push(`Repeated bale numbers: ${[...dupes].slice(0, 5).join(', ')}${dupes.size > 5 ? '…' : ''}. Each bale must appear once.`)
  return { rows, testMode, candyRates, recognised, ignored, warnings }
}

/** A worked example: 3 varieties, 60 bales, HVI values with bale-to-bale spread. */
export function exampleBales(): string {
  const v = [
    { name: 'Shankar-6', lot: 'S6-112', uhml: 28.6, mic: 4.2, str: 29.0, rd: 77, b: 8.8, sfi: 9.5, rate: 56500 },
    { name: 'MCU-5', lot: 'M5-047', uhml: 30.6, mic: 3.8, str: 31.0, rd: 78, b: 8.2, sfi: 8.0, rate: 64000 },
    { name: 'DCH-32', lot: 'D32-019', uhml: 32.8, mic: 3.3, str: 33.5, rd: 76, b: 9.4, sfi: 7.0, rate: 76000 },
  ]
  let seed = 7
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280) - 0.5
  const out = ['Bale No\tVariety\tLot\tWeight kg\tCandy rate\tTrash %\tUHML\tMic\tStr\tRd\t+b\tSFI']
  v.forEach((c) => {
    for (let i = 1; i <= 20; i++) {
      out.push([
        `${c.lot}-${String(i).padStart(3, '0')}`, c.name, c.lot,
        (170 + rnd() * 8).toFixed(1), String(c.rate), (3 + rnd()).toFixed(1),
        (c.uhml + rnd() * 1.6).toFixed(1), (c.mic + rnd() * 0.5).toFixed(2),
        (c.str + rnd() * 2).toFixed(1), (c.rd + rnd() * 4).toFixed(1), (c.b + rnd() * 1.6).toFixed(1), (c.sfi + rnd() * 1.5).toFixed(1),
      ].join('\t'))
    }
  })
  return out.join('\n')
}
