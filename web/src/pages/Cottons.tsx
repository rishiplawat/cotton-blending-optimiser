import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, FileDown, Package, Pencil, Plus, RotateCcw, ShoppingCart, Upload, X } from 'lucide-react'
import { Link } from 'react-router'
import AppLayout from '@/components/AppLayout'
import { Alert, Button, Card, EmptyState, Field, money, num } from '@/components/ui'
import {
  PROPERTY_DECIMALS,
  PROPERTY_LABELS,
  PROPERTY_STEP,
  PROPERTY_UNITS,
  createCotton,
  listCottons,
  propertyKeysFor,
  retireCotton,
  updateCotton,
} from '@/services/cotton'
import { ApiError } from '@/services/api'
import { cottonBook, parseCottons, type LotInput } from '@/services/spinning/cottonBook'
import { xlsxToTsv } from '@/services/xlsxRead'
import { CANDY_KG, derivedCost, type CostBasis } from '@/services/units'
import { useAuth } from '@/store/useAuth'
import { useT } from '@/i18n'
import type { CottonLot, PropertyKey, TestMode, LotKind } from '@/types'

const ALL_PROPERTIES: PropertyKey[] = [
  'twoPointFivePercSpanLength',
  'fiftyPercSpanLength',
  'upperHalfMeanLength',
  'meanLength',
  'micronaire',
  'strength',
  'reflectance',
  'maturityPerc',
  'shortFibrePerc',
]

const emptyLot = {
  name: '',
  reference: '',
  costBasis: 'candy' as CostBasis,
  costPerCandy: '',
  costPerBale: '',
  weightPerBale: '170',
  trashPerc: '3',
  kind: 'cotton' as LotKind,
  availableBales: '',
  properties: Object.fromEntries(ALL_PROPERTIES.map((k) => [k, ''])) as Record<string, string>,
}

