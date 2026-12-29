import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { submittedNotice, type ApprovalRequest } from '../../api/approvals'
import { api } from '../../api/client'
import { useCapabilities } from '../../auth/capabilities'
import { AdminHeader, AdminKpi, Callout, KpiStrip, Pill, Panel, shortDateTime } from '../../components/admin'
import { Icon } from '../../components/dashboard'
import { ErrorAlert, useStepUp } from '../../components/ui'
import { percentToBps } from '../../lib/fees'
import { feePercent } from '../../lib/payoutStatement'

/* Platform fee schedules (closure addendum R3): who pays the fee and how much. A change is a maker-checker request; it applies to
   proposals sent after approval, never to one that already shows its fee or to signed work. */

type Payer = 'BUYER' | 'PROFESSIONAL'
interface Schedule { id: string; version: number; payer: Payer; rateBps: number; effectiveFrom: string; authority: string }
interface Fees { required: boolean; fallback: { payer: Payer; rateBps: number }; currentVersion: number | null; items: Schedule[] }
const EMPTY = { payer: 'BUYER' as Payer, rate: '', effectiveFrom: '', authority: '', reason: '' }
const PAYER = { BUYER: 'Buyer, on top of the price', PROFESSIONAL: 'Professional, from the release' }

export default function PlatformFees() {
  const { has } = useCapabilities()
  const [data, setData] = useState<Fees | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState('')
  const [form, setForm] = useState<typeof EMPTY | null>(null)
  const { run, modal } = useStepUp(setError)
  const reload = useCallback(async () => setData(await api('/v1/admin/fee-schedules')), [])
  useEffect(() => { reload().catch(setError) }, [reload])

  const current = data?.items.find((s) => s.version === data.currentVersion)
  const now = current ?? (data && !data.required ? data.fallback : null)
  const bps = form ? percentToBps(form.rate) : null
  const set = (key: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm((f) => f && { ...f, [key]: e.target.value })
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!form || bps === null) return
    setError(null); setNotice('')
    void run(async () => {
      const request = await api<ApprovalRequest>('/v1/admin/fee-schedules', { method: 'POST', body: {
        payer: form.payer, rateBps: bps, authority: form.authority, reason: form.reason,
        effectiveFrom: form.effectiveFrom ? new Date(form.effectiveFrom).toISOString() : null } })
      setForm(null)
      setNotice(submittedNotice(request))
    })
  }

  return (
    <>
      <AdminHeader crumb="Financial operations / Platform fees" title="Platform Fees"
        subtitle="Who pays the Zoikorum fee, and how much. Sent proposals and signed work keep the fee they were agreed with."
        actions={has('fees.request') && !form ? <button type="button" className="btn btn-primary" onClick={() => { setForm(EMPTY); setNotice('') }}><Icon name="plus" /> New fee schedule</button> : undefined} />
      <ErrorAlert error={error} />
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      {modal}
      <KpiStrip>
        <AdminKpi icon="wallet" tone="violet" label="Fee now" value={now ? feePercent(now.rateBps) : '—'} />
        <AdminKpi icon="user" tone="blue" label="Paid by" value={now ? (now.payer === 'BUYER' ? 'Buyer' : 'Professional') : '—'} />
        <AdminKpi icon="check" tone="green" label="Schedule version" value={current?.version ?? '—'} />
      </KpiStrip>
      {data && !current && <Callout tone="amber" title={data.required ? 'New proposals are paused' : 'No fee schedule published yet'}>
        {data.required ? 'A proposal can be sent only once a fee schedule is in force.'
          : `Until Finance publishes one, ${feePercent(data.fallback.rateBps)} is taken from the professional’s release.`}</Callout>}

      {form && <Panel title="New fee schedule" meta="Finance decision">
        <form onSubmit={submit} style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
            <div><label className="small" htmlFor="fee-payer">Who pays</label>
              <select id="fee-payer" className="input" value={form.payer} onChange={set('payer')}>
                <option value="BUYER">{PAYER.BUYER}</option><option value="PROFESSIONAL">{PAYER.PROFESSIONAL}</option></select></div>
            <div><label className="small" htmlFor="fee-rate">Rate (%)</label>
              <input id="fee-rate" className="input" inputMode="decimal" required value={form.rate} onChange={set('rate')} placeholder="5"
                aria-invalid={form.rate !== '' && bps === null} aria-describedby="fee-example" /></div>
            <div><label className="small" htmlFor="fee-from">Starts (your time)</label>
              <input id="fee-from" className="input" type="datetime-local" value={form.effectiveFrom} onChange={set('effectiveFrom')} /></div>
          </div>
          <p id="fee-example" className="small" style={{ margin: 0 }}>{bps === null ? 'Enter a rate from 0 to 30, with at most two decimals.'
            : `For 1,000 of work: the buyer pays ${(form.payer === 'BUYER' ? 1000 + bps / 10 : 1000).toLocaleString()}, the professional receives ${(form.payer === 'BUYER' ? 1000 : 1000 - bps / 10).toLocaleString()}, the fee is ${(bps / 10).toLocaleString()}.`}</p>
          <div><label className="small" htmlFor="fee-authority">Signed fee decision (document and date)</label>
            <input id="fee-authority" className="input" required minLength={5} maxLength={500} value={form.authority} onChange={set('authority')} /></div>
          <div><label className="small" htmlFor="fee-reason">Reason (recorded in the audit trail)</label>
            <input id="fee-reason" className="input" required minLength={10} maxLength={500} value={form.reason} onChange={set('reason')} /></div>
          <div style={{ display: 'flex', gap: 6 }}><button className="btn btn-primary btn-sm" disabled={bps === null}>Request change</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setForm(null)}>Cancel</button></div>
          <p className="adm-foot-note">You will be asked for a fresh two-step code. Leave the start empty to begin when a second person in Financial Operations, or a Platform Admin, approves it.</p>
        </form>
      </Panel>}

      <div className="card"><div className="adm-table-wrap"><table className="data">
        <thead><tr><th scope="col">Version</th><th scope="col">Fee</th><th scope="col">Paid by</th><th scope="col">From</th><th scope="col">Decision</th><th scope="col">Status</th></tr></thead>
        <tbody>
          {!data && !error && <tr><td colSpan={6} className="empty-row">Loading…</td></tr>}
          {data && data.items.length === 0 && <tr><td colSpan={6} className="empty-row">No fee schedules yet.</td></tr>}
          {data?.items.map((s) => <tr key={s.id}>
            <td>{s.version}</td><td>{feePercent(s.rateBps)}</td><td>{PAYER[s.payer]}</td><td className="small">{shortDateTime(s.effectiveFrom)}</td>
            <td className="small">{s.authority}</td>
            <td>{s === current ? <Pill tone="green">In force</Pill> : new Date(s.effectiveFrom) > new Date() ? <Pill tone="amber">Scheduled</Pill> : <Pill tone="grey">Replaced</Pill>}</td>
          </tr>)}
        </tbody></table></div></div>
    </>
  )
}
