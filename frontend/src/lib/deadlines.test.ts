import { describe, expect, it } from 'vitest'
import { deadlineDay, formatDeadline } from './deadlines'

describe('deadlines', () => {
  const end = '2027-03-20T03:59:59Z'  // 23:59 on 19 March in New York, already 20 March in UTC and India
  it('shows the agreed time zone, whatever the reader\'s own is', () => {
    expect(formatDeadline(end, 'America/New_York')).toBe('19 Mar 2027, 23:59 (America/New York time)')
    expect(deadlineDay(end, 'America/New_York')).toBe('2027-03-19')
  })
  it('uses UTC when no zone was agreed or the browser does not know it', () => {
    expect(formatDeadline(end)).toBe('20 Mar 2027, 03:59 (UTC)')
    expect(formatDeadline(end, 'Mars/Base')).toBe('20 Mar 2027, 03:59 (UTC)')
    expect(deadlineDay(end)).toBe('2027-03-20')
  })
})