export default function Cottons() {
  const t = useT()
  const qc = useQueryClient()
  const user = useAuth((s) => s.user)
  const [showRetired, setShowRetired] = useState(false)
  const [editing, setEditing] = useState<CottonLot | 'new' | null>(null)

  const { data: cottons = [], isLoading } = useQuery({
    queryKey: ['cottons', showRetired],
    queryFn: () => listCottons(showRetired),
  })

  const retire = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => retireCotton(id, on),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['cottons'] }),
  })

  // The cotton lots workbook: download it, fill it from the mill's records, load it back.
  const fileRef = useRef<HTMLInputElement>(null)
  const [loaded, setLoaded] = useState<{ lots: LotInput[]; problems: string[] } | null>(null)
  const [note, setNote] = useState<{ tone: 'info' | 'error' | 'success'; text: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    setNote(null)
    try {
      const tsv = /\.xlsx$/i.test(f.name) ? await xlsxToTsv(f, 'Cottons') : (await f.text()).split(/\r?\n/).map((l) => (l.includes('\t') ? l : l.split(',').join('\t'))).join('\n')
      const r = parseCottons(tsv)
      if (r.error) { setNote({ tone: 'error', text: t(r.error) }); return }
      if (!r.lots.length) { setNote({ tone: 'error', text: t('No lots found in that file.') }); return }
      setLoaded(r)
    } catch {
      setNote({ tone: 'error', text: t('Could not read that file. Save it as .xlsx (or CSV) and load it again.') })
    }
  }
  const saveLoaded = async () => {
    if (!loaded) return
    setSaving(true)
    const all = await listCottons(true)
    let added = 0, updated = 0
    const failed: string[] = []
    for (const l of loaded.lots) {
      const same = all.find((c) => c.name.trim().toLowerCase() === l.name.toLowerCase())
      try {
        if (same) { await updateCotton(same._id, l as never); if (!same.isActive) await retireCotton(same._id, false); updated++ }
        else { await createCotton(l as never); added++ }
      } catch (err) {
        failed.push(`${l.name}: ${err instanceof ApiError ? err.message : t('not saved')}`)
      }
    }
    await qc.invalidateQueries({ queryKey: ['cottons'] })
    setSaving(false)
    setLoaded(null)
    setNote({ tone: failed.length ? 'error' : 'success', text: `${t('{a} lots added, {u} updated.', { a: added, u: updated })}${failed.length ? ' ' + failed.join(' ') : ''}` })
  }

  return (
    <AppLayout
      title={t('Cottons')}
      subtitle={t('Your available lots — price, bale weight, trash and fibre test results.')}
    >
      <div className="mb-4 flex flex-wrap justify-end gap-2">
        <Link to="/cottons/buy" className="inline-flex items-center gap-2 rounded-lg border-2 border-brand-400 bg-white px-3 py-1.5 text-sm font-semibold text-brand-800 transition hover:bg-brand-50">
          <ShoppingCart className="h-4 w-4" />
          {t('Buying advisor')}
        </Link>
        <Button variant="secondary" onClick={() => void cottonBook(cottons.length ? cottons : 'blank', cottons.length ? 'cotton-lots.xlsx' : 'cotton-lots-template.xlsx')}>
          <FileDown className="h-4 w-4" />
          {cottons.length ? t('Lots to Excel') : t('Excel template')}
        </Button>
        <Button variant="secondary" onClick={() => fileRef.current?.click()} disabled={user?.isDemo}>
          <Upload className="h-4 w-4" />
          {t('Load from Excel')}
        </Button>
        <input ref={fileRef} type="file" accept=".xlsx,.csv,.txt" className="hidden" onChange={onFile} />
        <Button onClick={() => setEditing('new')} disabled={user?.isDemo}>
          <Plus className="h-4 w-4" />
          {t('Add cotton')}
        </Button>
      </div>

      {note && (
        <div className="mb-4">
          <Alert tone={note.tone === 'error' ? 'error' : note.tone === 'success' ? 'success' : 'info'}>{note.text}</Alert>
        </div>
      )}

      {loaded && (
        <div className="mb-4">
          <Card title={t('From your file: {n} lots', { n: loaded.lots.length })} hint={t('A lot with the same name as one in Cottons is updated; a new name adds a lot.')} tone="input">
            {loaded.problems.length > 0 && (
              <div className="mb-3">
                <Alert tone="warn">{loaded.problems.join(' ')}</Alert>
              </div>
            )}
            <div className="-mx-5 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-hairline text-left text-xs text-ink-muted">
                    <th className="px-5 py-2 font-medium">{t('Cotton')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Cost/candy')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Bale wt')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Bales')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Mic')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Str')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('Length')}</th>
                    <th className="px-5 py-2 text-left font-medium">{t('In Cottons')}</th>
                  </tr>
                </thead>
                <tbody className="tabular">
                  {loaded.lots.map((l) => (
                    <tr key={l.name} className="border-b border-hairline last:border-0">
                      <td className="px-5 py-2"><span className="font-medium text-ink">{l.name}</span> <span className="text-xs text-ink-muted">{l.reference}</span></td>
                      <td className="px-3 py-2 text-right">{l.costPerCandy ? money(l.costPerCandy) : '—'}</td>
                      <td className="px-3 py-2 text-right">{num(l.weightPerBale, 0)}</td>
                      <td className="px-3 py-2 text-right">{l.availableBales ?? '—'}</td>
                      <td className="px-3 py-2 text-right">{l.properties.micronaire ?? '—'}</td>
                      <td className="px-3 py-2 text-right">{l.properties.strength ?? '—'}</td>
                      <td className="px-3 py-2 text-right">{l.properties.upperHalfMeanLength ?? l.properties.twoPointFivePercSpanLength ?? '—'}</td>
                      <td className="px-5 py-2 text-xs text-ink-secondary">{cottons.some((c) => c.name.trim().toLowerCase() === l.name.toLowerCase()) ? t('updated') : t('new')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button onClick={() => void saveLoaded()} disabled={saving}>{saving ? t('Saving…') : t('Save {n} lots', { n: loaded.lots.length })}</Button>
              <Button variant="secondary" onClick={() => setLoaded(null)} disabled={saving}>{t('Cancel')}</Button>
            </div>
          </Card>
        </div>
      )}

      {user?.isDemo && (
        <div className="mb-4">
          <Alert tone="warn">
            {t('The example mill cannot save cottons. You can still enter them directly in a mix.')}
          </Alert>
        </div>
      )}

      <Card tour="spin-cottons">
        {isLoading ? (
          <p className="py-8 text-center text-sm text-ink-muted">{t('Loading…')}</p>
        ) : cottons.length === 0 ? (
          <EmptyState
            icon={<Package className="h-5 w-5" />}
            title={t('No cottons yet')}
            body={t('Add the lots you can buy, with their price and test results, and they will be available to every mix.')}
            action={
              !user?.isDemo && (
                <Button onClick={() => setEditing('new')}>
                  <Plus className="h-4 w-4" />
                  {t('Add your first cotton')}
                </Button>
              )
            }
          />
        ) : (
          <div className="-mx-5 -my-5 overflow-x-auto">
            <table className="marked-rows w-full text-sm">
              <thead>
                <tr className="border-b border-hairline text-left text-xs text-ink-muted">
                  <th className="px-5 py-2.5 font-medium">{t('Cotton')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Cost/candy')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Cost/bale')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Bale wt')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Waste')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Mic')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Str')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Length')}</th>
                  <th className="px-5 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {cottons.map((c) => {
                  const waste = c.trashPerc
                  const length = c.properties.upperHalfMeanLength ?? c.properties.twoPointFivePercSpanLength
                  return (
                    <tr
                      key={c._id}
                      className={`border-b border-hairline last:border-0 ${c.isActive ? '' : 'opacity-50'}`}
                    >
                      <td className="px-5 py-2.5">
                        <p className="font-medium text-ink">{c.name}</p>
                        {c.reference && <p className="text-xs text-ink-muted">{c.reference}</p>}
                        {c.kind && c.kind !== 'cotton' && <p className="text-xs font-semibold text-brand-700">{t({ 'comber-noil': 'Comber noil', 'flat-strip': 'Flat strips', 'other-waste': 'Spinning waste' }[c.kind])}</p>}
                        {!c.isActive && <p className="text-xs text-amber-700">{t('Retired')}</p>}
                      </td>
                      <td className="tabular px-3 py-2.5 text-right">
                        {money(c.costPerCandy)}
                      </td>
                      <td className="tabular px-3 py-2.5 text-right text-ink-secondary">
                        {money(c.costPerBale)}
                      </td>
                      <td className="tabular px-3 py-2.5 text-right">{num(c.weightPerBale, 0)} kg</td>
                      <td className="tabular px-3 py-2.5 text-right">{num(waste, 1)}%</td>
                      <td className="tabular px-3 py-2.5 text-right">{num(c.properties.micronaire, 1)}</td>
                      <td className="tabular px-3 py-2.5 text-right">{num(c.properties.strength, 1)}</td>
                      <td className="tabular px-3 py-2.5 text-right">{num(length, 1)}</td>
                      <td className="px-5 py-2.5 text-right">
                        <div className="flex justify-end gap-1">
                          <button
                            onClick={() => setEditing(c)}
                            disabled={user?.isDemo}
                            aria-label={t('Edit {name}', { name: c.name })}
                            className="rounded p-1.5 text-ink-muted hover:bg-paper hover:text-ink disabled:opacity-40"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => retire.mutate({ id: c._id, on: c.isActive })}
                            disabled={user?.isDemo}
                            aria-label={c.isActive ? t('Retire {name}', { name: c.name }) : t('Restore {name}', { name: c.name })}
                            title={
                              c.isActive
                                ? t('Retire — hidden from new mixes, kept in history')
                                : t('Restore')
                            }
                            className="rounded p-1.5 text-ink-muted hover:bg-paper hover:text-ink disabled:opacity-40"
                          >
                            {c.isActive ? (
                              <Archive className="h-3.5 w-3.5" />
                            ) : (
                              <RotateCcw className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <label className="mt-3 flex items-center gap-2 text-xs text-ink-secondary">
        <input
          type="checkbox"
          checked={showRetired}
          onChange={(e) => setShowRetired(e.target.checked)}
          className="accent-brand-500"
        />
        {t('Show retired cottons')}
      </label>
      <p className="mt-1 text-xs text-ink-muted">
        {t('Cottons are retired, never deleted — a mix in your history must always be able to name what went into it.')}
      </p>

      {editing && (
        <CottonDialog
          lot={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ['cottons'] })
            setEditing(null)
          }}
        />
      )}
    </AppLayout>
  )
}

function CottonDialog({
  lot,
  onClose,
  onSaved,
}: {
  lot: CottonLot | null
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const [form, setForm] = useState(() =>
    lot
      ? {
          name: lot.name,
          reference: lot.reference ?? '',
          costBasis: lot.costBasis ?? 'candy',
          costPerCandy: lot.costPerCandy ? String(Math.round(lot.costPerCandy)) : '',
          costPerBale: String(Math.round(lot.costPerBale)),
          weightPerBale: String(lot.weightPerBale),
          trashPerc: String(lot.trashPerc),
          kind: lot.kind ?? 'cotton',
          availableBales: lot.availableBales === null ? '' : String(lot.availableBales),
          properties: Object.fromEntries(
            ALL_PROPERTIES.map((k) => [k, lot.properties[k] === null ? '' : String(lot.properties[k])])
          ) as Record<string, string>,
        }
      : { ...emptyLot, properties: { ...emptyLot.properties } }
  )
  const [error, setError] = useState('')
  // Default to the pair this lot already carries values for, so editing an
  // existing cotton opens showing the numbers that are actually filled in.
  const [reportMode, setReportMode] = useState<TestMode>(() =>
    lot && lot.properties.twoPointFivePercSpanLength !== null && lot.properties.upperHalfMeanLength === null
      ? 'ICC'
      : 'HVI'
  )

  // Shown in the read-only companion field. Rounded to whole rupees: the
  // fractional part of a conversion is noise against a lot worth lakhs, and
  // showing it invites someone to reconcile it against their own arithmetic.
  const derived = derivedCost(
    form.costBasis,
    form.costBasis === 'candy' ? form.costPerCandy : form.costPerBale,
    form.weightPerBale
  )
  const derivedLabel = derived === null ? '' : String(Math.round(derived))

  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        ...form,
        // Only the basis and the figure that was typed. The server derives the
        // other from the bale weight, so sending both would let a stale value
        // become the cost the optimiser uses.
        costBasis: form.costBasis,
        costPerCandy: form.costBasis === 'candy' ? Number(form.costPerCandy) : undefined,
        costPerBale: form.costBasis === 'bale' ? Number(form.costPerBale) : undefined,
        weightPerBale: Number(form.weightPerBale),
        trashPerc: Number(form.trashPerc) || 0,
        availableBales: form.availableBales === '' ? null : Number(form.availableBales),
        properties: form.properties,
      }
      return lot ? updateCotton(lot._id, payload as never) : createCotton(payload as never)
    },
    onSuccess: onSaved,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : t('Could not save that cotton.')),
  })

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }))
  const setProp = (k: string, v: string) =>
    setForm((f) => ({ ...f, properties: { ...f.properties, [k]: v } }))

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-black/40 p-4">
      <div className="mx-auto my-8 w-full max-w-2xl rounded-xl bg-white shadow-xl">
        <header className="flex items-center justify-between border-b border-hairline px-5 py-3">
          <h2 className="text-sm font-semibold text-ink">{lot ? t('Edit {name}', { name: lot.name }) : t('Add cotton')}</h2>
          <button onClick={onClose} aria-label={t('Close')} className="rounded p-1 text-ink-muted hover:bg-paper">
            <X className="h-4 w-4" />
          </button>
        </header>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            setError('')
            save.mutate()
          }}
          className="space-y-5 p-5"
        >
          {error && <Alert tone="error">{error}</Alert>}

          <div className="grid gap-3 sm:grid-cols-3">
            <Field
              label={t('Cotton name')}
              required
              autoFocus
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder="Shankar-6"
            />
            <Field
              label={t('Reference')}
              value={form.reference}
              onChange={(e) => set('reference', e.target.value)}
              placeholder={t('Station / lot no.')}
              hint={t('Optional')}
            />
            <label className="block">
              <span className="mb-0.5 block text-xs font-medium text-ink-secondary">{t('What it is')}</span>
              <select value={form.kind} onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as LotKind }))} className="w-full rounded-lg border border-hairline bg-white px-2 py-1.5 text-sm outline-none focus:border-brand-500">
                <option value="cotton">{t('Cotton')}</option>
                <option value="comber-noil">{t('Comber noil (for open-end)')}</option>
                <option value="flat-strip">{t('Flat strips (for open-end)')}</option>
                <option value="other-waste">{t('Other spinning waste (for open-end)')}</option>
              </select>
            </label>
          </div>

          {/* Cotton is quoted per candy by traders and per bale by some
              ginners. Whichever the mill holds is the one it should type; the
              other is shown alongside so the conversion is visible rather than
              something to trust. */}
          <fieldset className="rounded-lg border border-hairline px-3 py-2.5">
            <legend className="px-1 text-xs font-medium text-ink-secondary">
              {t('How is this cotton priced?')}
            </legend>
            <div className="flex flex-wrap gap-4">
              {(['candy', 'bale'] as CostBasis[]).map((basis) => (
                <label key={basis} className="flex items-center gap-2 text-sm text-ink">
                  <input
                    type="radio"
                    name="costBasis"
                    checked={form.costBasis === basis}
                    onChange={() => set('costBasis', basis)}
                  />
                  {basis === 'candy' ? t('Per candy ({kg} kg)', { kg: CANDY_KG }) : t('Per bale')}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-4">
            {form.costBasis === 'candy' ? (
              <>
                <Field
                  label={t('Cost per candy')}
                  required
                  type="number"
                  step={500}
                  min="0"
                  suffix="₹"
                  value={form.costPerCandy}
                  onChange={(e) => set('costPerCandy', e.target.value)}
                />
                <Field
                  label={t('Cost per bale')}
                  type="number"
                  suffix="₹"
                  readOnly
                  hint={t('Worked out from the candy rate')}
                  className="bg-paper text-ink-secondary"
                  value={derivedLabel}
                  onChange={() => {}}
                />
              </>
            ) : (
              <>
                <Field
                  label={t('Cost per bale')}
                  required
                  type="number"
                  step={500}
                  min="0"
                  suffix="₹"
                  value={form.costPerBale}
                  onChange={(e) => set('costPerBale', e.target.value)}
                />
                <Field
                  label={t('Cost per candy')}
                  type="number"
                  suffix="₹"
                  readOnly
                  hint={t('Worked out from the bale cost')}
                  className="bg-paper text-ink-secondary"
                  value={derivedLabel}
                  onChange={() => {}}
                />
              </>
            )}
            <Field
              label={t('Bale weight')}
              required
              type="number"
              step={1}
              min="0"
              suffix="kg"
              value={form.weightPerBale}
              onChange={(e) => set('weightPerBale', e.target.value)}
            />
            <Field
              label={t('Available')}
              type="number"
              min="0"
              suffix={t('bales')}
              value={form.availableBales}
              onChange={(e) => set('availableBales', e.target.value)}
              hint={t('Blank = unlimited')}
            />
          </div>

          <div>
            <p className="mb-2 text-xs font-semibold text-ink">{t('Losses')}</p>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field
                label={t('Trash')}
                type="number"
                step={0.1}
                min="0"
                max="100"
                suffix="%"
                value={form.trashPerc}
                onChange={(e) => set('trashPerc', e.target.value)}
              />

            </div>
            <p className="mt-1.5 text-xs text-ink-muted">
              {t('Trash is a property of the bale, so it belongs to the cotton and decides how much spinnable fibre it actually yields. Blow-room lint loss and comber noil are not here: both machines work on the blended laydown, so each is one rate for the whole mix and both are asked for on the mixing screen.')}
            </p>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-semibold text-ink">{t('Fibre properties')}</p>
              {/* ICC and HVI report different length measures, so only one pair
                  is ever relevant to a given test report. Both are stored, so a
                  lot tested each way over time keeps both sets — the toggle
                  decides what is shown, not what is kept. */}
              <div className="flex gap-1">
                {(['HVI', 'ICC'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setReportMode(m)}
                    className={`rounded border px-2 py-0.5 text-xs font-medium transition ${
                      reportMode === m
                        ? 'border-brand-500 bg-brand-50 text-brand-800'
                        : 'border-hairline text-ink-secondary hover:bg-paper'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              {propertyKeysFor(reportMode).map((k) => (
                <Field
                  key={k}
                  label={t(PROPERTY_LABELS[k])}
                  type="number"
                  step={PROPERTY_STEP}
                  decimals={PROPERTY_DECIMALS}
                  suffix={PROPERTY_UNITS[k]}
                  value={form.properties[k]}
                  onChange={(e) => setProp(k, e.target.value)}
                  onBlur={(e) =>
                    setProp(k, e.target.value === '' ? '' : Number(e.target.value).toFixed(PROPERTY_DECIMALS))
                  }
                />
              ))}
            </div>
            <p className="mt-1.5 text-xs text-ink-muted">
              {reportMode === 'ICC'
                ? t('ICC report: 2.5% and 50% span length.')
                : t('HVI report: upper half mean length and mean length.')}{' '}
              {t('Switch above if your report uses the other. A property left blank on any cotton is simply not constrained when mixing.')}
            </p>
          </div>

          <div className="flex justify-end gap-2 border-t border-hairline pt-4">
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('Cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? t('Saving…') : lot ? t('Save changes') : t('Add cotton')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}
