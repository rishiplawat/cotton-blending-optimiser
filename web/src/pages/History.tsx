import { useQuery } from '@tanstack/react-query'
import { moneySymbol } from '@/store/useCurrency'
import { Link, useParams } from 'react-router'
import { ArrowLeft, History as HistoryIcon } from 'lucide-react'
import AppLayout from '@/components/AppLayout'
import { Alert, Card, EmptyState, money, num } from '@/components/ui'
import { PROPERTY_LABELS, PROPERTY_UNITS, getMix, listMixes } from '@/services/cotton'
import { useLocaleTag, useT } from '@/i18n'

export default function History() {
  const t = useT()
  const locale = useLocaleTag()
  const { data, isLoading } = useQuery({ queryKey: ['mixes'], queryFn: () => listMixes(100) })

  return (
    <AppLayout
      title={t('Mix history')}
      subtitle={t('Every mix you have saved, with the prices and properties exactly as they stood when it ran.')}
    >
      <Card>
        {isLoading ? (
          <p className="py-8 text-center text-sm text-ink-muted">{t('Loading…')}</p>
        ) : !data?.mixes.length ? (
          <EmptyState
            icon={<HistoryIcon className="h-5 w-5" />}
            title={t('Nothing saved yet')}
            body={t('Run a mix and save it, and it will stay here permanently.')}
          />
        ) : (
          <div className="-mx-5 -my-5 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-hairline text-left text-xs text-ink-muted">
                  <th className="px-5 py-2.5 font-medium">{t('Mix')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Bales')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Cost')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">{t('Per clean kg')}</th>
                  <th className="px-3 py-2.5 text-right font-medium">SCI</th>
                  <th className="px-5 py-2.5 font-medium">{t('Run by')}</th>
                </tr>
              </thead>
              <tbody>
                {data.mixes.map((m) => (
                  <tr key={m.id} className="border-b border-hairline last:border-0 hover:bg-paper">
                    <td className="px-5 py-2.5">
                      <Link to={`/history/${m.id}`} className="font-medium text-ink hover:text-brand-700">
                        {m.title || `${m.testMode} · ${num(m.targetWeight, 0)} kg`}
                      </Link>
                      <p className="text-xs text-ink-muted">
                        {m.cottonNames.join(' + ') || '—'}
                        {m.superseded && ` · ${t('superseded')}`}
                      </p>
                    </td>
                    <td className="tabular px-3 py-2.5 text-right">{m.totalBales}</td>
                    <td className="tabular px-3 py-2.5 text-right">{money(m.totalCost)}</td>
                    <td className="tabular px-3 py-2.5 text-right">
                      {money(m.costPerUnitCleanWeight)}
                    </td>
                    <td className="tabular px-3 py-2.5 text-right">{num(m.sci, 0)}</td>
                    <td className="px-5 py-2.5">
                      <p className="text-ink">{m.createdBy || '—'}</p>
                      <p className="text-xs text-ink-muted">
                        {new Date(m.createdAt).toLocaleDateString(locale)}
                      </p>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <p className="mt-3 text-xs text-ink-muted">
        {t('History cannot be deleted, by anyone — including your own administrator. A mix that no longer applies can be marked superseded, but the record stays.')}
      </p>
    </AppLayout>
  )
}

export function MixDetail() {
  const t = useT()
  const locale = useLocaleTag()
  const { id } = useParams<{ id: string }>()
  const { data: mix, isLoading } = useQuery({
    queryKey: ['mix', id],
    queryFn: () => getMix(id!),
    enabled: Boolean(id),
  })

  if (isLoading) {
    return (
      <AppLayout>
        <p className="py-12 text-center text-sm text-ink-muted">{t('Loading…')}</p>
      </AppLayout>
    )
  }
  if (!mix) {
    return (
      <AppLayout>
        <Alert tone="error">{t('That mix is not in your history.')}</Alert>
      </AppLayout>
    )
  }

  const used = mix.cottons.filter((c: { bales: number }) => c.bales > 0)
  const keys =
    mix.testMode === 'ICC'
      ? ['twoPointFivePercSpanLength', 'fiftyPercSpanLength']
      : ['upperHalfMeanLength', 'meanLength']
  const allKeys = [...keys, 'micronaire', 'strength', 'reflectance', 'maturityPerc', 'shortFibrePerc']

  return (
    <AppLayout
      title={mix.title || `${mix.testMode} · ${num(mix.targetWeight, 0)} kg`}
      subtitle={t('Run by {name} on {date}', {
        name: mix.createdByName || t('unknown'),
        date: new Date(mix.createdAt).toLocaleString(locale),
      })}
    >
      <Link to="/history" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-secondary hover:text-ink">
        <ArrowLeft className="h-4 w-4" />
        {t('History')}
      </Link>

      {mix.supersededAt && (
        <div className="mb-4">
          <Alert tone="warn" title={t('Superseded')}>
            {mix.supersededReason || t('This mix has been marked superseded.')}
          </Alert>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title={t('Result')}>
          <div className="grid grid-cols-2 gap-4">
            <Stat label={t('Total cost')} value={money(mix.totalCost)} />
            <Stat label={t('Per clean kg')} value={money(mix.costPerUnitCleanWeight)} />
            <Stat label={t('Bales')} value={String(mix.totalBales)} />
            <Stat label={t('Clean weight')} value={`${num(mix.totalCleanWeight, 0)} kg`} />
            <Stat label={t('Wastage')} value={`${num(mix.wastagePerc, 2)}%`} />
            <Stat label="SCI" value={num(mix.sci, 0)} />
          </div>

          <table className="mt-5 w-full text-sm">
            <thead>
              <tr className="border-y border-hairline text-left text-xs text-ink-muted">
                <th className="py-2 font-medium">{t('Cotton')}</th>
                <th className="py-2 text-right font-medium">{t('Bales')}</th>
                <th className="py-2 text-right font-medium">{moneySymbol()}/{t('bale then')}</th>
                <th className="py-2 text-right font-medium">{t('Cost')}</th>
              </tr>
            </thead>
            <tbody>
              {used.map((c: { name: string; bales: number; costPerBale: number; cost: number }) => (
                <tr key={c.name} className="border-b border-hairline last:border-0">
                  <td className="py-2 font-medium text-ink">{c.name}</td>
                  <td className="tabular py-2 text-right">{c.bales}</td>
                  <td className="tabular py-2 text-right">{money(c.costPerBale)}</td>
                  <td className="tabular py-2 text-right">{money(c.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-ink-muted">
            {t("Prices shown are those in force when this mix was run, not today's.")}
          </p>
        </Card>

        <Card title={t('Properties achieved')}>
          <ul className="space-y-1.5">
            {allKeys.map((k) => {
              const v = mix.achieved?.[k]
              if (v === null || v === undefined) return null
              return (
                <li key={k} className="flex justify-between text-sm">
                  <span className="text-ink-secondary">{t(PROPERTY_LABELS[k])}</span>
                  <span className="tabular font-medium text-ink">
                    {num(v, 2)} {PROPERTY_UNITS[k]}
                  </span>
                </li>
              )
            })}
          </ul>
          {mix.notes && (
            <p className="mt-4 border-t border-hairline pt-3 text-sm text-ink-secondary">{mix.notes}</p>
          )}
        </Card>
      </div>
    </AppLayout>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-ink-muted">{label}</p>
      <p className="tabular text-base font-semibold text-ink">{value}</p>
    </div>
  )
}
