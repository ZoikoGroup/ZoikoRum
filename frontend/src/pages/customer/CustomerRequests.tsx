import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { contractApi } from '../../api/contracts'
import { formatMoney, orgApi } from '../../api/orgs'
import { searchApi, type SearchResult } from '../../api/search'
import { LABEL } from '../../api/professional'
import {
  MAX_REQUEST_PROFESSIONALS,
  attachmentUrl, budgetText, proposalFileUrl, CADENCES, DEPENDENCIES, DURATION_LABEL, PRICING_PREFS, PROPOSAL_STATUS, proposalApi, requestStatus, type Proposal, type ProposalRequest,
  BUYER_DECLINE_REASONS, SCOPE_CHANGE_LABEL, type BuyerDeclineReason, type ScopeChange, type SuccessCriteria,
} from '../../api/proposals'
import { api } from '../../api/client'
import type { StoredFile } from '../../api/files'
import { Avatar, Icon, type IconName } from '../../components/dashboard'
import { EmptyTable, PortalHeader, SidePanel, StatCard, Tabs } from '../../components/portal'
import { TrustLight } from '../../components/TrustLight'
import { FileLink } from '../../components/FileLink'
import { ErrorAlert, Loading } from '../../components/ui'
import { ApiError } from '../../api/client'
import { lightName } from '../../lib/trustLight'

/* Customer side of Step 6: requests (one requirement sent to 1–3 professionals), the proposals that come back,
   side-by-side comparison, revision requests and acceptance. */

const fmtDate = (d: string | null) => (d ? new Date(d.length === 10 ? `${d}T00:00:00` : d).toLocaleDateString() : '—')

/** A small preview of an image attachment (loaded with the viewer's session; opening a file is audited). */
function Thumbnail({ file, url }: { file: StoredFile; url: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let href: string | null = null
    let live = true
    api<Blob>(url, { blob: true }).then((b) => { href = URL.createObjectURL(b); if (live) setSrc(href) }).catch(() => {})
    return () => { live = false; if (href) URL.revokeObjectURL(href) }
  }, [url])
  return src ? <img src={src} alt={`Preview of ${file.name}`} width={56} height={56}
    style={{ objectFit: 'cover', borderRadius: 6, border: '1px solid var(--zk-border, #e2e8f0)' }} />
    : <span className="muted small" aria-hidden="true" style={{ width: 56, display: 'inline-block' }}>…</span>
}

/** Request or proposal attachments: images show a thumbnail; every file opens in the in-dashboard viewer. */
export function AttachmentList({ files, url }: { files: StoredFile[]; url: (f: StoredFile) => string }) {
  return <ul className="pro-list">{files.map((a) => {
    const image = !!a.hasFile && !!a.contentType?.startsWith('image/')
    return <li key={a.sha256}>{image ? <Thumbnail file={a} url={url(a)} /> : <Icon name="request" />}
      <span className="small"><FileLink file={a} url={url(a)} /></span><span /></li>
  })}</ul>
}

/** What the buyer said success looks like. */
export function SuccessCriteriaFacts({ criteria }: { criteria?: SuccessCriteria }) {
  if (!criteria || (!criteria.definition && criteria.measures.length === 0)) return null
  return <><h3 style={{ margin: '12px 0 4px' }}>Success criteria</h3>
    {criteria.definition && <p className="small" style={{ margin: '0 0 4px' }}><strong>Done looks like:</strong> {criteria.definition}</p>}
    {criteria.measures.length > 0 && <ul className="why" style={{ margin: 0 }}>{criteria.measures.map((m) => <li key={m}>Measured by: {m}</li>)}</ul>}</>
}

interface Group { id: string; first: ProposalRequest; members: ProposalRequest[] }

function groupRequests(list: ProposalRequest[]): Group[] {
  const map = new Map<string, Group>()
  for (const r of list) {
    const g = map.get(r.groupId)
    if (g) g.members.push(r)
    else map.set(r.groupId, { id: r.groupId, first: r, members: [r] })
  }
  return [...map.values()]
}

function groupState(g: Group): { key: 'draft' | 'open' | 'closed'; label: string; tone: '' | 'green' | 'warn'; next: string } {
  const m = g.members
  const accepted = m.find((r) => r.proposal?.status === 'ACCEPTED')
  const toReview = m.filter((r) => r.proposal && ['SUBMITTED', 'UNDER_REVIEW'].includes(r.proposal.status)).length
  if (m.every((r) => r.status === 'DRAFT')) return { key: 'draft', label: 'Draft', tone: '', next: 'Review and send' }
  if (accepted) return { key: 'closed', label: 'Proposal accepted', tone: 'green', next: `Contract with ${accepted.professional.displayName} (next step)` }
  if (m.some((r) => ['OPEN', 'PROPOSAL_RECEIVED'].includes(r.status))) {
    if (toReview) return { key: 'open', label: `${toReview} proposal${toReview > 1 ? 's' : ''} received`, tone: 'warn', next: `Review ${toReview > 1 ? 'and compare' : 'proposal'}` }
    if (m.some((r) => r.proposal?.status === 'REVISION_REQUESTED')) return { key: 'open', label: 'Revision requested', tone: '', next: 'Waiting for the revised proposal' }
    return { key: 'open', label: 'Awaiting proposals', tone: '', next: 'Waiting for professionals to respond' }
  }
  return { key: 'closed', label: m.every((r) => r.status === 'CANCELLED') ? 'Cancelled' : 'Closed', tone: '', next: '—' }
}

