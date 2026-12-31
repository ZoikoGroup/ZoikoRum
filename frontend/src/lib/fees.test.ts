import { describe, expect, it } from 'vitest'
import { fundingTotals, percentToBps } from './fees'

const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' })
const escrow = (feePayer: 'BUYER' | 'PROFESSIONAL', feeBps: number, buyerFee: number) => ({
  feePayer, feeBps, allocations: [{ milestoneId: 'm1', amount: usd(100_000), buyerFee: usd(buyerFee) }, { milestoneId: 'm2', amount: usd(50_000), buyerFee: usd(0) }],
}) as unknown as Parameters<typeof fundingTotals>[0]

describe('platform fee', () => {
  it('buyer pays on top: 1,000 at 5% costs 1,050 and the professional gets 1,000', () => {
    expect(fundingTotals(escrow('BUYER', 500, 5_000), ['m1'])).toEqual({ work: 100_000, fee: 5_000, pay: 105_000, professional: 100_000 })
  })
  it('professional pays: 1,000 at 10% costs 1,000 and the professional gets 900', () => {
    expect(fundingTotals(escrow('PROFESSIONAL', 1000, 0), ['m1'])).toEqual({ work: 100_000, fee: 10_000, pay: 100_000, professional: 90_000 })
  })
  it('reads a rate typed as a percentage', () => {
    expect(['5', '2.75', '2,5', '0', '30', '30.01', '5.123', '-1', 'x', ''].map(percentToBps)).toEqual([500, 275, 250, 0, 3000, null, null, null, null, null])
  })
})
