import type { Escrow } from '../api/escrow'

/** "5" -> 500, "2.75" -> 275; null when it is not a rate from 0 to 30 with at most two decimals. */
export function percentToBps(text: string): number | null {
  if (!/^\d{1,2}([.,]\d{1,2})?$/.test(text.trim())) return null
  const bps = Math.round(Number(text.trim().replace(',', '.')) * 100)
  return bps <= 3000 ? bps : null
}

/** Released work at its price: with a buyer-paid fee the professional already received all of it. */
export const releasedWork = (e: Pick<Escrow, 'released' | 'fees' | 'feePayer' | 'currency'>) => ({
  amountMinor: e.released.amountMinor + (e.feePayer === 'BUYER' ? 0 : e.fees.amountMinor), currency: e.currency })

/** What funding these milestones costs and what the professional gets. The server rounds the fee per milestone; so does this. */
export function fundingTotals(escrow: Pick<Escrow, 'feeBps' | 'feePayer' | 'allocations'>, picked: string[]) {
  const chosen = escrow.allocations.filter((x) => picked.includes(x.milestoneId))
  const work = chosen.reduce((s, x) => s + x.amount.amountMinor, 0)
  if (escrow.feePayer === 'BUYER') {
    const fee = chosen.reduce((s, x) => s + x.buyerFee.amountMinor, 0)
    return { work, fee, pay: work + fee, professional: work }
  }
  const fee = chosen.reduce((s, x) => s + Math.floor((x.amount.amountMinor * escrow.feeBps + 5000) / 10000), 0)
  return { work, fee, pay: work, professional: work - fee }
}