function useBuyerRequests() {
  const [list, setList] = useState<ProposalRequest[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const load = useCallback(() => proposalApi.list('buyer').then(setList).catch(setError), [])
  useEffect(() => { load() }, [load])
  return { list, error, load }
}

/** Requests (management design 4), now with real data. */
export function RequestsPage() {
  const { list, error } = useBuyerRequests()
  const [tab, setTab] = useState<'all' | 'draft' | 'open' | 'closed'>('all')
  const groups = useMemo(() => groupRequests(list ?? []), [list])
  const count = (k: string) => groups.filter((g) => groupState(g).key === k).length
  const received = (list ?? []).filter((r) => r.proposal && ['SUBMITTED', 'UNDER_REVIEW'].includes(r.proposal.status)).length
  const accepted = (list ?? []).filter((r) => r.proposal?.status === 'ACCEPTED').length
  const shown = groups.filter((g) => tab === 'all' || groupState(g).key === tab)

  return (
    <>
      <PortalHeader eyebrow="Requests" title="Your requests"
        subtitle="Create, govern and progress professional requests from draft through selection."
        actions={<Link className="btn btn-primary" to="/app/find"><Icon name="search" /> Find a Professional</Link>} />
      <ErrorAlert error={error} />
      <div className="stat-row four">
        <StatCard icon="request" tone="amber" value={list ? count('draft') : '…'} label="Draft" sub="Complete and send" />
        <StatCard icon="proposal" tone="blue" value={list ? count('open') : '…'} label="Open" sub="Waiting for or receiving proposals" />
        <StatCard icon="message" tone="violet" value={list ? received : '…'} label="Proposals to review" sub="Compare and decide" to="/app/proposals" />
        <StatCard icon="check" tone="green" value={list ? accepted : '…'} label="Accepted" sub="Ready for contract" />
      </div>
      <div className="home-grid wide">
        <section className="card panel">
          <Tabs tabs={[{ key: 'all', label: 'All requests', count: groups.length }, { key: 'draft', label: 'Draft', count: count('draft') },
            { key: 'open', label: 'Open', count: count('open') }, { key: 'closed', label: 'Closed', count: count('closed') }]} value={tab} onChange={setTab} />
          {list && shown.length === 0 ? (
            <EmptyTable columns={['Request', 'Professionals', 'Status', 'Next action', 'Start']}>
              <strong>No requests here.</strong> Open a professional's profile, or select up to {MAX_REQUEST_PROFESSIONALS} in <Link to="/app/find">Find</Link> or
              {' '}<Link to="/app/saved">Saved</Link>, and choose <strong>Request proposal</strong>.
            </EmptyTable>
          ) : (
            <div className="compare-scroll"><table className="data">
              <thead><tr><th>Request</th><th>Professionals</th><th>Status</th><th>Next action</th><th>Start</th></tr></thead>
              <tbody>{shown.map((g) => {
                const s = groupState(g)
                return (
                  <tr key={g.id}>
                    <td><Link to={`/app/requests/${g.first.id}`}><strong>{g.first.service}</strong></Link>
                      <div className="muted small clamp">{g.first.objective}</div></td>
                    <td><div className="avatar-stack">{g.members.map((m) => <Avatar key={m.id} name={m.professional.displayName} photoUrl={m.professional.photoUrl} size={30} />)}</div>
                      <span className="muted small">{g.members.map((m) => m.professional.displayName).join(', ')}</span></td>
                    <td><span className={`badge ${s.tone}`}>{s.label}</span></td>
                    <td className="small">{s.next}</td>
                    <td className="small">{fmtDate(g.first.desiredStartDate)}</td>
                  </tr>
                )
              })}</tbody>
            </table></div>
          )}
        </section>
        <aside>
          <SidePanel title="How a request works">
            <ol className="side-steps">{[['Choose professionals', `From a profile, search, your saved list or a comparison — up to ${MAX_REQUEST_PROFESSIONALS}.`],
              ['Describe the need', 'Objective, scope, timing and an optional budget.'], ['Protect confidentiality', 'Require an NDA before they see the details.'],
              ['Compare and accept', 'Each replies with a structured proposal; accept one and the others close.']].map(([t, d], i) => (
              <li key={t}><span className="n">{i + 1}</span><span><strong>{t}</strong><br /><span className="muted small">{d}</span></span></li>))}</ol>
          </SidePanel>
        </aside>
      </div>
    </>
  )
}

/** Proposals (management design 5): every proposal received, across requests. */
export function ProposalsPage() {
  const { list, error } = useBuyerRequests()
  const [tab, setTab] = useState<'all' | 'review' | 'revision' | 'accepted' | 'closed'>('all')
  const rows = (list ?? []).filter((r) => r.proposal)
  const bucket = (r: ProposalRequest) => {
    const s = r.proposal!.status
    return ['SUBMITTED', 'UNDER_REVIEW'].includes(s) ? 'review' : s === 'REVISION_REQUESTED' ? 'revision' : s === 'ACCEPTED' ? 'accepted' : 'closed'
  }
  const n = (k: string) => rows.filter((r) => bucket(r) === k).length
  const shown = rows.filter((r) => tab === 'all' || bucket(r) === tab)
  return (
    <>
      <PortalHeader eyebrow="Proposals" title="Your proposals" subtitle="Review, compare and select proposals from verified professionals."
        actions={<Link className="btn btn-secondary" to="/app/requests"><Icon name="request" /> Your requests</Link>} />
      <ErrorAlert error={error} />
      <div className="stat-row four">
        <StatCard icon="request" tone="amber" value={list ? n('review') : '…'} label="Awaiting review" sub="New proposals to review" />
        <StatCard icon="message" tone="blue" value={list ? n('revision') : '…'} label="Revision requested" sub="Waiting for the professional" />
        <StatCard icon="check" tone="green" value={list ? n('accepted') : '…'} label="Accepted" sub="Ready for contract" />
        <StatCard icon="clock" tone="violet" value={list ? n('closed') : '…'} label="Not selected" sub="Declined, withdrawn or expired" />
      </div>
      <section className="card panel">
        <Tabs tabs={[{ key: 'all', label: 'All proposals', count: rows.length }, { key: 'review', label: 'Awaiting review', count: n('review') },
          { key: 'revision', label: 'Revision requested', count: n('revision') }, { key: 'accepted', label: 'Accepted', count: n('accepted') },
          { key: 'closed', label: 'Not selected', count: n('closed') }]} value={tab} onChange={setTab} />
        {list && shown.length === 0 ? (
          <EmptyTable columns={['Professional', 'Request', 'Price', 'Status', 'Received', 'Valid until']}>
            <strong>No proposals here.</strong> Proposals arrive in reply to your <Link to="/app/requests">requests</Link>.
          </EmptyTable>
        ) : (
          <div className="compare-scroll"><table className="data">
            <thead><tr><th>Professional</th><th>Request</th><th>Price</th><th>Status</th><th>Received</th><th>Valid until</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{shown.map((r) => {
              const st = PROPOSAL_STATUS[r.proposal!.status]
              return (
                <tr key={r.id}>
                  <td><div className="name-row"><Avatar name={r.professional.displayName} photoUrl={r.professional.photoUrl} size={32} />
                    <span><strong>{r.professional.displayName}</strong><br /><TrustLight tier={r.professional.tier} /></span></div></td>
                  <td className="small">{r.service}</td>
                  <td><strong>{formatMoney(r.proposal!.total)}</strong></td>
                  <td><span className={`badge ${st.tone}`}>{st.label}</span></td>
                  <td className="small">{fmtDate(r.proposal!.submittedAt)}</td>
                  <td className="small">{fmtDate(r.proposal!.validUntil)}</td>
                  <td><Link className="btn btn-secondary btn-sm" to={`/app/requests/${r.id}`}>Review</Link></td>
                </tr>
              )
            })}</tbody>
          </table></div>
        )}
      </section>
    </>
  )
}

/** One requirement: its professionals, their proposals side by side, and the buyer's decisions. */
export function RequestDetailPage() {
  const { id = '' } = useParams()
  const [req, setReq] = useState<ProposalRequest | null>(null)
  const [members, setMembers] = useState<ProposalRequest[]>([])
  const [proposals, setProposals] = useState<Proposal[]>([])
  const [contractId, setContractId] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const r = await proposalApi.get(id)
      const [all, props] = await Promise.all([proposalApi.list('buyer'), proposalApi.proposals(id)])
      setReq(r)
      setMembers(all.filter((x) => x.groupId === r.groupId))
      setProposals(props)
      const won = props.find((x) => x.status === 'ACCEPTED')
      if (won) setContractId((await contractApi.list('buyer')).find((k) => k.proposalId === won.id)?.id ?? null)
    } catch (err) {
      setError(err)
    }
  }, [id])
  useEffect(() => { load() }, [load])

  async function act(fn: () => Promise<unknown>, msg: string) {
    setBusy(true)
    setError(null)
    try { await fn(); setNotice(msg); await load() } catch (err) { setError(err) } finally { setBusy(false) }
  }

  if (!req) return error ? <ErrorAlert error={error} /> : <Loading />
  const group: Group = { id: req.groupId, first: req, members: members.length ? members : [req] }
  const state = groupState(group)
  const isDraft = group.members.every((m) => m.status === 'DRAFT')
  const openOnes = group.members.filter((m) => ['DRAFT', 'OPEN', 'PROPOSAL_RECEIVED'].includes(m.status))
  const accepted = proposals.find((p) => p.status === 'ACCEPTED')
  const byRequest = new Map(proposals.map((p) => [p.requestId, p]))

  return (
    <>
      <PortalHeader eyebrow={<Link to="/app/requests">← Requests</Link>} title={req.service}
        subtitle={<><span className={`badge ${state.tone}`}>{state.label}</span> · Sent to {group.members.length} professional{group.members.length > 1 ? 's' : ''}{req.sentAt ? ` on ${fmtDate(req.sentAt)}` : ''}</>}
        actions={<>
          {!isDraft && <Link className="btn btn-secondary" to={`/app/messages?contextType=PROPOSAL_REQUEST&contextId=${req.id}`}><Icon name="message" /> Messages</Link>}
          {isDraft && <button className="btn btn-primary" disabled={busy} onClick={() => act(() => proposalApi.send(req.id), 'Request sent.')}>Send request</button>}
          {openOnes.length > 0 && !accepted && <button className="btn btn-secondary" disabled={busy} onClick={() => {
            if (confirm('Cancel this request? Professionals will be told it is no longer needed.')) act(() => Promise.all(openOnes.map((m) => proposalApi.cancel(m.id))), 'Request cancelled.')
          }}>Cancel request</button>}
        </>} />
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      <ErrorAlert error={error} />
      {error instanceof ApiError && error.code.startsWith('POLICY_BLOCKED') && <div className="tip" style={{ marginBottom: 12 }}><Icon name="search" />
        <span>Your organisation's policy does not allow this professional for this engagement. {error.code === 'POLICY_BLOCKED_MINIMUM_TRUST_TIER'
          ? <Link to="/app/find?tier=A">Find Green (fully verified) professionals</Link> : <Link to="/app/find">Find professionals your policy allows</Link>}
          {' '}(search already hides the ones it does not allow), or ask your Exception Authority for an exception.</span></div>}
      {accepted && <div className="attention-banner ok"><span className="kpi-icon green"><Icon name="check" /></span>
        <div><strong>You accepted {accepted.professional.displayName}'s proposal ({formatMoney(accepted.total)}).</strong>
          <div className="muted small">The terms are locked (reference {accepted.termsHash?.slice(0, 12)}…). Next: sign the contract generated from it.</div></div>
        {contractId && <Link className="btn btn-primary" to={`/app/engagements/${contractId}`}>View &amp; sign contract</Link>}</div>}

      <div className="home-grid wide">
        <div>
          {proposals.length >= 2 && <CompareProposals proposals={proposals} />}
          {group.members.map((m) => {
            const p = byRequest.get(m.id)
            const best = !accepted ? bestMatch(proposals) : null
            return p ? <ProposalCard key={m.id} p={p} busy={busy} canDecide={!accepted} best={best?.id === p.id ? best.reasons : null}
              onAccept={() => { if (confirm(`Accept ${p.professional.displayName}'s proposal for ${formatMoney(p.total)}${p.feeQuote?.payer === 'BUYER' ? ` (${formatMoney(p.feeQuote.buyerTotal)} with the platform fee)` : ''}?${group.members.length > 1 ? ' The other proposals for this request will be closed.' : ''}`)) act(() => proposalApi.accept(p.id), 'Proposal accepted.') }}
              onReject={(reason, note) => act(() => proposalApi.reject(p.id, reason, note), 'Proposal declined.')}
              onDecideChange={(changeId, accept) => act(() => proposalApi.decideScopeChange(p.id, changeId, accept),
                accept ? 'Scope change accepted: it becomes part of the agreed scope.' : 'Scope change rejected.')}
              onRevise={(changes, note) => act(() => proposalApi.requestRevision(p.id, changes, note), 'Revision requested. The professional has been notified.')} />
              : <section key={m.id} className="card panel waiting-card">
                <div className="name-row"><Avatar name={m.professional.displayName} photoUrl={m.professional.photoUrl} size={44} />
                  <span><strong>{m.professional.displayName}</strong> <TrustLight tier={m.professional.tier} /><br />
                    <span className="muted small">{m.professional.headline}</span></span>
                  <span className={`badge ${requestStatus(m).tone}`} style={{ marginLeft: 'auto' }}>{requestStatus(m).label}</span></div>
                {m.status === 'DECLINED' && <p className="muted small" style={{ margin: '10px 0 0' }}>Declined{m.reasonCode ? `: ${m.reasonCode.replace(/_/g, ' ').toLowerCase()}` : ''}{m.reasonNote ? ` — “${m.reasonNote}”` : ''}</p>}
                {['OPEN'].includes(m.status) && <p className="muted small" style={{ margin: '10px 0 0' }}>No proposal yet.{m.respondBy ? ` Asked to answer by ${new Date(m.respondBy).toLocaleString()}.` : ''}{m.professional.tier === 'C' ? ' This professional must verify their identity before they can send one.' : ''}</p>}
                {m.jurisdictionConflict && <p className="small warn-text" style={{ margin: '10px 0 0' }}>This professional does not serve your country, so an engagement cannot be agreed.
                  {' '}<Link to="/app/find">Find professionals who serve you</Link></p>}
                {['DECLINED', 'CANCELLED', 'CLOSED'].includes(m.status) && !accepted && <div className="row card-actions" style={{ justifyContent: 'flex-start' }}>
                  <Link className="btn btn-secondary btn-sm" to={`/app/requests/new?pro=${m.professional.id}&from=${m.id}`}>Request again</Link></div>}
              </section>
          })}
          {!accepted && openOnes.length === 0 && !isDraft && <NextMatches req={req} asked={group.members.map((m) => m.professional.id)} />}
          {group.members.some((m) => m.proposal?.status === 'EXPIRED') && !accepted && <section className="card panel">
            <p style={{ margin: 0 }}>A proposal expired before you decided. You can <Link to={`/app/requests/new?${group.members.map((m) => `pro=${m.professional.id}`).join('&')}&from=${req.id}`}>
              request again with the same scope</Link>.</p></section>}
        </div>
        <aside>
          <SidePanel title="Your request">
            <dl className="facts">
              <dt>Objective</dt><dd>{req.objective}</dd>
              <dt>Engagement</dt><dd>{LABEL[req.engagementType]}</dd>
              <dt>Start</dt><dd>{fmtDate(req.desiredStartDate)} · {DURATION_LABEL[req.estimatedDuration]}</dd>
              <dt>Delivery</dt><dd>{LABEL[req.deliveryMode]}{req.location ? ` · ${req.location}` : ''}{req.workCountry ? ` (${req.workCountry})` : ''}</dd>
              <dt>Budget</dt><dd>{budgetText(req.budget)}</dd>
              <dt>NDA</dt><dd>{req.ndaRequired ? 'Required before proposal' : 'Not required'}</dd>
              {req.pricingPreferences.length > 0 && <><dt>Prefers</dt><dd>{req.pricingPreferences.map((p) => PRICING_PREFS.find(([v]) => v === p)?.[1]).join(' / ')}</dd></>}
              {req.paymentCadence && <><dt>Payments</dt><dd>{CADENCES.find(([v]) => v === req.paymentCadence)?.[1]}</dd></>}
              <dt>Organisation</dt><dd>{req.organizationName}</dd>
            </dl>
            {req.deliverables.length > 0 && <><h3 style={{ margin: '12px 0 4px' }}>Deliverables</h3>
              <ul className="why" style={{ margin: 0 }}>{req.deliverables.map((d) => <li key={d}>{d}</li>)}</ul></>}
            {req.dependencies.length > 0 && <p className="muted small" style={{ marginTop: 8 }}>
              Depends on: {req.dependencies.map((d) => DEPENDENCIES.find(([v]) => v === d)?.[1]).join(', ')}</p>}
            <SuccessCriteriaFacts criteria={req.successCriteria} />
            {req.details && <p className="small" style={{ whiteSpace: 'pre-wrap', marginTop: 12 }}>{req.details}</p>}
            {req.attachments.length > 0 && <AttachmentList files={req.attachments} url={(a) => attachmentUrl(req.id, a.sha256)} />}
          </SidePanel>
          <SidePanel title="After you accept">
            <ol className="side-steps">{[['Contract generated', 'From the accepted scope, milestones and price.'], ['Both parties sign', 'Terms are then locked.'],
              ['Fund the first milestone', 'Money is held in escrow until you accept the work.']].map(([t, d], i) => (
              <li key={t}><span className="n">{i + 1}</span><span><strong>{t}</strong><br /><span className="muted small">{d}</span></span></li>))}</ol>
          </SidePanel>
        </aside>
      </div>
    </>
  )
}

