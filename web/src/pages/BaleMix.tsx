import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { AlertTriangle, Check, Download, FileDown, FileSpreadsheet, Play, Upload } from 'lucide-react'
import AppLayout from '@/components/AppLayout'
import { Alert, Button, Card, Field, money, num } from '@/components/ui'
import { useT } from '@/i18n'
import { ApiError } from '@/services/api'
import { exampleBales, parseBales, type BaleImport } from '@/services/baleImport'
import { xlsxToTsv } from '@/services/xlsxRead'
import { buildBrandedXlsx, downloadBlob, type Cell } from '@/services/xlsxWrite'
import {
  PROPERTY_LABELS,
  BALE_EXTRA_KEYS,
  LOWER_IS_BETTER,
  PROPERTY_UNITS,
  propertyKeysFor,
  solveBaleMix,
  type BaleMixRequest,
} from '@/services/cotton'
import { candyRateToBaleCost } from '@/services/units'
import { ConfirmLaydown, ConnectBaleStock, StockStrip, useStockConnected } from '@/pages/BaleStock'
import { useAuth } from '@/store/useAuth'
import { autoBands } from '@/withheld'
import type { BaleMixResult, BaleRow, PropertyKey, TestMode, WeightBasis } from '@/types'

/**
 * Bale-wise mixing.
 *
 * For a mill that tests every bale. The lot optimiser treats every bale of a
 * lot as identical to the lot average; here each bale carries its own test
 * values, and the optimiser picks the actual bales — so the answer is how many
 * bales of each variety *and which bale numbers*.
 */

const USTER_LEVELS = [5, 25, 50, 75, 95]

interface VarietySetting {
  candyRate: string
  weight: string
}

type Range = { min: string; max: string }

const selectClass =
  'w-full rounded-lg border border-hairline bg-white px-2 py-1.5 text-sm outline-none focus:border-brand-500'
const cellClass =
  'tabular w-full rounded border border-hairline px-2 py-0.5 text-right text-sm outline-none focus:border-brand-500 focus:ring-1 focus:ring-brand-500/20'

const TEMPLATE_URL = `${import.meta.env.BASE_URL}templates/SlimIoT_Bale_Data_Template.xlsx`

const COLUMN_NAMES: Record<string, string> = {
  baleNo: 'Bale No',
  variety: 'Variety',
  lot: 'Lot',
  weight: 'Weight',
  cost: 'Cost per bale',
  costPerCandy: 'Candy rate',
  trashPerc: 'Trash',
}

/** Colour band: bales are picked only within centre ± tolerance. */
export type Band = { centre: string; tol: string }
export type ColourKey = 'reflectance' | 'yellowness'
const COLOUR: { key: ColourKey; label: string; unit: string; hint: string }[] = [
  { key: 'reflectance', label: 'Reflectance (Rd)', unit: 'Rd', hint: 'e.g. ± 1.5' },
  { key: 'yellowness', label: 'Yellowness (+b)', unit: '+b', hint: 'e.g. ± 0.5' },
]

const colourValue = (r: BaleRow, k: ColourKey) => (k === 'reflectance' ? r.properties.reflectance : r.yellowness) ?? null

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const a = [...xs].sort((x, y) => x - y)
  const m = Math.floor(a.length / 2)
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

function inBand(v: number | null, b: Band | undefined) {
  if (!b) return true
  const c = numOrNull(b.centre)
  const t = numOrNull(b.tol)
  if (c === null || t === null) return true
  if (v === null) return false
  return v >= c - t - 1e-9 && v <= c + t + 1e-9
}

/** Shorter names than the lot screen uses: the tables here are wide. */
const SHORT: Record<string, string> = { upperHalfMeanLength: 'UHML', meanLength: 'ML', uniformityIndex: 'UI', elongation: 'Elongation', yellowness: 'Yellowness (+b)', reflectance: 'Reflectance (Rd)' }
const label = (k: string) => SHORT[k] ?? PROPERTY_LABELS[k] ?? k

const numOrNull = (v: string) => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v))

