import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, CheckCircle2, Copy, Database, KeyRound, Plug, RefreshCw, Send, Trash2, Undo2 } from 'lucide-react'
import { Alert, Button, Card, Field } from '@/components/ui'
import { useT } from '@/i18n'
import { useAuth } from '@/store/useAuth'
import { ApiError } from '@/services/api'
import { baleApiBase, cancelIssue, getAvailableBales, getBaleStatus, issueBales, makeBaleKey, removeBaleKey, resendEvent, setBaleWebhook, stockToRows } from '@/services/baleStock'

const ago = (iso: string | null | undefined) => {
  if (!iso) return ''
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  return min < 1 ? 'just now' : min < 90 ? `${min} min ago` : min < 2880 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`
}

export function useBaleStatus() {
  const { user } = useAuth()
  return useQuery({ queryKey: ['bale-status'], queryFn: getBaleStatus, enabled: !user?.isDemo, retry: false, refetchInterval: 60_000 })
}

/**
 * At the top of the bale data: whether the mill's bale stock is connected,
 * and one click to load the available bales into the mixing.
 */
export function StockStrip({ onLoad }: { onLoad: (rows: string, count: number) => void }) {
  const t = useT()
  const q = useBaleStatus()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const link = q.data?.link
  const connected = Boolean(link?.keyPrefix && link.lastStockAt)
  const available = q.data?.counts.available ?? 0
  const load = async () => {
    setBusy(true)
    setErr('')
    try {
      const bales = await getAvailableBales()
      if (!bales.length) setErr(t('No bale is available in your stock.'))
      else onLoad(stockToRows(bales), bales.length)
    } catch {
      setErr(t('Could not read your bale stock. Please try again.'))
    }
    setBusy(false)
  }
  return (
    <div className={`mb-3 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2 text-sm ${connected ? 'border-emerald-300 bg-emerald-50' : 'border-hairline bg-paper'}`}>
      <Database className={`h-4 w-4 ${connected ? 'text-emerald-700' : 'text-ink-muted'}`} />
      <span>
        <b>{t('Bale stock from your database')}:</b> {connected ? t('connected') : t('not connected')}
        {connected && (
          <span className="text-ink-secondary">
            {' '}
            · {available.toLocaleString('en-IN')} {t('bales available')} · {t('updated')} {t(ago(link!.lastStockAt))}
          </span>
        )}
      </span>
      {connected ? (
        <Button type="button" onClick={load} disabled={busy || !available} className="ml-auto">
          <RefreshCw className="h-4 w-4" />
          {busy ? t('Loading…') : t('Load the available bales')}
        </Button>
      ) : (
        <span className="ml-auto text-xs text-ink-secondary">{t('Connect it with the details just below')}</span>
      )}
      {err && <span className="w-full text-xs text-red-700">{err}</span>}
    </div>
  )
}

/** Is the bale stock connected: a key made and stock received. */
export function useStockConnected() {
  const q = useBaleStatus()
  return Boolean(q.data?.link?.keyPrefix && q.data.link.lastStockAt)
}

/**
 * After the bales are picked from the stock: confirm the laydown, and the
 * bales are deducted from the stock and the deduction sent to the mill's
 * database. Earlier laydowns can be cancelled (the bales come back).
 */
export function ConfirmLaydown({ baleNos, defaultTitle }: { baleNos: string[]; defaultTitle: string }) {
  const t = useT()
  const qc = useQueryClient()
  const q = useBaleStatus()
  const [title, setTitle] = useState(defaultTitle)
  const [msg, setMsg] = useState<{ tone: 'success' | 'error' | 'info' | 'warn'; text: string } | null>(null)
  const [doneFor, setDoneFor] = useState<string | null>(null)
  const key = baleNos.join(',')
  const confirm = useMutation({
    mutationFn: () => issueBales(title, baleNos),
    onSuccess: (r) => {
      setDoneFor(key)
      setMsg({
        tone: 'success',
        text: `${t('Laydown confirmed')}: ${r.count} ${t('bales')}, ${Math.round(r.totalKg).toLocaleString('en-IN')} kg, ${t('taken out of the stock')}. ${t('Deduction message no.')} ${r.seq} ${r.push ? t('is being sent to your server.') : t('is waiting for your system to collect it.')}`,
      })
      qc.invalidateQueries({ queryKey: ['bale-status'] })
    },
    onError: (e) => setMsg({ tone: 'error', text: e instanceof ApiError ? e.message : t('Could not confirm the laydown. Please try again.') }),
  })
  const cancel = useMutation({ mutationFn: cancelIssue, onSuccess: () => qc.invalidateQueries({ queryKey: ['bale-status'] }) })
  const resend = useMutation({ mutationFn: resendEvent, onSuccess: () => qc.invalidateQueries({ queryKey: ['bale-status'] }) })
  const issues = q.data?.issues ?? []
  const state = (e: (typeof issues)[number]['events'][number]) => {
    if (e.delivered) return t('delivered to your server')
    if (e.collectedAt) return `${t('collected by your system')} ${t(ago(e.collectedAt))}`
    if (e.gaveUpAt) return `${t('not delivered after three days of trying')}: ${t(e.lastError)}`
    if (e.nextAttemptAt && e.lastError) return `${t('not delivered yet')}: ${t(e.lastError)} ${t('Trying again at')} ${new Date(e.nextAttemptAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    if (e.nextAttemptAt) return t('waiting to be sent, after the messages before it')
    return e.lastError ? `${t('not delivered')}: ${t(e.lastError)}` : t('waiting to be collected')
  }
  // Red only once it needs somebody: while it is still being retried, amber.
  const tone = (e: (typeof issues)[number]['events'][number]) => (e.delivered || e.collectedAt ? 'text-emerald-700' : e.nextAttemptAt ? (e.lastError ? 'text-amber-700' : 'text-ink-secondary') : e.lastError ? 'text-red-700' : 'text-ink-secondary')

  return (
    <Card title={t('Confirm the laydown')} hint={t('Takes these bales out of the stock and tells your database to deduct them')} tone="input" className="mb-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[16rem] flex-1">
          <Field label={t('Mixing name, for your records')} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
        </div>
        <Button type="button" onClick={() => confirm.mutate()} disabled={confirm.isPending || doneFor === key || !baleNos.length}>
          <Check className="h-4 w-4" />
          {doneFor === key ? t('Confirmed') : `${t('Confirm and deduct')} ${baleNos.length} ${t('bales')}`}
        </Button>
      </div>
      {msg && (
        <div className="mt-3">
          <Alert tone={msg.tone}>{msg.text}</Alert>
        </div>
      )}
      {issues.length > 0 && (
        <div className="mt-4">
          <p className="mb-1 text-sm font-semibold text-ink">{t('Recent laydowns')}</p>
          <table className="w-full text-sm">
            <tbody>
              {issues.map((i) => (
                <tr key={i.id} className="border-t border-hairline/60 align-top">
                  <td className="py-1.5">
                    <span className="block font-semibold">{i.mixTitle || t('Laydown')}</span>
                    <span className="block text-xs text-ink-secondary">
                      {new Date(i.createdAt).toLocaleString()} {i.byName ? `· ${i.byName}` : ''}
                    </span>
                  </td>
                  <td className="py-1.5 text-right tabular">
                    {i.count} {t('bales')}
                    <span className="block text-xs text-ink-secondary">{Math.round(i.totalKg).toLocaleString('en-IN')} kg</span>
                  </td>
                  <td className="py-1.5 pl-4 text-xs">
                    {i.events.map((e) => (
                      <span key={e.seq} className={`block ${tone(e)}`}>
                        {e.type === 'issued' ? t('Deduct') : t('Cancel')} no. {e.seq}: {state(e)}
                        {!e.delivered && !e.collectedAt && q.data?.link?.webhookUrl && (
                          <button type="button" onClick={() => resend.mutate(e.seq)} className="ml-2 inline-flex items-center gap-0.5 font-semibold text-brand-700 hover:underline">
                            <Send className="h-3 w-3" />
                            {t('Send again')}
                          </button>
                        )}
                      </span>
                    ))}
                  </td>
                  <td className="py-1.5 text-right">
                    {i.status === 'issued' ? (
                      <button
                        type="button"
                        onClick={() => window.confirm(t('Cancel this laydown? Its bales go back into the stock and your database is told to add them back.')) && cancel.mutate(i.id)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-ink-secondary hover:text-red-700"
                      >
                        <Undo2 className="h-3.5 w-3.5" />
                        {t('Cancel')}
                      </button>
                    ) : (
                      <span className="text-xs text-ink-muted">{t('cancelled')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

function CopyBox({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <div className="relative rounded-lg border border-hairline bg-paper">
      <pre className="whitespace-pre-wrap break-all px-3 py-2 pr-16 text-xs leading-relaxed text-ink">{text}</pre>
      <button
        type="button"
        className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-md border border-hairline bg-white px-2 py-0.5 text-xs font-semibold text-ink-secondary hover:text-ink"
        onClick={() => navigator.clipboard?.writeText(text).then(() => (setDone(true), setTimeout(() => setDone(false), 1500)))}
      >
        {done ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

/** A card on its own, or a panel inside the bale data card (right under the "not connected" line). */
function Wrap({ inline, title, hint, action, children }: { inline: boolean; title: string; hint: string; action: React.ReactNode; children: React.ReactNode }) {
  if (!inline)
    return (
      <Card title={title} hint={hint} tone="input" action={action}>
        {children}
      </Card>
    )
  return (
    <div className="mb-3 rounded-lg border border-brand-300 bg-white">
      <div className="flex items-baseline gap-3 border-b border-brand-300 px-4 py-1.5">
        <p className="shrink-0 text-sm font-semibold text-ink">{title}</p>
        <p className="truncate text-xs text-ink-secondary">{hint}</p>
        <span className="ml-auto shrink-0 self-center">{action}</span>
      </div>
      <div className="px-4 py-3">{children}</div>
    </div>
  )
}

/** The key, the optional webhook, and the format, for the mill's IT or ERP supplier. */
export function ConnectBaleStock({ inline = false }: { inline?: boolean }) {
  const t = useT()
  const qc = useQueryClient()
  const { user, mill } = useAuth()
  const q = useBaleStatus()
  const [open, setOpen] = useState(false) // closed until Set up is pressed, even right under the strip
  const [key, setKey] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [url, setUrl] = useState('')
  const [msg, setMsg] = useState<{ tone: 'success' | 'error' | 'info' | 'warn'; text: string } | null>(null)
  const link = q.data?.link
  const canKey = !user?.isDemo && mill?.plan === 'pro'
  const done = (text: string, tone: 'success' | 'error' | 'info' | 'warn' = 'success') => setMsg({ tone, text })
  const make = useMutation({ mutationFn: makeBaleKey, onSuccess: (r) => (setKey(r.apiKey), done(t('Copy the key now; it is not shown again.'), 'warn'), qc.invalidateQueries({ queryKey: ['bale-status'] })), onError: () => done(t('Could not make a key. The bale stock connection needs a subscription.'), 'error') })
  const remove = useMutation({ mutationFn: removeBaleKey, onSuccess: () => (setKey(null), done(t('The key is removed; your system can no longer send stock or collect messages.'), 'info'), qc.invalidateQueries({ queryKey: ['bale-status'] })) })
  const hook = useMutation({
    mutationFn: ({ u, fresh }: { u: string; fresh: boolean }) => setBaleWebhook(u, fresh),
    onSuccess: (r) => {
      setSecret(r.secret ?? null)
      done(r.link.webhookUrl ? (r.secret ? t('Saved. Copy the signing secret now; it is not shown again.') : t('Saved.')) : t('Webhook removed; your system collects the messages itself.'), r.secret ? 'warn' : 'success')
      qc.invalidateQueries({ queryKey: ['bale-status'] })
    },
    onError: (e) => done(e instanceof ApiError ? e.message : t('Could not save the address.'), 'error'),
  })

  const base = baleApiBase()
  const k = key ?? (link?.keyPrefix ? `bk_${link.keyPrefix}_…` : 'bk_xxxxxxxx_your-key')
  const stockSample = `POST ${base}/stock
X-Api-Key: ${k}
Content-Type: application/json

{
  "bales": [
    { "baleNo": "B-24101", "variety": "Shankar-6", "lot": "L-118", "weightKg": 170, "candyRate": 56500, "trashPct": 3.2,
      "uhml": 29.4, "mic": 4.0, "str": 30.6, "rd": 77.5, "b": 8.6, "sfi": 7.4, "ui": 82.1, "maturity": 86, "elong": 6.1 }
  ]
}`
  const eventsSample = `GET ${base}/events?after=0
X-Api-Key: ${k}

{ "events": [ { "seq": 1, "type": "issued", "issueId": "…", "mixTitle": "40s laydown 12",
    "by": "Mixing master", "count": 2, "totalKg": 340,
    "bales": [ { "baleNo": "B-24101", "variety": "Shankar-6", "lot": "L-118", "weightKg": 170 }, … ] } ],
  "last": 1 }`

  return (
    <div id="bale-stock-connect" className="scroll-mt-4">
      <Wrap
        inline={inline}
        title={t('Connect your bale stock')}
        hint={link?.keyPrefix ? `${t('Key')} bk_${link.keyPrefix}… · ${link.lastUsedAt ? `${t('last used')} ${t(ago(link.lastUsedAt))}` : t('not used yet')}` : t('Your database sends its bales; each confirmed laydown is sent back to be deducted')}
        action={
          <button type="button" onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1 text-xs font-semibold text-brand-700 hover:underline">
            <Plug className="h-3.5 w-3.5" />
            {open ? t('Hide') : t('Set up')}
          </button>
        }
      >
        {!open ? (
          <p className="text-sm text-ink-secondary">{t('Your stock or ERP system sends its bales with their test values whenever bales are added; bale-wise mixing loads the available ones; when you confirm a laydown, the bales used are sent back so your database deducts them. Open Set up for the key and the format for your IT or ERP supplier.')}</p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              {canKey ? (
                <>
                  <Button type="button" onClick={() => make.mutate()} disabled={make.isPending}>
                    <KeyRound className="h-4 w-4" />
                    {link?.keyPrefix ? t('Make a new key (the old one stops)') : t('Make the bale stock key')}
                  </Button>
                  {link?.keyPrefix && (
                    <Button type="button" variant="danger" onClick={() => remove.mutate()} disabled={remove.isPending}>
                      <Trash2 className="h-4 w-4" />
                      {t('Remove the key')}
                    </Button>
                  )}
                </>
              ) : (
                <p className="text-sm text-ink-secondary">{t('On your own account with a subscription you make the key here. Below is what your IT or ERP supplier needs.')}</p>
              )}
            </div>
            {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
            {key && <CopyBox text={key} />}

            <div className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-3">
                <p className="text-[17px] font-bold text-brand-700">{t('1. Send the bales')}</p>
                <CopyBox text={stockSample} />
                <ul className="list-disc space-y-1 pl-5 text-xs text-ink-secondary">
                  <li>{t('Send a bale again to update it. A bale already in a confirmed laydown stays out of stock even if your database still lists it.')}</li>
                  <li>{t('Up to 20,000 bales a request; to keep requests small, send parts of up to 2,000 with the same "syncId", then { "syncId": "…", "complete": true }: bales that sync did not list are taken as gone. Or "remove": ["B-24101", …].')}</li>
                  <li>{t('Fields: baleNo and variety (or lot) are needed; weightKg, candyRate or costPerBale, trashPct; test values uhml, ml, sl25, sl50, mic, str, rd, b, sfi, maturity, ui, elong.')}</li>
                </ul>
              </div>
              <div className="space-y-3">
                <p className="text-[17px] font-bold text-brand-700">{t('2. Take back the deductions')}</p>
                <CopyBox text={eventsSample} />
                <ul className="list-disc space-y-1 pl-5 text-xs text-ink-secondary">
                  <li>{t('Each confirmed laydown is one numbered message (type "issued"): deduct its bales. A cancelled laydown is another (type "cancelled"): add them back.')}</li>
                  <li>{t('Your system keeps the number of the last message it handled and asks for those after it, once a minute or so. Nothing is lost if it is offline for a while.')}</li>
                  <li>{t('Or have the messages pushed to your server as they happen (below); collecting them still works as a fallback.')}</li>
                </ul>
                <div className="rounded-lg border border-hairline p-3">
                  <p className="text-sm font-semibold text-ink">{t('Push the messages to your server (optional)')}</p>
                  <div className="mt-2 flex flex-wrap items-end gap-2">
                    <div className="min-w-[14rem] flex-1">
                      <Field label={t('Your HTTPS address')} placeholder="https://erp.yourmill.com/slimiot/bales" value={url || link?.webhookUrl || ''} onChange={(e) => setUrl(e.target.value)} />
                    </div>
                    <Button type="button" variant="secondary" disabled={!canKey || hook.isPending} onClick={() => hook.mutate({ u: url || link?.webhookUrl || '', fresh: false })}>
                      {t('Save')}
                    </Button>
                    {link?.webhookUrl && (
                      <Button type="button" variant="ghost" disabled={!canKey} onClick={() => (setUrl(''), hook.mutate({ u: '', fresh: false }))}>
                        {t('Stop pushing')}
                      </Button>
                    )}
                  </div>
                  {secret && (
                    <div className="mt-2">
                      <p className="mb-1 text-xs font-semibold text-ink">{t('Signing secret (shown once)')}</p>
                      <CopyBox text={secret} />
                    </div>
                  )}
                  <p className="mt-2 text-xs text-ink-secondary">
                    {t('Each message is POSTed as JSON with the headers X-SlimIoT-Event, X-SlimIoT-Seq and X-SlimIoT-Signature: sha256= followed by the HMAC-SHA256 of the body with your signing secret. Check it before deducting. Answer with any 2xx code.')}
                  </p>
                  <p className="mt-2 text-xs text-ink-secondary">
                    {t('If your server is down or answers with anything else, the message is sent again by itself: after about half a minute, then less and less often, up to once an hour, for three days. Messages always arrive in number order. The same message can arrive twice, so skip a number you have already handled.')}
                  </p>
                </div>
              </div>
            </div>
            <p className="flex items-center gap-1 text-xs text-ink-secondary">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {t('Keep the key and the secret private, like a password. Make a new key if one may have been seen; the old one stops at once.')}
            </p>
          </div>
        )}
      </Wrap>
    </div>
  )
}
