/** Deadlines are shown in the time zone the agreement names, so both sides read the same date and hour (closure addendum T3). */
const known = (zone?: string | null) => {
  try { return zone && new Intl.DateTimeFormat('en', { timeZone: zone }) ? zone : 'UTC' } catch { return 'UTC' }
}

/** "19 Mar 2027, 23:59 (America/New York time)"; without an agreed time zone, in UTC. */
export function formatDeadline(iso: string, zone?: string | null): string {
  const timeZone = known(zone)
  const text = new Date(iso).toLocaleString('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  return `${text} (${timeZone === 'UTC' ? 'UTC' : `${timeZone.replaceAll('_', ' ')} time`})`
}

/** The calendar day of a deadline in the agreed time zone, as "2027-03-19". */
export const deadlineDay = (iso: string, zone?: string | null) => new Date(iso).toLocaleDateString('en-CA', { timeZone: known(zone) })
