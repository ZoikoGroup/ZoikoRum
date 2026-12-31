import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { AIAssistance } from '../components/AIAssistance'
import { ApiError } from '../api/client'
import { formatMoney } from '../api/orgs'
import { CURRENCIES, LABEL, proApi, type Offering } from '../api/professional'
import { toMajor, toMinor } from '../lib/currencies'
import {
  attachmentUrl, budgetText, proposalFileUrl, CADENCES, DECLINE_REASONS, DEPENDENCIES, DURATION_LABEL, PRICING_PREFS, PROPOSAL_STATUS, proposalApi, requestStatus,
  SCOPE_CHANGE_KINDS, SCOPE_CHANGE_LABEL, type DeclineReason, type Deliverable, type Proposal, type ProposalInput, type ProposalRequest,
  type ScopeChangeInput, type ScopeChangeKind,
} from '../api/proposals'
import { AttachmentList, SuccessCriteriaFacts } from './customer/CustomerRequests'
import { Avatar, Icon } from '../components/dashboard'
import { EmptyTable, PortalHeader, SidePanel, StatCard, Tabs } from '../components/portal'
import { FileLink } from '../components/FileLink'
import { DOC_ACCEPT, toUpload } from '../api/files'
import { ErrorAlert, Field, Loading } from '../components/ui'

/* Professional side of Step 6 (Professional Dashboard doc s.7–8): incoming requests, NDA, the structured proposal
   builder, revisions, decline with a reason. Professionals do not browse jobs: buyers choose them and send requests. */

const fmtDate = (d: string | null) => (d ? new Date(d.length === 10 ? `${d}T00:00:00` : d).toLocaleDateString() : '—')
const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

/** Retainer proposals (P&E s.15, RFP s.11): one milestone per monthly cycle, each funded and accepted on its own. */
function RetainerCycleBuilder({ deliverableKeys, onGenerate }: {
  deliverableKeys: string[]; onGenerate: (cycles: ProposalInput['milestones'], fee: string) => void
}) {
  const [count, setCount] = useState('3')
  const [fee, setFee] = useState('')
  const [first, setFirst] = useState(plusDays(30))
  const n = Math.min(Math.max(Number(count) || 0, 1), 24)
  function generate() {
    const start = new Date(`${first}T00:00:00`)
    onGenerate(Array.from({ length: n }, (_, i) => {
      const due = new Date(start.getFullYear(), start.getMonth() + i, start.getDate())
      const label = due.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
      return { title: `Cycle ${i + 1} (${label})`, description: 'Monthly retainer cycle', amountMinor: 0,
        dueDate: `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`,
        deliverableKeys: [...deliverableKeys] }
    }), fee)
  }
  return (
    <div className="tip" style={{ marginBottom: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
      <span style={{ flexBasis: '100%' }}><strong>Retainer cycles</strong>: one milestone per month, funded and accepted cycle by cycle.</span>
      <label className="filter-box"><span>Cycles</span><input type="number" min={1} max={24} value={count} onChange={(e) => setCount(e.target.value)} /></label>
      <label className="filter-box"><span>Monthly fee</span><input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value.replace(/[^0-9.]/g, ''))} /></label>
      <label className="filter-box"><span>First cycle ends</span><input type="date" value={first} onChange={(e) => setFirst(e.target.value)} /></label>
      <button type="button" className="btn btn-secondary btn-sm" disabled={!fee || !deliverableKeys.length} onClick={generate}>Create {n} cycles</button>
    </div>
  )
}
type Bucket = 'new' | 'sent' | 'revision' | 'closed'

function bucket(r: ProposalRequest): Bucket {
  const s = r.proposal?.status
  if (r.status === 'OPEN') return 'new'
  if (s === 'REVISION_REQUESTED') return 'revision'
  if (r.status === 'PROPOSAL_RECEIVED') return 'sent'
  return 'closed'
}