function CompareProposals({ proposals }: { proposals: Proposal[] }) {
  const live = proposals.filter((p) => p.status !== 'WITHDRAWN')
  const rows: [string, (p: Proposal) => React.ReactNode][] = [
    ['Trust light', (p) => <TrustLight tier={p.professional.tier} />],
    ['Price', (p) => <><strong>{formatMoney(p.total)}</strong>{p.feeQuote?.payer === 'BUYER' && <div className="small">{formatMoney(p.feeQuote.buyerTotal)} with the platform fee</div>}</>],
    ['Pricing model', (p) => LABEL[p.pricingModel] ?? p.pricingModel],
    ['Vs your budget', (p) => p.deltas.find((d) => d.field === 'price')?.status.toLowerCase() ?? '—'],
    ['Timeline', (p) => `${fmtDate(p.startDate)} – ${fmtDate(p.endDate)}`],
    ['Deliverables', (p) => p.deliverables.length],
    ['Milestones', (p) => p.milestones.length],
    ['Scope', (p) => (p.scopeAlignment === 'ADJUSTED' ? 'Adjusted' : 'As requested')],
    ['Valid until', (p) => fmtDate(p.validUntil)],
    ['Status', (p) => <span className={`badge ${PROPOSAL_STATUS[p.status].tone}`}>{PROPOSAL_STATUS[p.status].label}</span>],
  ]
  return (
    <section className="card panel">
      <div className="panel-head"><h2>Compare proposals</h2></div>
      <div className="compare-scroll"><table className="data compare-table">
        <thead><tr><th><span className="sr-only">Detail</span></th>{live.map((p) => <th key={p.id}>{p.professional.displayName}</th>)}</tr></thead>
        <tbody>{rows.map(([label, render]) => <tr key={label}><th scope="row">{label}</th>{live.map((p) => <td key={p.id}>{render(p)}</td>)}</tr>)}</tbody>
      </table></div>
    </section>
  )
}

