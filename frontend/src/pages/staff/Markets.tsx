import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { submittedNotice, type ApprovalRequest } from '../../api/approvals'
import { api } from '../../api/client'
import { useCapabilities } from '../../auth/capabilities'
import { AdminHeader, AdminKpi, Callout, KpiStrip, Panel, Pill, shortDateTime } from '../../components/admin'
import { Icon } from '../../components/dashboard'
import { ErrorAlert, useStepUp } from '../../components/ui'

/* Market permissions (closure addendum R5): where new engagements may be offered, on whose legal authority. A change is a
   maker-checker request: it takes effect when a second person in Legal or Compliance approves it (Approvals). */

interface Rule {
  id: string; buyerCountry: string; professionalCountry: string; profession: string; currency: string; open: boolean
  buyerType: string; workCountry: string; operatingEntity: string; paymentPartner: string
  authority: string; reviewOn: string | null; reviewDue: boolean; notice: string | null; changedAt: string
}
const EMPTY = { buyerCountry: '', professionalCountry: '', profession: '', currency: '', buyerType: '', workCountry: '', operatingEntity: '', paymentPartner: '', open: 'false', authority: '', reviewOn: '', notice: '', reason: '' }
const any = (v: string) => (v === '*' ? 'Any' : v)
const BUYER_TYPES: [string, string][] = [['INDIVIDUAL', 'Individual'], ['BUSINESS', 'Business'], ['ENTERPRISE', 'Enterprise']]
const PARTNERS: Record<string, string> = { stripe: 'Stripe', fake: 'Test payments' }
/** The conditions that apply only to some rules, in words. */
const conditions = (r: Rule) => [
  r.buyerType !== '*' && `${BUYER_TYPES.find(([v]) => v === r.buyerType)?.[1] ?? r.buyerType} buyers`,
  r.workCountry !== '*' && `Work done in ${r.workCountry}`,
  r.operatingEntity !== '*' && `Operated by ${r.operatingEntity}`,
  r.paymentPartner !== '*' && `Paid through ${PARTNERS[r.paymentPartner] ?? r.paymentPartner}`,
].filter(Boolean).join(' · ')