export default function BaleMix() {
  const t = useT()
  const { mill } = useAuth()

  const [text, setText] = useState('')
  const [data, setData] = useState<BaleImport | null>(null)
  const [settings, setSettings] = useState<Record<string, VarietySetting>>({})
  const [testMode, setTestMode] = useState<TestMode>(mill?.defaults.testMode ?? 'HVI')

  const [targetWeight, setTargetWeight] = useState('3000')
  const [weightBasis, setWeightBasis] = useState<WeightBasis>(mill?.defaults.weightBasis ?? 'clean')
  const [tolerance, setTolerance] = useState(String(mill?.defaults.weightTolerancePerc ?? 2))
  const [lintLossPerc, setLintLossPerc] = useState(String(mill?.defaults.lintLossPerc ?? 2))
  const [comberNoilPerc, setComberNoilPerc] = useState('')

  const [targetSource, setTargetSource] = useState<'system' | 'user'>('user')
  const [spunCount, setSpunCount] = useState('40')
  const [usterLevel, setUsterLevel] = useState(String(mill?.defaults.usterLevel ?? 50))
  const [targets, setTargets] = useState<Record<string, Range>>({})
  const [accept, setAccept] = useState<Record<string, Range>>({})
  const [colour, setColour] = useState<Record<ColourKey, Band>>({ reflectance: { centre: '', tol: '' }, yellowness: { centre: '', tol: '' } })

  const [result, setResult] = useState<BaleMixResult | null>(null)
  const [error, setError] = useState('')
  // Bales loaded from the mill's own stock: a picked laydown can then be confirmed and deducted.
  const [fromStock, setFromStock] = useState(false)
  const stockConnected = useStockConnected()

  // The instrument's standard properties, plus UI, elongation and +b when the
  // uploaded data has them.
  const keys = useMemo(() => {
    const base = [...propertyKeysFor(testMode)] as PropertyKey[]
    const extras = BALE_EXTRA_KEYS.filter((k) => (data?.rows ?? []).some((r) => r.properties[k] !== null && r.properties[k] !== undefined))
    return [...base, ...extras] as readonly PropertyKey[]
  }, [testMode, data])

  function read(source: string, stock = false) {
    setFromStock(stock)
    const parsed = parseBales(source)
    setData(parsed)
    setResult(null)
    setError('')
    setTestMode(parsed.testMode)
    const next: Record<string, VarietySetting> = {}
    for (const r of parsed.rows) {
      if (next[r.variety]) continue
      next[r.variety] = {
        candyRate: parsed.candyRates[r.variety] ? String(parsed.candyRates[r.variety]) : settings[r.variety]?.candyRate ?? '',
        weight: settings[r.variety]?.weight ?? '170',
      }
    }
    setSettings(next)
    // The target is left blank (automatic); the tolerance stays as set.
    setColour((prev) => ({
      reflectance: { centre: '', tol: prev.reflectance.tol },
      yellowness: { centre: '', tol: prev.yellowness.tol },
    }))
  }

  function loadExample() {
    const sample = exampleBales()
    setText(sample)
    read(sample)
    setTargetWeight('3000')
    setTargetSource('user')
    setTargets({ upperHalfMeanLength: { min: '30.2', max: '' }, micronaire: { min: '3.6', max: '4.0' }, strength: { min: '30.5', max: '' } })
    setAccept({ micronaire: { min: '3.1', max: '4.5' } })
    setColour({ reflectance: { centre: '', tol: '2' }, yellowness: { centre: '', tol: '0.8' } })
  }

  const [fileName, setFileName] = useState('')

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError('')
    try {
      const lower = file.name.toLowerCase()
      let content: string
      if (lower.endsWith('.xlsx')) content = await xlsxToTsv(file, 'Bales')
      else if (lower.endsWith('.xls')) {
        setError(t('That is an old .xls file. In Excel, save it as .xlsx (or CSV) and upload again.'))
        return
      } else content = await file.text()
      setFileName(file.name)
      setText(content)
      read(content)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Could not read that file.'))
    }
  }

  /** Per-variety averages, so the mill sees what it pasted. */
  const varieties = useMemo(() => {
    if (!data) return []
    const map = new Map<string, { count: number; sums: Record<string, number>; ns: Record<string, number> }>()
    for (const r of data.rows) {
      const g = map.get(r.variety) ?? { count: 0, sums: {}, ns: {} }
      g.count++
      for (const k of keys) {
        const v = r.properties[k]
        if (v !== null && v !== undefined) {
          g.sums[k] = (g.sums[k] ?? 0) + v
          g.ns[k] = (g.ns[k] ?? 0) + 1
        }
      }
      map.set(r.variety, g)
    }
    return [...map.entries()].map(([name, g]) => ({
      name,
      count: g.count,
      avg: Object.fromEntries(keys.map((k) => [k, g.ns[k] ? g.sums[k] / g.ns[k] : null])),
    }))
  }, [data, keys])

  /** Bales passing the property ranges, before the colour band is applied. */
  const ranged = useMemo(() => {
    if (!data) return []
    return data.rows.filter((r) =>
      keys.every((k) => {
        const a = accept[k]
        if (!a) return true
        const v = r.properties[k]
        const lo = numOrNull(a.min)
        const hi = numOrNull(a.max)
        if (lo === null && hi === null) return true
        if (v === null || v === undefined) return false
        return (lo === null || v >= lo) && (hi === null || v <= hi)
      })
    )
  }, [data, accept, keys])

  /**
   * The bands actually applied. Where only a tolerance is given, the target is
   * chosen automatically (see withheld.ts).
   */
  const bands = useMemo(() => autoBands(ranged, colour), [ranged, colour])

  /** Bales that pass the per-bale acceptance ranges (the mill's "ranges"). */
  const eligible = useMemo(() => {
    if (!data) return []
    return data.rows.filter((r) =>
      COLOUR.every((c) => inBand(colourValue(r, c.key), bands[c.key])) &&
      keys.every((k) => {
        const a = accept[k]
        if (!a) return true
        const v = r.properties[k]
        const lo = numOrNull(a.min)
        const hi = numOrNull(a.max)
        if (lo === null && hi === null) return true
        if (v === null || v === undefined) return false
        return (lo === null || v >= lo) && (hi === null || v <= hi)
      })
    )
  }, [data, accept, keys, bands])

  const solve = useMutation({
    mutationFn: (req: BaleMixRequest) => solveBaleMix(req),
    onSuccess: (res) => {
      setResult(res)
      setError('')
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : t('The optimiser could not be reached.')),
  })

  function run() {
    if (!data || !eligible.length) {
      setError(t('Paste your bale-wise test data first.'))
      return
    }
    const missing: string[] = []
    const bales = eligible.map((r) => {
      const s = settings[r.variety]
      const weight = r.weight ?? Number(s?.weight || 0)
      const cost = r.cost ?? candyRateToBaleCost(Number(s?.candyRate || 0), weight)
      if (!cost) missing.push(r.variety)
      return {
        baleNo: r.baleNo,
        variety: r.variety,
        lot: r.lot || undefined,
        weight,
        cost: cost ?? 0,
        trashPerc: r.trashPerc,
        properties: r.properties,
      }
    })
    if (missing.length) {
      setError(t('Enter the candy rate for: {names}.', { names: [...new Set(missing)].join(', ') }))
      return
    }
    const req: BaleMixRequest = {
      testMode,
      targetWeight: Number(targetWeight),
      weightBasis,
      weightTolerancePerc: Number(tolerance) || 2,
      lintLossPerc: Number(lintLossPerc) || 0,
      comberNoilPerc: Number(comberNoilPerc) || 0,
      targetSource,
      bales,
    }
    if (targetSource === 'system') {
      req.spunCount = Number(spunCount)
      req.usterLevel = Number(usterLevel)
    } else {
      req.targets = Object.fromEntries(
        keys.map((k) => [k, { min: numOrNull(targets[k]?.min ?? ''), max: numOrNull(targets[k]?.max ?? '') }])
      )
    }
    solve.mutate(req)
  }

  async function downloadPicked() {
    if (!result) return
    const byNo = new Map((data?.rows ?? []).map((r) => [r.baleNo, r]))
    const props = keys.filter((k) => (data?.rows ?? []).some((r) => r.properties[k] !== null && r.properties[k] !== undefined))
    const head = ['Variety', 'Bale No', 'Lot', 'Gross kg', 'Clean kg', 'Cost', ...props.map((k) => label(k))]
    const rows: Cell[][] = [head]
    for (const v of result.varieties) {
      for (const p of result.picked.filter((x) => x.variety === v.variety)) {
        const r = byNo.get(p.baleNo)
        rows.push([v.variety, p.baleNo, p.lot ?? '', p.weight, p.cleanWeight, p.cost, ...props.map((k) => {
          const x = r?.properties[k]
          return typeof x === 'number' ? x : x == null ? '' : String(x)
        })])
      }
    }
    const date = new Date().toISOString().slice(0, 10)
    downloadBlob(await buildBrandedXlsx([{ name: 'Bale mix', rows, headerRows: [0], widths: [16, 12, 12, 10, 10, 10, ...props.map(() => 10)] }], 'Bale-wise mixing: bales picked'), `bale-mix-${date}.xlsx`)
  }

  const setRange = (which: 'targets' | 'accept', k: string, side: 'min' | 'max', v: string) =>
    (which === 'targets' ? setTargets : setAccept)((prev) => ({ ...prev, [k]: { min: prev[k]?.min ?? '', max: prev[k]?.max ?? '', [side]: v } }))

  return (
    <AppLayout
      title={t('Cotton Mixing – Bale optimiser')}
      subtitle={t('For mills that test 100 % of bales: works with each bale’s recorded fibre values.')}
    >
      {error && (
        <div className="mb-4">
          <Alert tone="error">{error}</Alert>
        </div>
      )}

      <Alert tone="info" title={t('Which optimiser is yours?')}>
        {t(
          'The SlimIoT Bale optimiser works with the recorded fibre characteristics of each bale, so it suits mills that test 100 % of their bales. It tells you how many bales to take from each variety and exactly which bale numbers, so every mixing stays on target with the least variation. Mills that work with sampling instead of testing each bale should use Cotton Mixing – Lot optimiser.'
        )}
      </Alert>

      {/* ── 1. Bale data ─────────────────────────────────────────────── */}
      <Card title={t('1. Bale-wise test data')} tone="input" className="mb-3 mt-4">
        <StockStrip
          onLoad={(rows, n) => {
            setText(rows)
            read(rows, true)
            setFileName(`${n} ${t('bales from your stock')}`)
          }}
        />
        {!stockConnected && <ConnectBaleStock inline />}
        <p className="mb-2 text-sm text-ink-secondary">
          {t(
            'Download the Excel template, fill one row per tested bale (bale number, variety and the test values; lot, weight, candy rate and trash are optional) and upload it. You can also paste the rows straight from your HVI or ERP export, with the header row.'
          )}
        </p>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <a
            href={TEMPLATE_URL}
            download
            className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-white px-4 py-1.5 text-sm font-semibold text-ink hover:bg-paper"
          >
            <FileDown className="h-4 w-4" /> {t('Download Excel template')}
          </a>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-1.5 text-sm font-semibold text-white hover:bg-brand-600">
            <Upload className="h-4 w-4" /> {t('Upload filled file (.xlsx or .csv)')}
            <input type="file" accept=".xlsx,.csv,.txt,.xls" onChange={onFile} className="hidden" />
          </label>
          {fileName && <span className="text-xs text-ink-muted">{fileName}</span>}
        </div>
        <p className="mb-1 text-xs text-ink-muted">{t('Or paste the rows here:')}</p>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={5}
          spellCheck={false}
          placeholder={'Bale No\tVariety\tLot\tWeight kg\tCandy rate\tTrash %\tUHML\tMic\tStr\tRd\tSFI'}
          className="w-full rounded-lg border border-hairline bg-white px-3 py-2 font-mono text-xs outline-none focus:border-brand-500"
        />
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => read(text)} disabled={!text.trim()}>
            <FileSpreadsheet className="h-4 w-4" /> {t('Read the pasted rows')}
          </Button>
          <Button variant="secondary" onClick={loadExample}>
            {t('Load an example (60 bales)')}
          </Button>
        </div>

        {data && (
          <div className="mt-4">
            {data.warnings.map((w, i) => (
              <p key={i} className="mb-1 flex gap-2 text-xs text-amber-700">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> {t(w)}
              </p>
            ))}
            {data.ignored.length > 0 && (
              <p className="mb-1 flex gap-2 text-xs text-amber-700">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {t('Columns not used in the calculation: {cols}. Supported: Bale No, Variety, Lot, Weight, Candy rate, Cost per bale, Trash, UHML, ML, 2.5% SL, 50% SL, Mic, Str, Rd, +b, SFI, Maturity, UI, Elongation.', { cols: data.ignored.join(', ') })}
              </p>
            )}
            <p className="mb-2 text-sm text-ink">
              {t('{n} bales read from {v} varieties ({mode} values). Columns recognised: {cols}.', {
                n: data.rows.length,
                v: varieties.length,
                mode: testMode,
                cols: data.recognised.map((c) => t(COLUMN_NAMES[c] ?? label(c))).join(', '),
              })}
            </p>
            <div className="-mx-5 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-y border-hairline text-left text-xs text-ink-muted">
                    <th className="px-5 py-2 font-medium">{t('Variety')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Bales')}</th>
                    {keys.map((k) => (
                      <th key={k} className="px-3 py-2 text-right font-medium">
                        {t(label(k))}
                      </th>
                    ))}
                    <th className="px-3 py-2 text-right font-medium">{t('Candy rate')}</th>
                    <th className="px-5 py-2 text-right font-medium">{t('Bale kg if blank')}</th>
                  </tr>
                </thead>
                <tbody>
                  {varieties.map((v) => (
                    <tr key={v.name} className="border-b border-hairline last:border-0">
                      <td className="whitespace-nowrap px-5 py-1.5 font-medium text-ink">{v.name}</td>
                      <td className="tabular px-3 py-1.5 text-right">{v.count}</td>
                      {keys.map((k) => (
                        <td key={k} className="tabular px-3 py-1.5 text-right text-ink-secondary">
                          {v.avg[k] === null ? '—' : num(v.avg[k] as number, 2)}
                        </td>
                      ))}
                      <td className="px-3 py-1.5" style={{ minWidth: 110 }}>
                        <input
                          type="number"
                          className={cellClass}
                          value={settings[v.name]?.candyRate ?? ''}
                          onChange={(e) => setSettings((p) => ({ ...p, [v.name]: { ...p[v.name], candyRate: e.target.value } }))}
                        />
                      </td>
                      <td className="px-5 py-1.5" style={{ minWidth: 90 }}>
                        <input
                          type="number"
                          className={cellClass}
                          value={settings[v.name]?.weight ?? '170'}
                          onChange={(e) => setSettings((p) => ({ ...p, [v.name]: { ...p[v.name], weight: e.target.value } }))}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-ink-muted">
              {t('Averages are shown for reference only; the optimiser uses each bale’s own values. The candy rate is used for bales without their own cost.')}
            </p>
          </div>
        )}
      </Card>

      {/* ── 2. Requirement ───────────────────────────────────────────── */}
      <Card title={t('2. Mixing requirement')} tone="input" className="mb-3">
        <div className="grid gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          <Field label={t('Total mixing')} type="number" suffix="kg" value={targetWeight} onChange={(e) => setTargetWeight(e.target.value)} />
          <label className="block">
            <span className="mb-0.5 block text-xs font-medium text-ink-secondary">{t('Quantity basis')}</span>
            <select value={weightBasis} onChange={(e) => setWeightBasis(e.target.value as WeightBasis)} className={selectClass}>
              <option value="clean">{t('Clean fibre')}</option>
              <option value="gross">{t('Gross bales')}</option>
            </select>
          </label>
          <Field label={t('Weight tolerance')} type="number" suffix="%" value={tolerance} onChange={(e) => setTolerance(e.target.value)} />
          <Field label={t('Blow-room lint loss')} type="number" suffix="%" value={lintLossPerc} onChange={(e) => setLintLossPerc(e.target.value)} />
          <Field label={t('Noil (blank = carded)')} type="number" suffix="%" value={comberNoilPerc} onChange={(e) => setComberNoilPerc(e.target.value)} />
          <label className="block">
            <span className="mb-0.5 block text-xs font-medium text-ink-secondary">{t('Test mode')}</span>
            <select value={testMode} onChange={(e) => setTestMode(e.target.value as TestMode)} className={selectClass}>
              <option value="HVI">HVI</option>
              <option value="ICC">ICC</option>
            </select>
          </label>
        </div>
      </Card>

      {/* ── 3. Targets and bale ranges ───────────────────────────────── */}
      <Card title={t('3. Quality targets')} tone="input" className="mb-3">
        <div className="mb-3 grid gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          <label className="block sm:col-span-2">
            <span className="mb-0.5 block text-xs font-medium text-ink-secondary">{t('Targets')}</span>
            <select value={targetSource} onChange={(e) => setTargetSource(e.target.value as 'system' | 'user')} className={selectClass}>
              <option value="user">{t('My own targets')}</option>
              <option value="system">{t('Standard for the count')}</option>
            </select>
          </label>
          {targetSource === 'system' && (
            <>
              <Field label={t('Count')} type="number" value={spunCount} onChange={(e) => setSpunCount(e.target.value)} />
              <label className="block">
                <span className="mb-0.5 block text-xs font-medium text-ink-secondary">{t('Uster level')}</span>
                <select value={usterLevel} onChange={(e) => setUsterLevel(e.target.value)} className={selectClass}>
                  {USTER_LEVELS.map((u) => (
                    <option key={u} value={u}>
                      {u}%
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>
        <div className="-mx-5 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-y border-hairline text-left text-xs text-ink-muted">
                <th className="px-5 py-2 font-medium">{t('Property')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Mixing average min')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Mixing average max')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Accept bales from')}</th>
                <th className="px-5 py-2 text-right font-medium">{t('Accept bales up to')}</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k} className="border-b border-hairline last:border-0">
                  <td className="px-5 py-1.5 text-ink-secondary">
                    {t(label(k))} <span className="text-xs text-ink-muted">{k === 'reflectance' || k === 'yellowness' ? '' : PROPERTY_UNITS[k]}</span>
                    <span className={`block text-[11px] ${LOWER_IS_BETTER.includes(k) ? 'text-amber-700' : 'text-emerald-700'}`}>
                      {LOWER_IS_BETTER.includes(k) ? `↓ ${t('lower is better: set a max')}` : `↑ ${t('higher is better: set a min')}`}
                    </span>
                  </td>
                  {(['min', 'max'] as const).map((side) => (
                    <td key={side} className="px-3 py-1.5" style={{ minWidth: 90 }}>
                      <input
                        type="number"
                        disabled={targetSource === 'system'}
                        className={`${cellClass} disabled:bg-paper disabled:text-ink-muted`}
                        placeholder={(side === 'max') === LOWER_IS_BETTER.includes(k) ? (side === 'max' ? 'max' : 'min') : ''}
                        value={targets[k]?.[side] ?? ''}
                        onChange={(e) => setRange('targets', k, side, e.target.value)}
                      />
                    </td>
                  ))}
                  {k === 'reflectance' || k === 'yellowness' ? (
                    <td colSpan={2} className="px-5 py-1.5 text-center text-xs text-ink-muted">
                      {t('Set in the colour band below')}
                    </td>
                  ) : (['min', 'max'] as const).map((side, i) => (
                    <td key={side} className={`${i ? 'px-5' : 'px-3'} py-1.5`} style={{ minWidth: 90 }}>
                      <input
                        type="number"
                        className={cellClass}
                        value={accept[k]?.[side] ?? ''}
                        onChange={(e) => setRange('accept', k, side, e.target.value)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-ink-muted">
          {t(
            'Mixing average: the limits the blended mixing must meet. Accept bales: optional ranges for single bales (your fibre ranges); bales outside them are left out of this mixing.'
          )}
          {data && ' ' + t('{n} of {total} bales are within the ranges.', { n: eligible.length, total: data.rows.length })}
        </p>
      </Card>

      {/* ── 4. Colour band ───────────────────────────────────────────── */}
      <Card title={t('4. Colour band (Rd and +b)')} tone="input" className="mb-3">
        <div className="-mx-5 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-y border-hairline text-left text-xs text-ink-muted">
                <th className="px-5 py-2 font-medium">{t('Property')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Stock median')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Stock range')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Target')}</th>
                <th className="px-3 py-2 text-right font-medium">± {t('Tolerance')}</th>
                <th className="px-5 py-2 text-right font-medium">{t('Bales in band')}</th>
              </tr>
            </thead>
            <tbody>
              {COLOUR.map((c) => {
                const vals = (data?.rows ?? []).map((r) => colourValue(r, c.key)).filter((v): v is number => v !== null)
                const med = median(vals)
                const inside = (data?.rows ?? []).filter((r) => inBand(colourValue(r, c.key), bands[c.key])).length
                return (
                  <tr key={c.key} className="border-b border-hairline last:border-0">
                    <td className="whitespace-nowrap px-5 py-1.5 text-ink-secondary">{t(c.label)}</td>
                    <td className="tabular px-3 py-1.5 text-right">{med === null ? '—' : num(med, 1)}</td>
                    <td className="tabular whitespace-nowrap px-3 py-1.5 text-right text-ink-muted">
                      {vals.length ? `${num(Math.min(...vals), 1)} – ${num(Math.max(...vals), 1)}` : t('not in the data')}
                    </td>
                    {(['centre', 'tol'] as const).map((f) => (
                      <td key={f} className="px-3 py-1.5" style={{ minWidth: 90 }}>
                        <input
                          type="number"
                          step="0.1"
                          placeholder={
                            f === 'tol'
                              ? c.hint
                              : colour[c.key].tol.trim() && bands[c.key].centre
                                ? `${t('auto')}: ${bands[c.key].centre}`
                                : t('auto')
                          }
                          className={cellClass}
                          value={colour[c.key][f]}
                          onChange={(e) => setColour((p) => ({ ...p, [c.key]: { ...p[c.key], [f]: e.target.value } }))}
                        />
                      </td>
                    ))}
                    <td className="tabular px-5 py-1.5 text-right">{data ? `${inside} / ${data.rows.length}` : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-ink-muted">
          {t('Only bales whose Rd and +b lie within target ± tolerance are picked, so the colour of the mixing stays even. You may enter only the tolerance and leave the target blank: the software then chooses the target itself, placing the band where most of your bales fall (shown as "auto"). Enter a target to fix the colour yourself. Leave the tolerance blank for no colour limit.')}
        </p>
      </Card>

      <div className="mb-6 flex justify-end">
        <Button onClick={run} disabled={solve.isPending || !data}>
          <Play className="h-4 w-4" /> {solve.isPending ? t('Optimising…') : t('Pick the bales')}
        </Button>
      </div>

      {result && <Results result={result} keys={keys} rows={data?.rows ?? []} colour={bands} onDownload={downloadPicked} />}
      {result && result.status === 'optimal' && fromStock && (
        <ConfirmLaydown baleNos={result.picked.map((p) => p.baleNo)} defaultTitle={`${spunCount}s ${t('laydown')}, ${new Date().toLocaleDateString()}`} />
      )}
      {stockConnected && (
        <div className="mt-4">
          <ConnectBaleStock />
        </div>
      )}
    </AppLayout>
  )
}

function Results({
  result,
  keys,
  rows,
  colour,
  onDownload,
}: {
  result: BaleMixResult
  keys: readonly PropertyKey[]
  rows: BaleRow[]
  colour: Record<ColourKey, Band>
  onDownload: () => void
}) {
  const t = useT()
  if (result.status !== 'optimal') {
    return (
      <Card title={result.status === 'error' ? t('The optimiser could not finish') : t('No mixing meets these requirements')}>
        <Alert tone="warn">{result.message}</Alert>
        {result.diagnostics.length > 0 && (
          <ul className="mt-4 space-y-2">
            {result.diagnostics.map((d, i) => (
              <li key={i} className="flex gap-2 text-sm text-ink-secondary">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <span>{d.message}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    )
  }

  const used = result.varieties.filter((v) => v.bales > 0)
  return (
    <div className="space-y-5">
      <Card
        title={t('The bales to pick')}
        action={
          <Button variant="secondary" onClick={onDownload}>
            <Download className="h-4 w-4" /> {t('Download bale list (Excel)')}
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          <Stat label={t('Total cost')} value={money(result.totalCost)} big />
          <Stat label={t('Per clean kg')} value={money(result.costPerUnitCleanWeight)} />
          <Stat label={t('Bales picked')} value={`${result.totalBales} / ${result.availableBales}`} />
          <Stat label={t('Gross weight')} value={`${num(result.totalWeight, 0)} kg`} />
          <Stat label={t('Clean weight')} value={`${num(result.totalCleanWeight, 0)} kg`} />
        </div>

        <div className="-mx-5 mt-5 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-y border-hairline text-left text-xs text-ink-muted">
                <th className="px-5 py-2 font-medium">{t('Variety')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Bales')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Share')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('Cost')}</th>
                <th className="px-5 py-2 font-medium">{t('Bale numbers')}</th>
              </tr>
            </thead>
            <tbody>
              {used.map((v) => (
                <tr key={v.variety} className="border-b border-hairline align-top last:border-0">
                  <td className="whitespace-nowrap px-5 py-2 font-medium text-ink">{v.variety}</td>
                  <td className="tabular whitespace-nowrap px-3 py-2 text-right">
                    {v.bales}
                    <span className="text-xs text-ink-muted"> / {v.available}</span>
                  </td>
                  <td className="tabular px-3 py-2 text-right">{num(v.sharePerc, 1)}%</td>
                  <td className="tabular px-3 py-2 text-right">{money(v.cost)}</td>
                  <td className="px-5 py-2 font-mono text-xs leading-relaxed text-ink-secondary">{v.baleNos.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {result.varieties.length > used.length && (
          <p className="mt-3 text-xs text-ink-muted">
            {t('Not used: {names}.', { names: result.varieties.filter((v) => v.bales === 0).map((v) => v.variety).join(', ') })}
          </p>
        )}
      </Card>

      <Card title={t('Required against actual')}>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-hairline text-left text-xs text-ink-muted">
              <th className="py-2 font-medium">{t('Property')}</th>
              <th className="py-2 text-right font-medium">{t('Required')}</th>
              <th className="py-2 text-right font-medium">{t('Actual')}</th>
              <th className="w-6" />
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => {
              const achieved = result.achieved[k]
              const tg = result.targets?.[k]
              if (achieved === null || achieved === undefined) return null
              if (k === 'reflectance' || k === 'yellowness') return <ColourRow key={k} k={k} value={achieved} band={colour[k]} target={tg} />
              const hasTarget = tg && (tg.min !== null || tg.max !== null)
              return (
                <tr key={k} className="border-b border-hairline last:border-0">
                  <td className="py-2 text-ink-secondary">
                    {t(label(k))} <span className="text-xs text-ink-muted">{PROPERTY_UNITS[k]}</span>
                  </td>
                  <td className="tabular py-2 text-right text-ink-muted">
                    {!hasTarget
                      ? '—'
                      : tg!.min !== null && tg!.max !== null
                        ? `${num(tg!.min, 1)}–${num(tg!.max, 1)}`
                        : tg!.min !== null
                          ? `≥ ${num(tg!.min, 1)}`
                          : `≤ ${num(tg!.max, 1)}`}
                  </td>
                  <td className="tabular py-2 text-right font-medium text-ink">{num(achieved, 2)}</td>
                  <td className="py-2 text-right">{hasTarget && <Check className="ml-auto h-3.5 w-3.5 text-emerald-600" />}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {result.sci !== null && (
          <p className="mt-3 text-sm text-ink-secondary">
            {t('Spinning Consistency Index')}: <strong className="text-brand-700">{num(result.sci, 0)}</strong>
          </p>
        )}
        {result.ignoredProperties.length > 0 && (
          <p className="mt-3 text-xs text-ink-muted">
            {t('Not constrained, because at least one bale had no value: {properties}.', {
              properties: result.ignoredProperties.map((k) => t(label(k))).join(', '),
            })}
          </p>
        )}
      </Card>

      <Spread result={result} keys={keys} rows={rows} colour={colour} />
    </div>
  )
}

/**
 * How the picked bales are spread, property by property: the mixing average,
 * the median bale, lowest to highest, and a small histogram so the mixing
 * master can see the shape of the distribution (and, for Rd and +b, where the
 * bales sit inside the colour band).
 */
function Spread({
  result,
  keys,
  rows,
  colour,
}: {
  result: BaleMixResult
  keys: readonly PropertyKey[]
  rows: BaleRow[]
  colour: Record<ColourKey, Band>
}) {
  const t = useT()
  const byNo = new Map(rows.map((r) => [r.baleNo, r]))
  const picked = result.picked.map((p) => ({ p, r: byNo.get(p.baleNo) })).filter((x) => x.r) as { p: (typeof result.picked)[number]; r: BaleRow }[]
  if (!picked.length) return null

  type Line = { key: string; label: string; unit: string; values: number[]; weights: number[]; band?: Band; avg?: number | null }
  const lines: Line[] = []
  const order: PropertyKey[] = [...keys.filter((k) => k !== 'reflectance' && k !== 'yellowness'), 'reflectance', 'yellowness']
  for (const k of order) {
    const vals: number[] = []
    const w: number[] = []
    for (const { p, r } of picked) {
      const v = k === 'yellowness' ? r.yellowness : r.properties[k]
      if (v !== null && v !== undefined) {
        vals.push(v)
        w.push(p.cleanWeight)
      }
    }
    if (!vals.length) continue
    const isColour = k === 'reflectance' || k === 'yellowness'
    lines.push({
      key: k,
      label: k === 'yellowness' ? 'Yellowness (+b)' : k === 'reflectance' ? 'Reflectance (Rd)' : label(k),
      unit: k === 'yellowness' || k === 'reflectance' ? '' : PROPERTY_UNITS[k],
      values: vals,
      weights: w,
      band: isColour ? colour[k as ColourKey] : undefined,
      avg: k === 'yellowness' ? null : (result.achieved[k as PropertyKey] ?? null),
    })
  }

  return (
    <Card title={t('Spread of the picked bales')}>
      <div className="-mx-5 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-y border-hairline text-left text-xs text-ink-muted">
              <th className="px-5 py-2 font-medium">{t('Property')}</th>
              <th className="px-3 py-2 text-right font-medium">{t('Mixing average')}</th>
              <th className="px-3 py-2 text-right font-medium">{t('Median')}</th>
              <th className="px-3 py-2 text-right font-medium">{t('Lowest – highest')}</th>
              <th className="px-5 py-2 font-medium">{t('Distribution')}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => {
              const wsum = l.weights.reduce((a, b) => a + b, 0)
              const avg = l.avg ?? (wsum ? l.values.reduce((a, v, i) => a + v * l.weights[i], 0) / wsum : null)
              const isColour = !!l.band
              return (
                <tr key={l.key} className={`border-b border-hairline last:border-0 ${isColour ? 'bg-brand-50/40' : ''}`}>
                  <td className="whitespace-nowrap px-5 py-2 text-ink-secondary">
                    {t(l.label)} <span className="text-xs text-ink-muted">{l.unit}</span>
                  </td>
                  <td className="tabular px-3 py-2 text-right">{avg === null ? '—' : num(avg, 2)}</td>
                  <td className="tabular px-3 py-2 text-right font-medium text-ink">{num(median(l.values), 2)}</td>
                  <td className="tabular whitespace-nowrap px-3 py-2 text-right">
                    {num(Math.min(...l.values), 2)} – {num(Math.max(...l.values), 2)}
                  </td>
                  <td className="px-5 py-1.5">
                    <Histogram values={l.values} band={l.band} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-ink-muted">
        {t('Mixing average is weighted by clean weight. Median and range are over the picked bales. The bars show how many picked bales fall at each value; the shaded band is the Rd or +b tolerance.')}
      </p>
    </Card>
  )
}

function Histogram({ values, band }: { values: number[]; band?: Band }) {
  const W = 180
  const H = 32
  const bins = 12
  const c = band ? numOrNull(band.centre) : null
  const tol = band ? numOrNull(band.tol) : null
  let lo = Math.min(...values)
  let hi = Math.max(...values)
  if (c !== null && tol !== null) {
    lo = Math.min(lo, c - tol)
    hi = Math.max(hi, c + tol)
  }
  if (hi - lo < 1e-9) {
    lo -= 0.5
    hi += 0.5
  }
  const counts = Array.from({ length: bins }, () => 0)
  for (const v of values) counts[Math.min(bins - 1, Math.floor(((v - lo) / (hi - lo)) * bins))]++
  const max = Math.max(...counts)
  const x = (v: number) => ((v - lo) / (hi - lo)) * W
  const bw = W / bins
  return (
    <svg width={W} height={H + 10} role="img" aria-label="distribution" className="block">
      {c !== null && tol !== null && (
        <rect x={x(c - tol)} y={0} width={Math.max(1, x(c + tol) - x(c - tol))} height={H} fill="#14b8a6" opacity={0.15} />
      )}
      {counts.map((n, i) =>
        n ? <rect key={i} x={i * bw + 1} y={H - (n / max) * H} width={bw - 2} height={(n / max) * H} rx={1} fill="#0f766e" /> : null
      )}
      <line x1={0} y1={H} x2={W} y2={H} stroke="#cbd5e1" />
      <text x={0} y={H + 9} fontSize={8} fill="#64748b">{num(lo, 1)}</text>
      <text x={W} y={H + 9} fontSize={8} fill="#64748b" textAnchor="end">{num(hi, 1)}</text>
    </svg>
  )
}

function ColourRow({ k, value, band, target }: { k: ColourKey; value: number; band: Band; target?: { min: number | null; max: number | null } }) {
  const t = useT()
  const c = numOrNull(band.centre)
  const tol = numOrNull(band.tol)
  const hasBand = c !== null && tol !== null
  const parts: string[] = []
  if (hasBand) parts.push(`${num(c, 1)} ± ${num(tol, 1)}`)
  if (target?.min !== null && target?.min !== undefined) parts.push(`≥ ${num(target.min, 1)}`)
  if (target?.max !== null && target?.max !== undefined) parts.push(`≤ ${num(target.max, 1)}`)
  return (
    <tr className="border-b border-hairline last:border-0">
      <td className="py-2 text-ink-secondary">{t(k === 'reflectance' ? 'Reflectance (Rd)' : 'Yellowness (+b)')}</td>
      <td className="tabular py-2 text-right text-ink-muted">{parts.length ? parts.join(', ') : '—'}</td>
      <td className="tabular py-2 text-right font-medium text-ink">{num(value, 2)}</td>
      <td className="py-2 text-right">{parts.length > 0 && <Check className="ml-auto h-3.5 w-3.5 text-emerald-600" />}</td>
    </tr>
  )
}

function Stat({ label, value, big }: { label: string; value: string; big?: boolean }) {
  return (
    <div>
      <p className="text-xs text-ink-muted">{label}</p>
      <p className={`tabular font-semibold text-ink ${big ? 'text-xl' : 'text-base'}`}>{value}</p>
    </div>
  )
}