/** Which open proposal fits the request best, and why, in plain words (a suggestion; the buyer decides). */
function bestMatch(proposals: Proposal[]): { id: string; reasons: string[] } | null {
  const open = proposals.filter((p) => ['SUBMITTED', 'UNDER_REVIEW'].includes(p.status) && !p.expired)
  if (open.length < 2) return null
  const tierRank = { A: 2, B: 1, C: 0 } as const
  const fit = (p: Proposal) => p.deltas.filter((d) => ['MATCH', 'WITHIN'].includes(d.status)).length
  const sameCurrency = new Set(open.map((p) => p.total.currency)).size === 1
  const ranked = [...open].sort((a, b) => fit(b) - fit(a) || tierRank[b.professional.tier] - tierRank[a.professional.tier]
    || (sameCurrency ? a.total.amountMinor - b.total.amountMinor : 0))
  const best = ranked[0]
  const reasons = [`Matches ${fit(best)} of ${best.deltas.length} of your terms`]
  if (open.every((p) => tierRank[best.professional.tier] >= tierRank[p.professional.tier])) reasons.push(`${lightName(best.professional.tier)} trust light`)
  if (sameCurrency && open.every((p) => best.total.amountMinor <= p.total.amountMinor)) reasons.push('Lowest price')
  return { id: best.id, reasons }
}

