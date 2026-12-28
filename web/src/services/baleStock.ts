/**
 * Bale stock from the mill's own database: the available bales for bale-wise
 * mixing, and the laydowns confirmed from them (each one a deduction message
 * for the mill's database).
 */
import { api, API_BASE_URL } from './api'

export interface StockBale {
  baleNo: string
  variety: string
  lot: string
  weightKg?: number
  candyRate?: number
  costPerBale?: number
  trashPct?: number
  props: Partial<Record<'uhml' | 'ml' | 'sl25' | 'sl50' | 'mic' | 'str' | 'rd' | 'b' | 'sfi' | 'maturity' | 'ui' | 'elong', number>>
  updatedAt?: string
}

export interface BaleLinkView {
  keyPrefix: string
  keyCreatedAt: string | null
  keyCreatedByName: string
  lastUsedAt: string | null
  lastStockAt: string | null
  lastStockCount: number
  webhookUrl: string
}

export interface IssueView {
  id: string
  mixTitle: string
  byName: string
  createdAt: string
  status: 'issued' | 'cancelled'
  count: number
  totalKg: number
  events: { seq: number; type: 'issued' | 'cancelled'; delivered: boolean; attempts: number; lastError: string; collectedAt: string | null; nextAttemptAt: string | null; gaveUpAt: string | null }[]
}

export const baleApiBase = () => `${window.location.origin}${API_BASE_URL}/api/bales`

export async function getBaleStatus() {
  const { data } = await api.get('/bales/status')
  return data as { link: BaleLinkView | null; counts: Partial<Record<'available' | 'issued' | 'removed', number>>; issues: IssueView[] }
}

export async function getAvailableBales() {
  const { data } = await api.get('/bales/available')
  return data.bales as StockBale[]
}

export async function makeBaleKey() {
  const { data } = await api.post('/bales/key', {})
  return data as { apiKey: string; link: BaleLinkView }
}

export async function removeBaleKey() {
  await api.delete('/bales/key')
}

export async function setBaleWebhook(url: string, newSecret = false) {
  const { data } = await api.put('/bales/webhook', { url, newSecret })
  return data as { link: BaleLinkView; secret?: string }
}

export async function issueBales(mixTitle: string, baleNos: string[]) {
  const { data } = await api.post('/bales/issue', { mixTitle, baleNos })
  return data.issue as { id: string; count: number; totalKg: number; seq: number; push: boolean }
}

export async function cancelIssue(id: string) {
  await api.post(`/bales/issues/${id}/cancel`, {})
}

export async function resendEvent(seq: number) {
  const { data } = await api.post(`/bales/events/${seq}/resend`, {})
  return data as { delivered: boolean; lastError: string }
}

/** The stock as the rows bale-wise mixing reads (the same columns as its Excel template). */
export function stockToRows(bales: StockBale[]): string {
  const cols: [string, (b: StockBale) => string | number | undefined][] = [
    ['Bale No', (b) => b.baleNo],
    ['Variety', (b) => b.variety || b.lot],
    ['Lot', (b) => b.lot],
    ['Weight kg', (b) => b.weightKg],
    ['Candy rate', (b) => b.candyRate],
    ['Cost per bale', (b) => b.costPerBale],
    ['Trash %', (b) => b.trashPct],
    ['UHML', (b) => b.props.uhml],
    ['ML', (b) => b.props.ml],
    ['2.5% SL', (b) => b.props.sl25],
    ['50% SL', (b) => b.props.sl50],
    ['Mic', (b) => b.props.mic],
    ['Str', (b) => b.props.str],
    ['Rd', (b) => b.props.rd],
    ['+b', (b) => b.props.b],
    ['SFI', (b) => b.props.sfi],
    ['Maturity', (b) => b.props.maturity],
    ['UI', (b) => b.props.ui],
    ['Elongation', (b) => b.props.elong],
  ]
  // Only the columns the stock has, so the test mode (HVI or ICC) is read from what is really there.
  const used = cols.filter(([, f], i) => i < 2 || bales.some((b) => f(b) !== undefined && f(b) !== ''))
  const line = (vals: (string | number | undefined)[]) => vals.map((v) => (v === undefined ? '' : String(v).replace(/\t/g, ' '))).join('\t')
  return [line(used.map(([h]) => h)), ...bales.map((b) => line(used.map(([, f]) => f(b))))].join('\n')
}