export default function Markets() {
  const { has } = useCapabilities()
  const [data, setData] = useState<{ permissionRequired: boolean; operatingEntity: string; paymentPartner: string; items: Rule[] } | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState('')
  const [form, setForm] = useState<typeof EMPTY | null>(null)
  const { run, modal } = useStepUp(setError)
  const reload = useCallback(async () => setData(await api('/v1/admin/markets')), [])
  useEffect(() => { reload().catch(setError) }, [reload])

  const rules = data?.items ?? []
  const set = (key: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm((f) => f && { ...f, [key]: e.target.value })
  const change = (r: Rule) => setForm({
    ...EMPTY, buyerCountry: r.buyerCountry, professionalCountry: r.professionalCountry, profession: r.profession, currency: r.currency,
    buyerType: r.buyerType, workCountry: r.workCountry, operatingEntity: r.operatingEntity, paymentPartner: r.paymentPartner,
    open: String(!r.open), notice: r.notice ?? '' })
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!form) return
    setError(null); setNotice('')
    const { open, reviewOn, notice: wording, authority, reason, ...where } = form
    void run(async () => {
      const request = await api<ApprovalRequest>('/v1/admin/markets', { method: 'PUT', body: {
        ...Object.fromEntries(Object.entries(where).map(([k, v]) => [k, v.trim() || '*'])),
        open: open === 'true', authority, reason, reviewOn: reviewOn || null, notice: wording.trim() || null } })
      setForm(null)
      setNotice(submittedNotice(request))
    })
  }
  const field = (key: keyof typeof EMPTY, label: string, props: object = {}) => (
    <div><label className="small" htmlFor={`market-${key}`}>{label}</label>
      <input id={`market-${key}`} className="input" value={form?.[key] ?? ''} onChange={set(key)} {...props} /></div>)

  const choice = (key: keyof typeof EMPTY, label: string, options: [string, string][]) => {
    const value = form?.[key] ?? ''
    return (
      <div><label className="small" htmlFor={`market-${key}`}>{label}</label>
        <select id={`market-${key}`} className="input" value={value === '*' ? '' : value} onChange={set(key)}>
          <option value="">Any</option>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>)
  }

  return (
    <>
      <AdminHeader crumb="Trust, risk and compliance / Market permissions" title="Market Permissions"
        subtitle="Where new engagements may be offered. Work that is already funded, payments, disputes and records are never stopped here."
        actions={has('markets.request') && !form ? <button type="button" className="btn btn-primary" onClick={() => { setForm(EMPTY); setNotice('') }}><Icon name="plus" /> Add a market rule</button> : undefined} />
      <ErrorAlert error={error} />
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      {modal}
      <KpiStrip>
        <AdminKpi icon="lock" tone="red" label="Closed" value={data ? rules.filter((r) => !r.open).length : '—'} />
        <AdminKpi icon="check" tone="green" label="Open by decision" value={data ? rules.filter((r) => r.open).length : '—'} />
        <AdminKpi icon="clock" tone="amber" label="Review overdue" value={data ? rules.filter((r) => r.reviewDue).length : '—'} />
      </KpiStrip>
      {data && <Callout tone={data.permissionRequired ? 'green' : 'amber'} title={data.permissionRequired ? 'Only permitted markets are open' : 'Markets without a rule are open'}>
        {data.permissionRequired ? 'A combination needs an open rule whose review date has not passed.' : 'Until Legal has supplied the full list, a combination is stopped only when a rule closes it.'}</Callout>}

      {form && <Panel title="Market rule" meta="Leave a field empty for any">
        <form onSubmit={submit} style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
            {field('buyerCountry', 'Buyer country (2 letters)', { maxLength: 2, placeholder: 'Any' })}
            {field('professionalCountry', 'Professional country (2 letters)', { maxLength: 2, placeholder: 'Any' })}
            {field('profession', 'Profession category', { maxLength: 100, placeholder: 'Any' })}
            {field('currency', 'Currency (3 letters)', { maxLength: 3, placeholder: 'Any' })}
            {choice('buyerType', 'Buyer type', BUYER_TYPES)}
            {field('workCountry', 'Work done in (2 letters)', { maxLength: 2, placeholder: 'Any' })}
            {choice('operatingEntity', 'Operating company', data ? [[data.operatingEntity, data.operatingEntity]] : [])}
            {choice('paymentPartner', 'Payment partner', data ? [[data.paymentPartner, PARTNERS[data.paymentPartner] ?? data.paymentPartner]] : [])}
            <div><label className="small" htmlFor="market-open">New engagements</label>
              <select id="market-open" className="input" value={form.open} onChange={set('open')}><option value="false">Closed</option><option value="true">Open</option></select></div>
            {field('reviewOn', 'Review date', { type: 'date' })}
          </div>
          {field('authority', 'Legal authority (decision or memo)', { required: true, minLength: 5, maxLength: 500 })}
          {field('notice', 'Approved wording shown to people when closed', { maxLength: 500 })}
          {field('reason', 'Reason (recorded in the audit trail)', { required: true, minLength: 10, maxLength: 500 })}
          <div style={{ display: 'flex', gap: 6 }}><button className="btn btn-primary btn-sm">Request change</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setForm(null)}>Cancel</button></div>
          <p className="adm-foot-note">Remote work counts as done in the professional's country, on-site work in the country on the request, hybrid work in both.</p>
          <p className="adm-foot-note">You will be asked for a fresh two-step code. The change applies once another person in Legal or Compliance approves it.</p>
        </form>
      </Panel>}

      <div className="card"><div className="adm-table-wrap"><table className="data">
        <thead><tr><th scope="col">Buyer</th><th scope="col">Professional</th><th scope="col">Profession</th><th scope="col">Currency</th>
          <th scope="col">New engagements</th><th scope="col">Authority</th><th scope="col">Review</th><th scope="col"><span className="sr-only">Change</span></th></tr></thead>
        <tbody>
          {!data && !error && <tr><td colSpan={8} className="empty-row">Loading…</td></tr>}
          {data && rules.length === 0 && <tr><td colSpan={8} className="empty-row">No market rules yet.</td></tr>}
          {rules.map((r) => <tr key={r.id}>
            <td>{any(r.buyerCountry)}{conditions(r) && <div className="cell-sub">{conditions(r)}</div>}</td><td>{any(r.professionalCountry)}</td><td>{any(r.profession)}</td><td>{any(r.currency)}</td>
            <td><Pill tone={r.open ? 'green' : 'red'}>{r.open ? 'Open' : 'Closed'}</Pill>{r.notice && !r.open && <div className="cell-sub">{r.notice}</div>}</td>
            <td className="small">{r.authority}<div className="cell-sub">{shortDateTime(r.changedAt)}</div></td>
            <td className="small">{r.reviewOn ?? '—'}{r.reviewDue && <> <Pill tone="amber">Overdue</Pill></>}</td>
            <td>{has('markets.request') && <button type="button" className="btn btn-secondary btn-sm" onClick={() => change(r)}>{r.open ? 'Close' : 'Open'}</button>}</td>
          </tr>)}
        </tbody></table></div></div>
    </>
  )
}