/** Governance signals on a proposal card: contract-ready, payment protection, audit record (and dispute resolution). */
function ReadinessIcons({ p }: { p: Proposal }) {
  const r = p.readiness
  if (!r) return null
  const items: [boolean, IconName, string, string][] = [
    [r.contractReady, 'contract', 'Contract-ready', r.contractReadyNote],
    [r.paymentProtection, 'lock', 'Payment protection', r.paymentProtectionNote],
    [r.auditRecord, 'clock', 'Audit record', r.auditRecordNote],
    [r.disputeResolution, 'shield', 'Dispute resolution', 'Zoikorum’s dispute process applies; disputed money stays frozen until it is resolved'],
  ]
  return <ul className="governance-strip" aria-label="Readiness" style={{ listStyle: 'none', margin: '10px 0', padding: 0 }}>{items.map(([ok, icon, label, note]) => (
    <li key={label} title={note} style={{ opacity: ok ? 1 : 0.6 }}><Icon name={ok ? icon : 'help'} /> {label}{ok ? '' : ' (not yet)'}
      <span className="sr-only">: {note}</span></li>))}</ul>
}

/** The professional's suggested scope changes, each accepted or rejected by the buyer. */
function ScopeChanges({ changes, decidable, busy, onDecide }: { changes: ScopeChange[]; decidable: boolean; busy: boolean
  onDecide?: (id: string, accept: boolean) => void }) {
  if (changes.length === 0) return null
  return <div className="revise-box"><strong className="small">Suggested scope changes</strong>
    <ul className="checklist" style={{ margin: '6px 0 0' }}>{changes.map((c) => <li key={c.id}>
      <span><strong>{SCOPE_CHANGE_LABEL[c.kind]}{c.target ? ` · ${c.target}` : ''}:</strong> {c.proposed}
        {c.reason && <><br /><span className="muted small">Why: {c.reason}</span></>}
        {c.note && <><br /><span className="muted small">Your note: {c.note}</span></>}</span>
      {c.status === 'PENDING' && decidable && onDecide ? <span className="row" style={{ flexWrap: 'nowrap' }}>
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onDecide(c.id, true)}>Accept</button>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onDecide(c.id, false)}>Reject</button></span>
        : <span className={`badge ${c.status === 'ACCEPTED' ? 'green' : c.status === 'PENDING' ? 'warn' : ''}`}>
          {c.status === 'ACCEPTED' ? 'Accepted' : c.status === 'PENDING' ? 'Waiting for decision' : 'Rejected'}</span>}
    </li>)}</ul></div>
}