export function ProfessionalRequestsPage() {
  const [list, setList] = useState<ProposalRequest[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [tab, setTab] = useState<Bucket | 'all'>('new')
  useEffect(() => { proposalApi.list('professional').then(setList).catch(setError) }, [])
  const [savedOrgs, setSavedOrgs] = useState<Set<string>>(new Set())  // requests from saved buyers are marked
  useEffect(() => { proApi.savedBuyers().then((s) => setSavedOrgs(new Set(s.map((b) => b.organizationId)))).catch(() => {}) }, [])
  const rows = list ?? []
  const n = (b: Bucket) => rows.filter((r) => bucket(r) === b).length
  const shown = rows.filter((r) => tab === 'all' || bucket(r) === tab)
  const won = rows.filter((r) => r.proposal?.status === 'ACCEPTED').length

  return (
    <>
      <PortalHeader eyebrow="Requests" title="Incoming requests" subtitle="Buyers who chose you. Reply with a structured proposal, or decline with a reason." />
      <ErrorAlert error={error} />
      <div className="stat-row four">
        <StatCard icon="proposal" tone="amber" value={list ? n('new') : '…'} label="New requests" sub="Waiting for your proposal" />
        <StatCard icon="message" tone="violet" value={list ? n('revision') : '…'} label="Revision requested" sub="The buyer asked for changes" />
        <StatCard icon="request" tone="blue" value={list ? n('sent') : '…'} label="Proposals sent" sub="Waiting for the buyer" />
        <StatCard icon="check" tone="green" value={list ? won : '…'} label="Accepted" sub="Ready for contract" />
      </div>
      <section className="card panel">
        <Tabs tabs={[{ key: 'new', label: 'New', count: n('new') }, { key: 'revision', label: 'Revision requested', count: n('revision') },
          { key: 'sent', label: 'Sent', count: n('sent') }, { key: 'closed', label: 'Closed', count: n('closed') }, { key: 'all', label: 'All', count: rows.length }]}
          value={tab} onChange={setTab} />
        {list && shown.length === 0 ? (
          <EmptyTable columns={['Buyer', 'Service', 'Type', 'Budget', 'Start', 'Status']}>
            <strong>Nothing here yet.</strong> Buyers find you through search and send requests. A complete, verified profile with clear
            {' '}<Link to="/app/professional/offerings">service offerings</Link> gets found more often.
          </EmptyTable>
        ) : (
          <div className="compare-scroll"><table className="data">
            <thead><tr><th>Buyer</th><th>Service</th><th>Type</th><th>Budget</th><th>Start</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{shown.map((r) => {
              const st = requestStatus(r)
              return (
                <tr key={r.id}>
                  <td><strong>{r.organizationName ?? r.buyerName}</strong>
                    {savedOrgs.has(r.organizationId) && <> <span className="badge green">Saved buyer</span></>}
                    <div className="muted small">{r.buyerName}</div></td>
                  <td className="small">{r.service}{r.ndaRequired && <> <span className="badge">NDA</span></>}</td>
                  <td className="small">{LABEL[r.engagementType]}</td>
                  <td className="small">{budgetText(r.budget)}</td>
                  <td className="small">{fmtDate(r.desiredStartDate)}</td>
                  <td><span className={`badge ${st.tone}`}>{st.label}</span></td>
                  <td><Link className={`btn btn-sm ${bucket(r) === 'new' || bucket(r) === 'revision' ? 'btn-primary' : 'btn-secondary'}`}
                    to={`/app/professional/requests/${r.id}`}>{bucket(r) === 'new' ? 'Respond' : bucket(r) === 'revision' ? 'Revise' : 'View'}</Link></td>
                </tr>
              )
            })}</tbody>
          </table></div>
        )}
      </section>
    </>
  )
}

const EMPTY = (currency: string): ProposalInput => ({
  summary: '', scopeAlignment: 'CONFIRMED', scopeNotes: null, scopeChanges: [],
  deliverables: [{ key: 'd1', title: '', description: '', acceptanceCriteria: '' }],
  milestones: [{ title: '', description: '', amountMinor: 0, dueDate: null, deliverableKeys: ['d1'] }],
  pricingModel: 'FIXED', currency, startDate: null, endDate: null, assumptions: [], exclusions: [], validUntil: plusDays(14),
})

/** Quick reply to a request made from one of your fixed-price services: its deliverables, one milestone at its listed price. */
const fromOffering = (o: Offering, current: ProposalInput): ProposalInput => {
  const deliverables = (o.deliverables.length ? o.deliverables : [o.title]).map((title, i) => ({
    key: `d${i + 1}`, title, description: '', acceptanceCriteria: `Delivered as described in your “${o.title}” service` }))
  return {
    ...current, summary: o.summary || o.title, scopeAlignment: 'CONFIRMED', scopeNotes: null, pricingModel: 'FIXED',
    currency: o.startingPrice?.currency ?? current.currency, deliverables,
    milestones: [{ title: o.title, description: o.typicalDuration ? `Typical duration: ${o.typicalDuration}` : '',
      amountMinor: o.startingPrice?.amountMinor ?? 0, dueDate: null, deliverableKeys: deliverables.map((d) => d.key) }],
  }
}

const fromProposal = (p: Proposal): ProposalInput => ({
  summary: p.summary, scopeAlignment: p.scopeAlignment, scopeNotes: p.scopeNotes,
  scopeChanges: (p.scopeChanges ?? []).map(({ kind, target, proposed, reason }) => ({ kind, target, proposed, reason })),
  deliverables: p.deliverables, milestones: p.milestones,
  pricingModel: p.pricingModel, currency: p.currency || p.total.currency || 'USD', startDate: p.startDate, endDate: p.endDate, assumptions: p.assumptions,
  exclusions: p.exclusions, validUntil: p.validUntil,
})

export function ProfessionalRequestDetail() {
  const { id = '' } = useParams()
  const [req, setReq] = useState<ProposalRequest | null>(null)
  const [proposal, setProposal] = useState<Proposal | null>(null)
  const [form, setForm] = useState<ProposalInput | null>(null)
  const [amounts, setAmounts] = useState<string[]>([])
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [declining, setDeclining] = useState(false)
  const [offerings, setOfferings] = useState<Offering[]>([])
  useEffect(() => { proApi.offerings().then(setOfferings).catch(() => {}) }, [])

  // After the first fill, only an action (save, submit, withdraw) replaces the form: a page load that finishes late
  // (or twice, as React's StrictMode does in development) must never wipe what the professional has typed.
  const filled = useRef(false)
  const load = useCallback(async (afterAction = false) => {
    try {
      const r = await proposalApi.get(id)
      const mine = (await proposalApi.proposals(id))[0] ?? null
      setReq(r)
      setProposal(mine)
      if (filled.current && !afterAction) return
      filled.current = true
      const f = mine ? fromProposal(mine) : EMPTY(r.budget?.currency ?? 'USD')
      setForm(f)
      setAmounts(f.milestones.map((m) => (m.amountMinor ? toMajor(m.amountMinor, f.currency) : '')))
    } catch (err) {
      setError(err)
    }
  }, [id])
  useEffect(() => { load() }, [load])

  if (!req || !form) return error ? <ErrorAlert error={error} /> : <Loading />
  // Service alignment indicator (Professional Dashboard s.8): does this request match one of your structured services?
  const matched = offerings.find((o) => o.id === req.offeringId)
    ?? offerings.find((o) => o.status === 'ACTIVE' && (o.specialization === req.specialization || o.title.toLowerCase() === req.service.toLowerCase()))
  const alignment = offerings.length === 0 ? null : matched
    ? { ok: true, text: `Matches your service “${matched.title}”${matched.deliverables.length ? `: ${matched.deliverables.slice(0, 3).join(', ')}` : ''}.` }
    : { ok: false, text: 'This request does not match one of your listed services; make your scope and exclusions explicit.' }
  const editable = (req.status === 'OPEN' && (!proposal || proposal.status === 'DRAFT')) || proposal?.status === 'REVISION_REQUESTED'
  const set = <K extends keyof ProposalInput>(k: K, v: ProposalInput[K]) => setForm({ ...form, [k]: v })
  /** The proposal as sent: completely empty rows are ignored; anything half-filled is explained in plain words. */
  const body = (): ProposalInput => {
    const deliverables = form.deliverables.filter((d) => d.title.trim() || d.acceptanceCriteria.trim())
    const keys = new Set(deliverables.map((d) => d.key))
    const milestones = form.milestones
      .map((m, i) => ({ ...m, amountMinor: amounts[i] ? toMinor(amounts[i], form.currency) : 0, deliverableKeys: m.deliverableKeys.filter((k) => keys.has(k)) }))
      .filter((m) => m.title.trim() || m.amountMinor > 0)
    const problems: string[] = []
    deliverables.forEach((d, i) => {
      if (d.title.trim().length < 2) problems.push(`Deliverable ${i + 1}: add a title in the first box (e.g. “Invoice automation”)`)
      if (d.acceptanceCriteria.trim().length < 2) problems.push(`Deliverable ${i + 1}: add acceptance criteria in the second box (what “done” means)`)
    })
    milestones.forEach((m, i) => {
      if (m.title.trim().length < 2) problems.push(`Milestone ${i + 1}: add a title`)
      if (m.amountMinor <= 0) problems.push(`Milestone ${i + 1}: add an amount`)
      if (m.deliverableKeys.length === 0) problems.push(`Milestone ${i + 1}: tick the deliverable(s) it delivers`)
    })
    const scopeChanges = form.scopeAlignment === 'ADJUSTED' ? (form.scopeChanges ?? []).filter((c) => c.proposed.trim() || c.target) : []
    scopeChanges.forEach((c, i) => {
      if (c.proposed.trim().length < 2) problems.push(`Scope change ${i + 1}: describe the change you propose`)
      if ((c.kind === 'REMOVE_DELIVERABLE' || c.kind === 'MODIFY_DELIVERABLE') && !c.target) problems.push(`Scope change ${i + 1}: choose the requested deliverable it affects`)
    })
    if (problems.length) throw new Error(`Please fix: ${problems.join(' · ')}`)
    return { ...form, deliverables, milestones, scopeChanges: scopeChanges.map((c) => ({ ...c, proposed: c.proposed.trim(), reason: c.reason?.trim() || null })) }
  }
  const total = form.milestones.reduce((s, _, i) => s + (amounts[i] ? toMinor(amounts[i], form.currency) : 0), 0)

  async function run(fn: () => Promise<unknown>, msg: string) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try { await fn(); setNotice(msg); await load(true) } catch (err) { setError(err) } finally { setBusy(false) }
  }
  /** Saves the draft and remembers it, so a failed submit never leaves the page thinking no draft exists. */
  const save = async (): Promise<Proposal> => {
    const b = body()
    let saved: Proposal
    if (proposal) {
      saved = await proposalApi.updateProposal(proposal.id, proposal.version, b)
    } else {
      try {
        saved = await proposalApi.createProposal(req.id, b)
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'PROPOSAL_EXISTS')) throw err
        const existing = (await proposalApi.proposals(req.id))[0]
        saved = await proposalApi.updateProposal(existing.id, existing.version, b)
      }
    }
    setProposal(saved)
    return saved
  }
  const nextKey = () => `d${Math.max(0, ...form.deliverables.map((d) => Number(d.key.slice(1)) || 0)) + 1}`
  const setDeliverable = (i: number, patch: Partial<Deliverable>) => set('deliverables', form.deliverables.map((d, j) => (j === i ? { ...d, ...patch } : d)))
  const lastRevision = proposal?.revisionRequests[proposal.revisionRequests.length - 1]
  const changes = form.scopeChanges ?? []
  const setChange = (i: number, patch: Partial<ScopeChangeInput>) => set('scopeChanges', changes.map((c, j) => (j === i ? { ...c, ...patch } : c)))
  /** The buyer's decision on a suggestion already sent (unchanged suggestions keep it). */
  const decided = (c: ScopeChangeInput) => proposal?.scopeChanges?.find((x) => x.kind === c.kind && x.target === (c.target || null) && x.proposed === c.proposed.trim())

  return (
    <>
      <PortalHeader eyebrow={<Link to="/app/professional/requests">← Incoming requests</Link>} title={req.service}
        subtitle={<>From <strong>{req.organizationName ?? req.buyerName}</strong> · <span className={`badge ${requestStatus(req).tone}`}>{requestStatus(req).label}</span></>}
        actions={<>
          {(!req.ndaRequired || req.ndaAccepted) && <Link className="btn btn-secondary" to={`/app/messages?contextType=PROPOSAL_REQUEST&contextId=${req.id}`}><Icon name="message" /> Messages</Link>}
          {req.status === 'OPEN' && (!proposal || proposal.status === 'DRAFT')
            && <button className="btn btn-secondary" onClick={() => setDeclining(true)}>Decline request</button>}
        </>} />
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      <ErrorAlert error={error} />

      {(!req.ndaRequired || req.ndaAccepted) && <AIAssistance purpose="proposal-draft" subjectId={req.id} />}
      {declining && <DeclineForm busy={busy} onCancel={() => setDeclining(false)}
        onDecline={(reason, note) => run(() => proposalApi.decline(req.id, reason, note), 'Request declined. The buyer has been told, with your reason.').then(() => setDeclining(false))} />}

      {proposal?.status === 'REVISION_REQUESTED' && lastRevision && <div className="attention-banner"><span className="kpi-icon amber"><Icon name="message" /></span>
        <div><strong>The buyer asked for changes</strong>
          <ul className="why" style={{ margin: '4px 0 0' }}>{lastRevision.changes.map((c, i) => <li key={i}><strong>{c.field}:</strong> {c.requested}</li>)}</ul>
          {lastRevision.note && <div className="muted small">“{lastRevision.note}”</div>}</div></div>}

      <div className="home-grid wide">
        <div>
          {req.detailsHidden ? (
            <section className="card panel nda-gate">
              <span className="kpi-icon violet big"><Icon name="lock" /></span>
              <h2>This buyer requires an NDA</h2>
              <p className="muted">Accept the non-disclosure agreement to see the objective, details and files. Accepting is recorded in the audit log.</p>
              <button className="btn btn-primary" disabled={busy} onClick={() => run(() => proposalApi.acceptNda(req.id), 'NDA accepted.')}>Accept NDA and view details</button>
            </section>
          ) : proposal && !editable ? (
            <SentProposal p={proposal} busy={busy} onWithdraw={() => {
              if (confirm('Withdraw this proposal? The request will close for you.')) run(() => proposalApi.withdraw(proposal.id), 'Proposal withdrawn.')
            }} />
          ) : editable ? (
            <section className="card panel builder">
              <div className="panel-head"><h2>{proposal?.status === 'REVISION_REQUESTED' ? 'Revise your proposal' : 'Your proposal'}</h2>
                {proposal && <span className={`badge ${PROPOSAL_STATUS[proposal.status].tone}`}>{PROPOSAL_STATUS[proposal.status].label}</span>}</div>
              <Field label="Summary for the buyer" id="p-sum" hint={`${form.summary.length}/500`}>
                <textarea id="p-sum" className="input" rows={3} maxLength={500} value={form.summary} onChange={(e) => set('summary', e.target.value)} /></Field>
              <div className="field"><span className="label">Scope</span>
                <div className="choice-grid two">
                  <label className={`choice ${form.scopeAlignment === 'CONFIRMED' ? 'on' : ''}`}><input type="radio" checked={form.scopeAlignment === 'CONFIRMED'} onChange={() => set('scopeAlignment', 'CONFIRMED')} /><strong>Confirm the scope as requested</strong></label>
                  <label className={`choice ${form.scopeAlignment === 'ADJUSTED' ? 'on' : ''}`}><input type="radio" checked={form.scopeAlignment === 'ADJUSTED'} onChange={() => set('scopeAlignment', 'ADJUSTED')} /><strong>Propose changes</strong></label>
                </div>
                {form.scopeAlignment === 'ADJUSTED' && <div className="revise-box" style={{ marginTop: 8 }}>
                  <p className="muted small" style={{ marginTop: 0 }}>Suggest each change on its own line. The buyer accepts or rejects each one; accepted
                    changes become part of the agreed scope and the contract.</p>
                  {changes.map((c, i) => { const d = decided(c); return (
                    <div key={i} className="builder-row">
                      <span className="n">{i + 1}</span>
                      <div className="builder-fields">
                        <div className="row">
                          <select className="input" aria-label="Kind of change" value={c.kind} onChange={(e) => setChange(i, { kind: e.target.value as ScopeChangeKind,
                            target: ['REMOVE_DELIVERABLE', 'MODIFY_DELIVERABLE'].includes(e.target.value) ? c.target : null })}>
                            {SCOPE_CHANGE_KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                          {(c.kind === 'REMOVE_DELIVERABLE' || c.kind === 'MODIFY_DELIVERABLE') &&
                            <select className="input" aria-label="Requested deliverable" value={c.target ?? ''} onChange={(e) => setChange(i, { target: e.target.value || null })}>
                              <option value="">Which requested deliverable?</option>{req.deliverables.map((x) => <option key={x} value={x}>{x}</option>)}</select>}
                          {d && <span className={`badge ${d.status === 'ACCEPTED' ? 'green' : d.status === 'PENDING' ? 'warn' : ''}`}>
                            {d.status === 'ACCEPTED' ? 'Accepted by the buyer' : d.status === 'PENDING' ? 'Waiting for the buyer' : 'Rejected by the buyer'}</span>}
                        </div>
                        <input className="input" aria-label="Proposed change" maxLength={500} placeholder={c.kind === 'TIMELINE' ? 'e.g. Start two weeks later, on 1 March'
                          : c.kind === 'BUDGET' ? 'e.g. USD 18,000 instead of up to USD 15,000' : 'What you propose instead'}
                          value={c.proposed} onChange={(e) => setChange(i, { proposed: e.target.value })} />
                        <input className="input" aria-label="Reason (optional)" maxLength={500} placeholder="Why (optional)" value={c.reason ?? ''}
                          onChange={(e) => setChange(i, { reason: e.target.value || null })} />
                      </div>
                      <button className="icon-btn" aria-label="Remove scope change" onClick={() => set('scopeChanges', changes.filter((_, j) => j !== i))}>×</button>
                    </div>) })}
                  {changes.length < 15 && <button className="btn btn-ghost btn-sm" onClick={() => set('scopeChanges', [...changes,
                    { kind: 'ADD_DELIVERABLE', target: null, proposed: '', reason: null }])}><Icon name="plus" /> Suggest a change</button>}
                  <textarea className="input" rows={2} maxLength={1000} aria-label="Context for the buyer (optional)" placeholder="Optional context for the buyer"
                    value={form.scopeNotes ?? ''} onChange={(e) => set('scopeNotes', e.target.value || null)} style={{ marginTop: 8 }} />
                </div>}</div>

              <h3>Deliverables</h3>
              {form.deliverables.map((d, i) => (
                <div key={d.key} className="builder-row">
                  <span className="n">{i + 1}</span>
                  <div className="builder-fields">
                    <input className="input" aria-label="Deliverable" placeholder="Deliverable (e.g. Master file)" value={d.title} maxLength={200} onChange={(e) => setDeliverable(i, { title: e.target.value })} />
                    <input className="input" aria-label="Acceptance criteria" placeholder="Acceptance criteria — what “done” means" value={d.acceptanceCriteria} maxLength={1000} onChange={(e) => setDeliverable(i, { acceptanceCriteria: e.target.value })} />
                  </div>
                  {form.deliverables.length > 1 && <button className="icon-btn" aria-label="Remove deliverable" onClick={() => setForm({ ...form,
                    deliverables: form.deliverables.filter((_, j) => j !== i),
                    milestones: form.milestones.map((m) => ({ ...m, deliverableKeys: m.deliverableKeys.filter((k) => k !== d.key) })) })}>×</button>}
                </div>))}
              {form.deliverables.length < 20 && <button className="btn btn-ghost btn-sm" onClick={() => set('deliverables', [...form.deliverables, { key: nextKey(), title: '', description: '', acceptanceCriteria: '' }])}>
                <Icon name="plus" /> Add deliverable</button>}

              <h3>Milestones &amp; price</h3>
              <div className="row">
                <Field label="Pricing model" id="p-model"><select id="p-model" className="input" value={form.pricingModel} onChange={(e) => set('pricingModel', e.target.value as ProposalInput['pricingModel'])}>
                  <option value="FIXED">Fixed fee</option><option value="HOURLY">Hourly (estimate)</option><option value="RETAINER">Retainer</option></select></Field>
                <Field label="Currency" id="p-cur"><select id="p-cur" className="input" value={form.currency} onChange={(e) => set('currency', e.target.value)}>
                  {CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
              </div>
              {form.pricingModel === 'RETAINER' && <RetainerCycleBuilder deliverableKeys={form.deliverables.map((d) => d.key)}
                onGenerate={(cycles, fee) => { set('milestones', cycles); setAmounts(cycles.map(() => fee)) }} />}
              {form.milestones.map((m, i) => (
                <div key={i} className="builder-row">
                  <span className="n">{i + 1}</span>
                  <div className="builder-fields">
                    <div className="row">
                      <input className="input grow" aria-label="Milestone" placeholder="Milestone title" value={m.title} maxLength={200}
                        onChange={(e) => set('milestones', form.milestones.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
                      <input className="input amount" aria-label="Amount" inputMode="decimal" placeholder="Amount" value={amounts[i] ?? ''}
                        onChange={(e) => setAmounts(amounts.map((a, j) => (j === i ? e.target.value.replace(/[^0-9.]/g, '') : a)))} />
                      <input className="input date" type="date" aria-label="Due date" value={m.dueDate ?? ''}
                        onChange={(e) => set('milestones', form.milestones.map((x, j) => (j === i ? { ...x, dueDate: e.target.value || null } : x)))} />
                    </div>
                    <div className="chips">{form.deliverables.map((d, k) => (
                      <label key={d.key} className={`chip pick ${m.deliverableKeys.includes(d.key) ? 'on' : ''}`}><input type="checkbox" checked={m.deliverableKeys.includes(d.key)}
                        onChange={() => set('milestones', form.milestones.map((x, j) => (j === i ? { ...x, deliverableKeys: x.deliverableKeys.includes(d.key)
                          ? x.deliverableKeys.filter((y) => y !== d.key) : [...x.deliverableKeys, d.key] } : x)))} />{d.title || `Deliverable ${k + 1}`}</label>))}</div>
                  </div>
                  {form.milestones.length > 1 && <button className="icon-btn" aria-label="Remove milestone" onClick={() => {
                    set('milestones', form.milestones.filter((_, j) => j !== i)); setAmounts(amounts.filter((_, j) => j !== i)) }}>×</button>}
                </div>))}
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                {form.milestones.length < 20 && <button className="btn btn-ghost btn-sm" onClick={() => { set('milestones', [...form.milestones,
                  { title: '', description: '', amountMinor: 0, dueDate: null, deliverableKeys: [] }]); setAmounts([...amounts, '']) }}><Icon name="plus" /> Add milestone</button>}
                <strong>Total {formatMoney({ amountMinor: total, currency: form.currency })}</strong>
              </div>

              <h3>Timeline &amp; terms</h3>
              <div className="row">
                <Field label="Start date" id="p-start"><input id="p-start" type="date" className="input" value={form.startDate ?? ''} onChange={(e) => set('startDate', e.target.value || null)} /></Field>
                <Field label="Completion date" id="p-end"><input id="p-end" type="date" className="input" value={form.endDate ?? ''} onChange={(e) => set('endDate', e.target.value || null)} /></Field>
                <Field label="Proposal valid until" id="p-valid"><input id="p-valid" type="date" className="input" value={form.validUntil ?? ''} onChange={(e) => set('validUntil', e.target.value || null)} /></Field>
              </div>
              <div className="row" style={{ alignItems: 'flex-start' }}>
                <Field label="Assumptions (one per line)" id="p-ass"><textarea id="p-ass" className="input" rows={3} value={form.assumptions.join('\n')}
                  onChange={(e) => set('assumptions', e.target.value.split('\n').filter((l) => l.trim()).slice(0, 20))} /></Field>
                <Field label="Exclusions (one per line)" id="p-exc"><textarea id="p-exc" className="input" rows={3} value={form.exclusions.join('\n')}
                  onChange={(e) => set('exclusions', e.target.value.split('\n').filter((l) => l.trim()).slice(0, 20))} /></Field>
              </div>
              <div className="field"><span className="label">Attachments (optional, up to 3)</span>
                <p className="muted small" style={{ margin: '0 0 6px' }}>Portfolio items or supporting documents: a past case study, a sample report, a CV for regulated work.
                  The buyer can open them once you send the proposal.</p>
                {(proposal?.attachments ?? []).map((a) => <div key={a.sha256} className="file-row"><Icon name="request" />
                  <FileLink file={a} url={proposalFileUrl(proposal!.id, a.sha256)} />
                  {editable && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(async () => setProposal(await proposalApi.removeProposalFile(proposal!.id, a.sha256)), 'File removed.')}>Remove</button>}
                </div>)}
                {editable && (proposal?.attachments ?? []).length < 3 && <input type="file" multiple accept={DOC_ACCEPT} onChange={(e) => {
                  const picked = Array.from(e.target.files ?? []).slice(0, 3 - (proposal?.attachments ?? []).length)
                  e.target.value = ''
                  run(async () => {
                    const saved = proposal ?? await save()  // files belong to a saved draft
                    setProposal(await proposalApi.addProposalFiles(saved.id, await Promise.all(picked.map((f) => toUpload(f)))))
                  }, 'File attached.')
                }} />}
              </div>
              <ul className="assurance compact governance-note">
                <li><Icon name="contract" /><span>The contract will be generated from the accepted proposal.</span></li>
                <li><Icon name="lock" /><span>The buyer funds each milestone into escrow; you are paid when they accept the work.</span></li>
                <li><Icon name="shield" /><span>Dispute resolution available: if you disagree about the work or a payment, Zoikorum's dispute
                  process decides, and the money stays frozen in escrow meanwhile.</span></li>
              </ul>
              <div className="wizard-nav">
                <div style={{ flex: 1 }} />
                <button className="btn btn-secondary" disabled={busy} onClick={() => run(save, 'Draft saved.')}>Save draft</button>
                <button className="btn btn-primary btn-lg" disabled={busy} onClick={() => run(async () => {
                  const p = await save()
                  try {
                    await proposalApi.submit(p.id)
                  } catch (err) {
                    // At capacity: an explicit, recorded confirmation is the only way past the limit.
                    if (!(err instanceof ApiError && err.code === 'AT_CAPACITY') || !window.confirm(`${err.message}\n\nSubmit anyway?`)) throw err
                    await proposalApi.submit(p.id, true)
                  }
                },
                  proposal?.status === 'REVISION_REQUESTED' ? 'Revised proposal sent to the buyer.' : 'Proposal sent to the buyer.')}>
                  {proposal?.status === 'REVISION_REQUESTED' ? 'Send revised proposal' : 'Submit proposal'}</button>
              </div>
            </section>
          ) : (
            <section className="card panel"><p style={{ margin: 0 }}>This request is {requestStatus(req).label.toLowerCase()}.
              {req.reasonCode && <span className="muted"> ({req.reasonCode.replace(/_/g, ' ').toLowerCase()})</span>}</p></section>
          )}
        </div>

        <aside>
          <SidePanel title="Buyer requirements">
            <div className="name-row" style={{ marginBottom: 12 }}><Avatar name={req.organizationName ?? 'Buyer'} size={36} />
              <span><strong>{req.organizationName}</strong><br /><span className="muted small">{req.buyerName}{req.businessContext ? ` · ${LABEL[req.businessContext] ?? req.businessContext.replace('_', '-').toLowerCase()}` : ''}</span></span></div>
            <dl className="facts">
              <dt>Objective</dt><dd>{req.detailsHidden ? <span className="muted">Hidden until NDA</span> : req.objective}</dd>
              <dt>Engagement</dt><dd>{LABEL[req.engagementType]}</dd>
              <dt>Start</dt><dd>{fmtDate(req.desiredStartDate)} · {DURATION_LABEL[req.estimatedDuration]}</dd>
              <dt>Delivery</dt><dd>{LABEL[req.deliveryMode]}{req.location ? ` · ${req.location}` : ''}{req.workCountry ? ` (${req.workCountry})` : ''}</dd>
              <dt>Budget</dt><dd>{budgetText(req.budget)}</dd>
              {req.groupSize > 1 && <><dt>Competition</dt><dd>Sent to {req.groupSize} professionals</dd></>}
              {req.status === 'OPEN' && req.respondBy && <><dt>Answer by</dt><dd><strong>{new Date(req.respondBy).toLocaleString()}</strong>
                <span className="muted small"> · send a proposal, or decline so the buyer can look elsewhere</span></dd></>}
              {req.pricingPreferences.length > 0 && <><dt>Prefers</dt><dd>{req.pricingPreferences.map((p) => PRICING_PREFS.find(([v]) => v === p)?.[1]).join(' / ')}</dd></>}
              {req.paymentCadence && <><dt>Payments</dt><dd>{CADENCES.find(([v]) => v === req.paymentCadence)?.[1]}</dd></>}
            </dl>
            {req.jurisdictionConflict && <div className="tip" style={{ marginTop: 12 }}><Icon name="globe" /><span>This buyer is in a country you do not list as served.
              An engagement cannot be agreed unless you serve it. Update <Link to="/app/professional/profile?step=jurisdictions">your jurisdictions</Link> if you can.</span></div>}
            {alignment && <div className={`tip ${alignment.ok ? '' : 'muted'}`} style={{ marginTop: 12 }}><Icon name="check" /><span>{alignment.text}
              {editable && matched && matched.pricingModel === 'FIXED' && matched.startingPrice && <>{' '}
                <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: 6 }} onClick={() => {
                  const hasText = form.deliverables.some((d) => d.title.trim()) || form.milestones.some((m) => m.title.trim())
                  if (hasText && !confirm('Replace what you have written with your service’s deliverables and price?')) return
                  const next = fromOffering(matched, form)
                  setForm(next)
                  setAmounts(next.milestones.map((m) => (m.amountMinor ? toMajor(m.amountMinor, next.currency) : '')))
                }}>Fill from my service ({formatMoney(matched.startingPrice)})</button></>}</span></div>}
            {!req.detailsHidden && req.deliverables.length > 0 && <><h3 style={{ margin: '12px 0 4px' }}>Deliverables requested</h3>
              <ul className="why" style={{ margin: 0 }}>{req.deliverables.map((d) => <li key={d}>{d}
                {req.customDeliverables?.includes(d) && <span className="badge warn" style={{ marginLeft: 6 }} title="Written by the buyer, not from a service template">Buyer's own wording: confirm what is meant</span>}</li>)}</ul></>}
            {!req.detailsHidden && req.dependencies.length > 0 && <p className="muted small" style={{ marginTop: 8 }}>
              Depends on: {req.dependencies.map((d) => DEPENDENCIES.find(([v]) => v === d)?.[1]).join(', ')}</p>}
            {!req.detailsHidden && <SuccessCriteriaFacts criteria={req.successCriteria} />}
            {!req.detailsHidden && req.details && <p className="small" style={{ whiteSpace: 'pre-wrap', marginTop: 12 }}>{req.details}</p>}
            {req.attachments.length > 0 && <AttachmentList files={req.attachments} url={(a) => attachmentUrl(req.id, a.sha256)} />}
          </SidePanel>
          <SidePanel title="Good proposals">
            <ul className="assurance compact">{['Map every deliverable to a milestone', 'Write acceptance criteria the buyer can check',
              'Say what is excluded, to avoid scope creep', 'You need an Amber or Green trust light to submit'].map((t) => <li key={t}><Icon name="check" /><span>{t}</span></li>)}</ul>
          </SidePanel>
        </aside>
      </div>
    </>
  )
}

function SentProposal({ p, busy, onWithdraw }: { p: Proposal; busy: boolean; onWithdraw: () => void }) {
  const st = PROPOSAL_STATUS[p.status]
  return (
    <section className="card panel">
      <div className="panel-head"><h2>Your proposal</h2><span className={`badge ${st.tone}`}>{st.label}</span></div>
      <p>{p.summary}</p>
      {(p.scopeChanges ?? []).length > 0 && <ul className="checklist">{p.scopeChanges!.map((c) => <li key={c.id}>
        <span><strong>{SCOPE_CHANGE_LABEL[c.kind]}{c.target ? ` · ${c.target}` : ''}:</strong> {c.proposed}{c.note && <span className="muted small"> · buyer: {c.note}</span>}</span>
        <span className={`badge ${c.status === 'ACCEPTED' ? 'green' : c.status === 'PENDING' ? 'warn' : ''}`}>
          {c.status === 'ACCEPTED' ? 'Accepted' : c.status === 'PENDING' ? 'Waiting for the buyer' : 'Rejected'}</span></li>)}</ul>}
      <table className="data"><thead><tr><th>Milestone</th><th>Due</th><th>Amount</th></tr></thead>
        <tbody>{p.milestones.map((m, i) => <tr key={i}><td>{m.title}</td><td className="small">{fmtDate(m.dueDate)}</td>
          <td>{formatMoney({ amountMinor: m.amountMinor, currency: p.currency })}</td></tr>)}</tbody></table>
      <p style={{ marginTop: 12 }}><strong>Total {formatMoney(p.total)}</strong> · {fmtDate(p.startDate)} – {fmtDate(p.endDate)} · valid until {fmtDate(p.validUntil)}</p>
      {p.feeQuote && <p className="small">You receive <strong>{formatMoney(p.feeQuote.professionalNet)}</strong>. {p.feeQuote.payer === 'BUYER'
        ? `The buyer pays the ${formatMoney(p.feeQuote.fee)} platform fee on top.` : `The ${formatMoney(p.feeQuote.fee)} platform fee is taken from your releases.`} Fee reference {p.feeQuote.reference}.</p>}
      {p.status === 'ACCEPTED' && <div className="protect-note"><Icon name="check" /><div><strong>Accepted by the buyer.</strong>
        <div className="small">The buyer signs the contract first, then you countersign. <Link to="/app/professional/engagements">Go to Engagements</Link></div></div></div>}
      {['SUBMITTED', 'UNDER_REVIEW'].includes(p.status) && <div className="row"><button className="btn btn-ghost btn-sm danger-text" disabled={busy} onClick={onWithdraw}>Withdraw proposal</button></div>}
    </section>
  )
}

function DeclineForm({ busy, onCancel, onDecline }: { busy: boolean; onCancel: () => void; onDecline: (r: DeclineReason, note: string) => void }) {
  const [reason, setReason] = useState<DeclineReason>('NO_CAPACITY')
  const [note, setNote] = useState('')
  return (
    <section className="card panel">
      <div className="panel-head"><h2>Decline this request</h2></div>
      <p className="muted small">Declining is not held against you. Your reason helps the buyer and improves matching.</p>
      <div className="row">
        <Field label="Reason" id="d-reason"><select id="d-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value as DeclineReason)}>
          {DECLINE_REASONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Note to the buyer (optional)" id="d-note"><input id="d-note" className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
      <div className="row" style={{ marginTop: 8 }}><button className="btn btn-danger" disabled={busy} onClick={() => onDecline(reason, note)}>Decline request</button>
        <button className="btn btn-ghost" onClick={onCancel}>Cancel</button></div>
    </section>
  )
}
