import { describe, expect, it } from 'vitest'
import { formatMoney } from '../api/orgs'
import { budgetText } from '../api/proposals'
import { fromMinor, minorDigits, toMajor, toMinor } from './currencies'
import { formatStatementMoney } from './payoutStatement'

describe('currencies with other than two decimals', () => {
  it('saves what was typed in the unit the payment provider uses', () => {
    expect(toMinor('50000', 'JPY')).toBe(50_000)
    expect(toMinor('50000', 'USD')).toBe(5_000_000)
    expect(toMinor('19.99', 'USD')).toBe(1999)
    expect(toMinor('1.5', 'KWD')).toBe(1500)
    expect(toMinor('5', 'ISK')).toBe(500)
    expect(toMinor('', 'USD')).toBe(0)
  })
  it('puts a saved amount back in the form unchanged', () => {
    for (const [value, currency] of [['50000', 'JPY'], ['99.5', 'USD'], ['1.505', 'KWD'], ['5', 'UGX']]) {
      expect(toMajor(toMinor(value, currency), currency)).toBe(value)
    }
    expect(fromMinor(50_000, 'JPY')).toBe(50_000)
    expect(minorDigits('jpy')).toBe(0)
  })
  it('shows the right amount', () => {
    expect(formatMoney({ amountMinor: 50_000, currency: 'JPY' })).toMatch(/50,000$/)
    expect(formatStatementMoney({ amountMinor: 50_000, currency: 'JPY' })).toMatch(/50,000$/)
    expect(budgetText({ minMinor: null, maxMinor: 50_000, currency: 'JPY' })).toMatch(/50,000$/)
  })
  it('shows cents when there are any, and leaves them out when there are none', () => {
    expect(formatMoney({ amountMinor: 9_950, currency: 'USD' })).toMatch(/99\.50$/)
    expect(formatMoney({ amountMinor: 10_000, currency: 'USD' })).toMatch(/100$/)
  })
})