function ProposalCard({ p, busy, canDecide, best, onAccept, onReject, onRevise, onDecideChange }: {
  p: Proposal; busy: boolean; canDecide: boolean; best: string[] | null; onAccept: () => void
  onReject: (reason: BuyerDeclineReason, note?: string) => void
  onRevise: (changes: { field: string; requested: string }[], note?: string) => void
  onDecideChange?: (changeId: string, accept: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [declining, setDeclining] = useState(false)
  const [declineReason, setDeclineReason] = useState<BuyerDeclineReason>('NOT_SELECTED')
  const [declineNote, setDeclineNote] = useState('')
  const [revising, setRevising] = useState(false)
  const [field, setField] = useState('price')
  const [text, setText] = useState('')
  const st = PROPOSAL_STATUS[p.status]
  const decidable = canDecide && ['SUBMITTED', 'UNDER_REVIEW'].includes(p.status) && !p.expired
  const pendingChanges = (p.scopeChanges ?? []).filter((c) => c.status === 'PENDING').length
  return (
    <section className="card panel proposal-card">
      <div className="name-row"><Avatar name={p.professional.displayName} photoUrl={p.professional.photoUrl} size={44} />
        <span><strong>{p.professional.displayName}</strong> <TrustLight tier={p.professional.tier} /><br /><span className="muted small">{p.professional.headline}</span></span>
        <span style={{ marginLeft: 'auto', textAlign: 'right' }}><strong className="big-price">{formatMoney(p.total)}</strong><br />
          {p.feeQuote && <><span className="small">{p.feeQuote.payer === 'BUYER' ? `+ ${formatMoney(p.feeQuote.fee)} platform fee = ${formatMoney(p.feeQuote.buyerTotal)}` : 'No platform fee on top'} · {p.feeQuote.reference}</span><br /></>}
          <span className={`badge ${st.tone}`}>{st.label}</span></span></div>
      {best && <p className="best-match" title={best.join(' · ')}><span className="badge green">Best match</span>
        <span className="small">Why this proposal matches: {best.join(' · ')}</span></p>}
      <ReadinessIcons p={p} />
      <p style={{ margin: '14px 0 10px' }}>{p.summary}</p>
      <ScopeChanges changes={p.scopeChanges ?? []} decidable={decidable} busy={busy} onDecide={onDecideChange} />
      <div className="delta-row">{p.deltas.map((d) => (
        <span key={d.field} className={`delta ${['MATCH', 'WITHIN'].includes(d.status) ? 'ok' : 'diff'}`} title={`You asked: ${d.requested}`}>
          {d.label}: <strong>{d.proposed}</strong></span>))}</div>
      <div className="small"><strong>Deliverables:</strong> {p.deliverables.slice(0, 3).map((d) => d.title).join(' · ')}{p.deliverables.length > 3 ? ` +${p.deliverables.length - 3} more` : ''}</div>
      {open && <div className="proposal-detail">
        <table className="data"><thead><tr><th>#</th><th>Milestone</th><th>Delivers</th><th>Due</th><th>Amount</th></tr></thead>
          <tbody>{p.milestones.map((m, i) => <tr key={i}><td>{i + 1}</td><td><strong>{m.title}</strong>{m.description && <div className="muted small">{m.description}</div>}</td>
            <td className="small">{m.deliverableKeys.map((k) => p.deliverables.find((d) => d.key === k)?.title ?? k).join(', ')}</td>
            <td className="small">{fmtDate(m.dueDate)}</td><td>{formatMoney({ amountMinor: m.amountMinor, currency: p.currency })}</td></tr>)}</tbody></table>
        <h3 style={{ marginTop: 16 }}>Acceptance criteria</h3>
        <ul className="why">{p.deliverables.map((d) => <li key={d.key}><strong>{d.title}:</strong> {d.acceptanceCriteria}</li>)}</ul>
        {p.scopeNotes && <><h3>Scope notes</h3><p className="small">{p.scopeNotes}</p></>}
        <SuccessCriteriaFacts criteria={p.successCriteria} />
        <div className="row" style={{ alignItems: 'flex-start' }}>
          {p.assumptions.length > 0 && <div style={{ flex: 1 }}><h3>Assumptions</h3><ul className="why">{p.assumptions.map((a) => <li key={a}>{a}</li>)}</ul></div>}
          {p.exclusions.length > 0 && <div style={{ flex: 1 }}><h3>Exclusions</h3><ul className="why">{p.exclusions.map((a) => <li key={a}>{a}</li>)}</ul></div>}
        </div>
        {(p.attachments ?? []).length > 0 && <><h3>Attachments</h3>
          <AttachmentList files={p.attachments ?? []} url={(a) => proposalFileUrl(p.id, a.sha256)} /></>}
        {p.revisionRequests.length > 0 && <p className="muted small">You requested {p.revisionRequests.length} revision{p.revisionRequests.length > 1 ? 's' : ''}; this is the latest version.</p>}
      </div>}
      {revising && <div className="revise-box">
        <div className="row">
          <label className="filter-box"><span>What should change?</span><select value={field} onChange={(e) => setField(e.target.value)}>
            {['price', 'timeline', 'scope', 'deliverables', 'milestones', 'assumptions', 'exclusions', 'other'].map((x) => <option key={x} value={x}>{x[0].toUpperCase() + x.slice(1)}</option>)}</select></label>
          <label className="filter-box grow"><span>Your request</span><input value={text} maxLength={500} onChange={(e) => setText(e.target.value)} placeholder="e.g. Can milestone 2 finish a week earlier?" /></label>
        </div>
        <div className="row" style={{ marginTop: 8 }}><button className="btn btn-primary btn-sm" disabled={busy || text.trim().length < 2}
          onClick={() => { onRevise([{ field, requested: text.trim() }]); setRevising(false); setText('') }}>Send revision request</button>
          <button className="btn btn-ghost btn-sm" onClick={() => setRevising(false)}>Cancel</button></div>
      </div>}
      {declining && <div className="revise-box">
        <div className="row">
          <label className="filter-box"><span>Why are you declining?</span><select value={declineReason} onChange={(e) => setDeclineReason(e.target.value as BuyerDeclineReason)}>
            {BUYER_DECLINE_REASONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label className="filter-box grow"><span>Note for the professional (optional, private)</span>
            <input value={declineNote} maxLength={500} onChange={(e) => setDeclineNote(e.target.value)} /></label>
        </div>
        <div className="row" style={{ marginTop: 8 }}><button className="btn btn-danger btn-sm" disabled={busy}
          onClick={() => { onReject(declineReason, declineNote.trim() || undefined); setDeclining(false) }}>Decline proposal</button>
          <button className="btn btn-ghost btn-sm" onClick={() => setDeclining(false)}>Cancel</button></div>
      </div>}
      <div className="row card-actions">
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'View details'}</button>
        <Link className="btn btn-ghost btn-sm" to={`/app/messages?contextType=PROPOSAL_REQUEST&contextId=${p.requestId}`}><Icon name="message" /> Ask a question</Link>
        {decidable && <>
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setRevising(true)}>Request revision</button>
          <button className="btn btn-ghost btn-sm danger-text" disabled={busy} onClick={() => setDeclining(true)}>Decline</button>
          <button className="btn btn-primary" disabled={busy || pendingChanges > 0} title={pendingChanges ? 'Accept or reject each suggested scope change first' : undefined}
            onClick={onAccept}>Accept proposal</button>
        </>}
        {p.expired && <span className="muted small">This proposal expired on {fmtDate(p.validUntil)}.</span>}
      </div>
    </section>
  )
}


/** Nobody on this request can take it on: suggest up to three similar professionals who were not asked yet and who serve the
 *  buyer's country, and send them the same brief in one step (the request form opens prefilled from this request). */
function NextMatches({ req, asked }: { req: ProposalRequest; asked: string[] }) {
  const [matches, setMatches] = useState<SearchResult[] | null>(null)
  const askedKey = asked.join(',')  // a stable dependency: the list itself is rebuilt on every render
  useEffect(() => {
    let live = true
    const already = new Set(askedKey.split(','))
    Promise.all([searchApi.professionals({ spec: req.specialization ?? '', limit: '12' }), orgApi.get(req.organizationId)])
      .then(([found, org]) => {
        const serves = (r: SearchResult) => r.servedJurisdictions.length === 0 || r.servedJurisdictions.includes(org.country)
        if (live) setMatches(found.items.filter((r) => !already.has(r.professionalId) && serves(r)).slice(0, 3))
      })
      .catch(() => { if (live) setMatches([]) })
    return () => { live = false }
  }, [req.specialization, req.organizationId, askedKey])
  if (matches === null) return null
  return (
    <section className="card panel">
      <h2 style={{ marginTop: 0 }}>Try other professionals</h2>
      {matches.length === 0
        ? <p className="muted" style={{ margin: 0 }}>None of the professionals you asked can take this on. <Link to="/app/find">Find other professionals</Link> and send them the same request.</p>
        : <>
          <p className="muted small" style={{ marginTop: 0 }}>None of the professionals you asked can take this on. These ones offer the same expertise and serve your country:</p>
          <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px' }}>{matches.map((r) => (
            <li key={r.professionalId} className="name-row" style={{ marginBottom: 8 }}><Avatar name={r.displayName} photoUrl={r.photoUrl} size={36} />
              <span><Link to={`/professionals/${r.professionalId}`}><strong>{r.displayName}</strong></Link> <TrustLight tier={r.tier} /><br />
                <span className="muted small">{r.headline}</span></span></li>))}</ul>
          <Link className="btn btn-primary" to={`/app/requests/new?${matches.map((r) => `pro=${r.professionalId}`).join('&')}&from=${req.id}`}>
            Send this request to {matches.length === 1 ? 'them' : `these ${matches.length}`}</Link>
        </>}
    </section>
  )
}
