import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ApiError } from '../api/client'
import { firmApi, formatMoney, type Firm } from '../api/orgs'
import {
  AVAILABILITY, CREDENTIAL_TYPES, CURRENCIES, DELIVERY_MODES, ENGAGEMENT_TYPES, EXPERIENCE_BANDS, LABEL, PRICING_MODELS,
  RATE_UNIT_LABEL, RATE_UNITS, proApi, taxonomyApi, toMajor,
  type Availability, type Credential, type Offering, type Profile, type Readiness, type TaxonomyCategory,
} from '../api/professional'
import { toMinor } from '../lib/currencies'
import { CONTRACT_STATUS, contractApi, type Contract } from '../api/contracts'
import { paymentsApi, type Earnings } from '../api/escrow'
import { budgetText, DECLINE_REASONS, proposalApi, requestStatus, type DeclineReason, type ProposalRequest } from '../api/proposals'
import { DIMENSION_VALUE, DIMENSIONS, trustApi, verificationApi, type EvidenceType, type Trust, type VerificationCase } from '../api/verification'
import { useAuth } from '../auth/AuthContext'
import { ActionList, Avatar, DataFreshness, greeting, Icon, Kpi, type Action } from '../components/dashboard'
import { dashboardApi, moneyOf, type DashboardSummary } from '../api/dashboards'
import { disputeApi, type Dispute } from '../api/disputes'
import { disputeActions, payoutActions, professionalRequestActions, urgentCount } from '../lib/dashboardActions'
import { deadlineOf, deadlineText, engagementMoney, isDisputed } from '../lib/dashboardRows'
import { DecisionDialog } from '../components/DecisionDialog'
import { AvailabilityPanel, EarningsPanel, OpportunitiesPanel, RecentMessages } from '../components/ProfessionalPanels'
import { HoursSlider } from '../components/HoursSlider'
import { CantFindSpecialization } from '../components/CantFindSpecialization'
import { DraftSaved, ResumeDraft } from '../components/ResumeDraft'
import { clearDraft, readDraft, useAutosave } from '../lib/autosave'
import { ErrorAlert, Field, Loading, useDialog } from '../components/ui'
import { toUpload } from '../api/files'
import { CHECK_INFO, cropRect, nextTier, readability, specDescription } from '../lib/onboarding'
import { AccountAlerts } from './Dashboards'
import { ResendConfirmation } from '../components/ResendConfirmation'
import { formatCurrencies } from '../lib/money'
import { COUNTRIES } from './Join'
import { TrustLight } from '../components/TrustLight'
import { lightName, trustLight } from '../lib/trustLight'
import { keepText, textError, type TextKind } from '../lib/validation'

// eslint-disable-next-line react-refresh/only-export-components
export function useMyProfile() {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const reload = useCallback(async () => {
    try {
      setProfile(await proApi.me())
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PROFILE_NOT_FOUND') setProfile(null)
      else setError(err)
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { reload() }, [reload])
  return { profile, setProfile, loading, error }
}

const COUNTRY_NAME = Object.fromEntries(COUNTRIES)
// eslint-disable-next-line react-refresh/only-export-components
export const countryName = (code: string) => COUNTRY_NAME[code] ?? code

export function ProfileStatusBadge({ status }: { status: string }) {
  const cls = status === 'PUBLISHED' ? 'green' : status === 'SUSPENDED' ? 'warn' : ''
  return <span className={`badge ${cls}`}>{LABEL[status] ?? status}</span>
}

/** Multi-select as a grid of checkbox tiles. */
function Choices<T extends string>({ name, options, value, onChange, label = (o) => LABEL[o] ?? o, disabled }: {
  name: string
  options: readonly T[]
  value: T[]
  onChange: (v: T[]) => void
  label?: (o: T) => ReactNode
  disabled?: (o: T) => boolean
}) {
  return (
    <div className="role-grid" role="group" aria-label={name}>
      {options.map((o) => (
        <label key={o} className="role-option">
          <input type="checkbox" checked={value.includes(o)} disabled={!value.includes(o) && disabled?.(o)}
            onChange={(e) => onChange(e.target.checked ? [...value, o] : value.filter((v) => v !== o))} />
          <span>{label(o)}</span>
        </label>
      ))}
    </div>
  )
}

// ---- Create ------------------------------------------------------------------

const TRACKS = [
  { key: 'independent', title: 'Independent professional', points: ['You contract with buyers in your own name', 'Payments are released to your own payout account', 'You set your own services, prices and availability'] },
  { key: 'firm', title: 'Member of a firm', points: ['Buyers see the firm on your profile', 'Firm verification adds to your own checks', 'Needs an invitation from the firm first'] },
] as const

/** "Learn the difference" between practising independently and under a firm. */
function TrackDifference({ onClose }: { onClose: () => void }) {
  const dialog = useDialog(onClose)
  return (
    <div ref={dialog} className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="track-title" onClick={onClose}>
      <div className="card modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h2 id="track-title">Independent or with a firm?</h2><button className="icon-btn" aria-label="Close" onClick={onClose}>×</button></div>
        <table className="data small">
          <thead><tr><th /><th>Independent</th><th>With a firm</th></tr></thead>
          <tbody>
            <tr><td>Who signs the contract</td><td>You</td><td>You, shown as practising with the firm</td></tr>
            <tr><td>Verification</td><td>Your own checks decide your trust light</td><td>Your own checks, plus the firm's registration and insurance</td></tr>
            <tr><td>Payments</td><td>To your payout account</td><td>To your payout account; the firm sees its members' engagements</td></tr>
            <tr><td>How to start</td><td>Right away</td><td>Accept the firm's invitation first</td></tr>
          </tbody>
        </table>
        <p className="muted small">You can change this later from your profile: joining a firm links your profile, leaving it unlinks it.</p>
        <button className="btn btn-primary" onClick={onClose}>Got it</button>
      </div>
    </div>
  )
}

function CreateProfile({ onCreated }: { onCreated: (p: Profile) => void }) {
  const [firms, setFirms] = useState<Firm[]>([])
  const [firmId, setFirmId] = useState('')
  const [track, setTrack] = useState<'independent' | 'firm'>('independent')
  const [explain, setExplain] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => { firmApi.mine().then(setFirms).catch(() => {}) }, [])

  async function create() {
    setBusy(true)
    setError(null)
    try {
      onCreated(await proApi.create({ firmId: firmId || null }))
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card panel" style={{ maxWidth: 640 }}>
      <h2>Create your professional profile</h2>
      <p className="muted">
        Your profile is how buyers find you. It stays private until you publish it, and you can publish as soon as the
        basics are in place. Verification comes next and unlocks proposals and contracts.
      </p>
      <ErrorAlert error={error} />
      <div className="track-cards" role="radiogroup" aria-label="How you practise">
        {TRACKS.map((t) => {
          const unavailable = t.key === 'firm' && firms.length === 0
          return (
            <button key={t.key} type="button" role="radio" className="track-card" aria-checked={track === t.key} disabled={unavailable}
              onClick={() => { setTrack(t.key); setFirmId(t.key === 'firm' ? firms[0]?.id ?? '' : '') }}>
              <strong>{t.title}</strong>
              <ul>{t.points.map((pt) => <li key={pt}>{pt}</li>)}</ul>
              {unavailable && <span className="muted small">No firm invitation yet</span>}
            </button>
          )
        })}
      </div>
      <button type="button" className="link-btn small" style={{ padding: 0, marginBottom: 12 }} onClick={() => setExplain(true)}>Learn the difference</button>
      {explain && <TrackDifference onClose={() => setExplain(false)} />}
      {track === 'firm' && firms.length > 0 && (
        <Field label="Practise as" id="pro-firm" hint="Firm members can offer services under their firm.">
          <select id="pro-firm" className="input" value={firmId} onChange={(e) => setFirmId(e.target.value)}>
            {firms.map((f) => <option key={f.id} value={f.id}>A member of {f.tradingName || f.legalName}</option>)}
          </select>
        </Field>
      )}
      <button className="btn btn-primary" disabled={busy} onClick={create}>{busy ? 'Creating…' : 'Start my profile'}</button>
    </section>
  )
}

// ---- Dashboard ---------------------------------------------------------------

// Where each readiness item is fixed.
const FIX_AT: Record<string, string> = {
  email: '/app/account', basics: '/app/professional/profile?step=basics', photo: '/app/professional/profile?step=basics', bio: '/app/professional/profile?step=basics', copy: '/app/professional/profile?step=basics',
  specializations: '/app/professional/profile?step=specializations', engagement: '/app/professional/profile?step=engagement',
  pricing: '/app/professional/profile?step=engagement', jurisdictions: '/app/professional/profile?step=jurisdictions',
  availability: '/app/professional/profile?step=engagement', credentials: '/app/professional/profile?step=credentials',
  offering: '/app/professional/offerings',
}

function ReadinessList({ readiness }: { readiness: Readiness }) {
  return (
    <ul className="checklist">
      {readiness.items.map((i) => (
        <li key={i.key}>
          <span>{i.done ? i.label : <Link to={FIX_AT[i.key]}>{i.label}</Link>}</span>
          {i.done ? <span className="badge green">Done</span>
            : i.required ? <span className="badge warn">Required</span> : <span className="badge">Recommended</span>}
        </li>
      ))}
    </ul>
  )
}

export function ProfessionalDashboard() {
  const { profile, setProfile, loading, error } = useMyProfile()
  const { user } = useAuth()
  const [readiness, setReadiness] = useState<Readiness | null>(null)
  const [offerings, setOfferings] = useState<Offering[]>([])
  const [trust, setTrust] = useState<Trust | null>(null)
  const [cases, setCases] = useState<VerificationCase[]>([])
  const [requests, setRequests] = useState<ProposalRequest[]>([])
  const [contracts, setContracts] = useState<Contract[]>([])
  const [earnings, setEarnings] = useState<Earnings | null>(null)
  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [disputes, setDisputes] = useState<Dispute[]>([])
  const [actionError, setActionError] = useState<unknown>(null)
  const [now] = useState(() => Date.now())  // read the clock once, not on every render

  const [declining, setDeclining] = useState<ProposalRequest | null>(null)
  const arrivedNotice = (useLocation().state as { notice?: string } | null)?.notice ?? null
  const [notice, setNotice] = useState<string | null>(arrivedNotice)
  const [listsLoading, setListsLoading] = useState(true)
  const profileId = profile?.id

  // Every module loads at once (Doherty threshold): the page never waits on its slowest call.
  const load = useCallback(async () => {
    if (!profileId) return
    await Promise.all([
      proApi.readiness().then(setReadiness), proApi.offerings().then(setOfferings), trustApi.get(profileId).then(setTrust),
      verificationApi.forSubject('PROFESSIONAL', profileId).then(setCases),
      proposalApi.list('professional').catch(() => []).then(setRequests),
      contractApi.list('professional').catch(() => []).then(setContracts),
      paymentsApi.earnings().catch(() => null).then(setEarnings),
      dashboardApi.professional().catch(() => null).then(setSummary),
      disputeApi.list('professional').catch(() => []).then(setDisputes),
    ].map((p) => p.catch(() => {})))
    setListsLoading(false)
  }, [profileId])
  useEffect(() => { load() }, [load])

  if (loading || !user) return <Loading />

  async function run(action: () => Promise<unknown>) {
    setActionError(null)
    try { await action(); await load() } catch (err) { setActionError(err) }
  }
  const duplicate = (o: Offering) => run(() => proApi.createOffering({
    title: `${o.title} (copy)`.slice(0, 150), specialization: o.specialization, summary: o.summary ?? undefined,
    deliverables: o.deliverables, engagementTypes: o.engagementTypes, pricingModel: o.pricingModel,
    startingPrice: o.startingPrice, typicalDuration: o.typicalDuration ?? undefined,
  }))

  async function decline(reason: DeclineReason | null, note: string | undefined) {
    if (!declining) return
    const q = declining
    await run(async () => {
      await proposalApi.decline(q.id, reason ?? 'OTHER', note)
      setNotice(`You declined “${q.service}”. ${q.organizationName ?? 'The buyer'} has been told, without your private note.`)
    })
    setDeclining(null)
  }

  const monthPaid = earnings ? formatCurrencies(earnings.monthlySettledByCurrency) : '—'
  const pendingRelease = summary ? formatCurrencies(moneyOf(summary.pendingReleaseMinor))
    : formatCurrencies(contracts.flatMap((k) => engagementMoney(k).held))
  const soon = now + 30 * 86400_000
  const soon14 = now + 14 * 86400_000
  const expiring = cases.filter((c) => c.status === 'VERIFIED' && c.expiresAt && new Date(c.expiresAt).getTime() < soon)
  // Disputes and payout problems lead the queue (Professional Dashboard s.18: no dead ends).
  const actions: Action[] = [...disputeActions(disputes), ...payoutActions(earnings?.payouts ?? []),
    ...professionalRequestActions(requests, now).filter((a) => a.priority === 'High')]
  const newRequests = requests.filter((r) => r.status === 'OPEN')
  for (const k of contracts.filter((k) => k.canSign)) {
    actions.push({ title: `Countersign the contract: ${k.title}`, detail: `${k.reference} · the buyer has signed`, priority: 'High',
      to: `/app/professional/engagements/${k.id}`, icon: 'contract' })
  }
  for (const k of contracts) {
    for (const m of k.milestones.filter((m) => m.status === 'IN_PROGRESS' || m.status === 'REVISION_REQUESTED')) {
      actions.push({ title: `${m.status === 'IN_PROGRESS' ? 'Deliver' : 'Revise'} M${m.sequence}: ${m.title}`, detail: k.title, priority: 'High',
        to: `/app/professional/engagements/${k.id}`, icon: 'check' })
    }
  }
  const revisions = requests.filter((r) => r.proposal?.status === 'REVISION_REQUESTED')
  for (const q of revisions) {
    actions.push({ title: `Revise your proposal: ${q.service}`, detail: `${q.organizationName ?? 'The buyer'} asked for changes`,
      priority: 'High', to: `/app/professional/requests/${q.id}`, icon: 'proposal' })
  }
  for (const q of newRequests.slice(0, 3)) {
    actions.push({ title: `Respond to ${q.organizationName ?? 'a buyer'}`, detail: `${q.service} · start ${q.desiredStartDate}`,
      priority: 'High', to: `/app/professional/requests/${q.id}`, icon: 'proposal' })
  }
  for (const c of cases.filter((c) => c.status === 'NEEDS_INFO')) {
    actions.push({ title: `More information needed: ${c.label}`, detail: c.publicReason ?? 'See the reviewer\'s note',
      priority: 'High', to: '/app/professional/verification', icon: 'shield' })
  }
  for (const c of expiring) {
    actions.push({ title: `${c.label} expires soon`, detail: `Valid until ${new Date(c.expiresAt!).toLocaleDateString()}: renew to keep your trust light`,
      priority: 'High', to: '/app/professional/verification', icon: 'clock' })
  }
  for (const i of readiness?.items.filter((i) => i.required && !i.done && i.key !== 'email') ?? []) {
    actions.push({ title: i.label, detail: 'Required before you can publish', priority: 'High', to: FIX_AT[i.key], icon: 'user' })
  }
  if (profile && readiness?.canPublish && profile.status !== 'PUBLISHED' && profile.status !== 'SUSPENDED') {
    actions.push({ title: 'Publish your profile', detail: 'Everything required is done', priority: 'Medium',
      to: '/app/professional/profile?step=publish', icon: 'check' })
  }
  if (trust?.dimensions.identity === 'NONE') {
    actions.push({ title: 'Verify your identity', detail: 'Reach an Amber trust light to respond to requests', priority: 'Medium',
      to: '/app/professional/verification', icon: 'shield' })
  }
  actions.push(...professionalRequestActions(requests, now).filter((a) => a.priority !== 'High'))  // waiting on the buyer: low, last
  for (const i of readiness?.items.filter((i) => !i.required && !i.done) ?? []) {
    actions.push({ title: i.label, detail: 'Recommended: makes your profile stronger', priority: 'Low', to: FIX_AT[i.key], icon: 'star' })
  }

  return (
    <>
      <div className="home-head">
        <div>
          <h1>{greeting(user.displayName)}</h1>
          <p className="muted" style={{ margin: 0 }}>What do you need to act on right now?</p>
        </div>
        {profile && (
          <div className="row">
            <Link className="btn btn-secondary" to={`/professionals/${profile.id}`}><Icon name="user" /> View public profile</Link>
            <Link className="btn btn-primary" to="/app/professional/offerings?new=1">+ New offering</Link>
          </div>
        )}
      </div>
      <AccountAlerts />
      <ErrorAlert error={error ?? actionError} />
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      {declining && (
        <DecisionDialog<DeclineReason> title="Decline this request?" confirmLabel="Decline request" danger reasons={DECLINE_REASONS}
          onConfirm={decline} onCancel={() => setDeclining(null)}>
          <p>{declining.organizationName ?? 'The buyer'} is told you won't send a proposal for “{declining.service}”. This cannot be undone.</p>
          <p className="small">Declining is never held against you: the reason helps us send you better-matched requests.</p>
        </DecisionDialog>
      )}
      {!profile ? <CreateProfile onCreated={setProfile} /> : (
        <>
          {/* Summary cards (max 6) */}
          <div className="kpi-row six">
            <Link to="/app/professional/engagements"><Kpi icon="contract" tone="blue" label="Active Engagements" value={contracts.filter((k) => k.status === 'ACTIVE').length} note="Contracts in progress" /></Link>
            <Link to="/app/professional/requests"><Kpi icon="proposal" tone="violet" label="New Requests" value={summary?.newRequests ?? newRequests.length} note="From buyers" /></Link>
            <a href="#actions"><Kpi icon="bell" tone="amber" label="Pending Actions" value={urgentCount(actions)} note={urgentCount(actions) ? 'Needs your attention' : 'All caught up'} /></a>
            <Link to="/app/professional/engagements"><Kpi icon="clock" tone="teal" label="Upcoming Milestones" value={contracts.filter((k) => k.status === 'ACTIVE')
              .flatMap((k) => k.milestones).filter((m) => ['IN_PROGRESS', 'REVISION_REQUESTED'].includes(m.status)
                && !!m.dueDate && new Date(`${m.dueDate}T00:00:00`).getTime() <= soon14).length}
              note="Open, due in the next 14 days" /></Link>
            <Link to="/app/professional/earnings"><Kpi icon="check" tone="green" label="Earnings This Month (UTC)" value={monthPaid}
              note={summary && moneyOf(summary.pendingReleaseMinor).length ? `Paid out, after fees · ${formatCurrencies(moneyOf(summary.pendingReleaseMinor))} held in escrow for you`
                : 'Paid out, after fees'} /></Link>
            <a href="#verification"><Kpi icon="shield" tone={trust?.tier === 'C' ? 'amber' : 'green'} label="Verification Status"
              value={trust ? `${lightName(trust.tier)} light` : '—'} note={trust ? trustLight(trust.tier).label : 'Loading…'} /></a>
          </div>
          <DataFreshness at={summary?.lastEventAt} />

          <div className="home-grid">
            <div>
              <section className="card panel">
                <div className="panel-head"><h2>Service Offerings</h2><Link className="small" to="/app/professional/offerings">Manage</Link></div>
                {offerings.length === 0 ? (
                  <p className="muted small" style={{ margin: 0 }}>No offerings yet. <Link to="/app/professional/offerings">Create a structured service</Link> buyers can request.</p>
                ) : (
                  <div className="offering-grid compact">
                    {offerings.map((o) => (
                      <article key={o.id} className="offering card">
                        <div className="offering-top"><h3>{o.title}</h3>
                          <span className={`badge ${o.status === 'ACTIVE' ? 'green' : o.status === 'PAUSED' ? 'warn' : ''}`}>{LABEL[o.status]}</span></div>
                        <div className="muted small">{o.specializationName ?? o.specialization} · {o.engagementTypes.map((t) => LABEL[t]).join(', ')}</div>
                        <div className="price">{priceText(o)}{o.typicalDuration && <span className="muted small"> · {o.typicalDuration}</span>}</div>
                        <div className="muted small">Availability: {LABEL[profile.availability] ?? profile.availability}</div>
                        <div className="row" style={{ marginTop: 'auto' }}>
                          <Link className="btn btn-secondary btn-sm" to={`/app/professional/offerings?edit=${o.id}`}>View / Edit</Link>
                          {o.status === 'ACTIVE'
                            ? <button className="btn btn-ghost btn-sm" onClick={() => run(() => proApi.pauseOffering(o.id))}>Pause</button>
                            : <button className="btn btn-ghost btn-sm" onClick={() => run(() => proApi.activateOffering(o.id))}>Activate</button>}
                          <button className="btn btn-ghost btn-sm" onClick={() => duplicate(o)}>Duplicate</button>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </section>

              <section className="card panel" id="requests">
                <div className="panel-head"><h2>Incoming Requests &amp; Proposals</h2><Link className="small" to="/app/professional/requests">View all</Link></div>
                {listsLoading ? <Loading lines={3} /> : <table className="data">
                  <thead><tr><th>Buyer</th><th>Service</th><th>Type</th><th>Budget</th><th>Deadline</th><th>Actions</th></tr></thead>
                  <tbody>{requests.length === 0 ? <tr><td colSpan={6} className="empty-row">
                    <strong>No requests yet.</strong> Buyers find you in search and send requests; they appear here, ready to respond to.
                    {trust?.tier === 'C' && ' An Amber trust light (identity verified) is needed to send a proposal.'}
                  </td></tr> : requests.slice(0, 5).map((q) => {
                    const due = deadlineText(deadlineOf(q), now)
                    return (
                    <tr key={q.id}>
                      <td><strong>{q.organizationName ?? q.buyerName}</strong></td>
                      <td className="small">{q.service}<div className="muted small">Start {q.desiredStartDate}</div></td>
                      <td className="small">{LABEL[q.engagementType]}</td>
                      <td className="small">{budgetText(q.budget)}</td>
                      <td className="small" title="Answer by then">{due.tone ? <span className={`badge ${due.tone}`}>{due.text}</span> : due.text}</td>
                      <td>{q.status === 'OPEN' || q.proposal?.status === 'REVISION_REQUESTED'
                        ? <span className="row" style={{ flexWrap: 'nowrap', gap: 4 }}>
                          <Link className="btn btn-ghost btn-sm" to={`/app/professional/requests/${q.id}`}>View</Link>
                          <Link className="btn btn-primary btn-sm" to={`/app/professional/requests/${q.id}`}>{q.status === 'OPEN' ? 'Respond' : 'Revise'}</Link>
                          {q.status === 'OPEN' && !q.proposal && <button className="btn btn-ghost btn-sm danger-text" onClick={() => setDeclining(q)}>Decline</button>}
                        </span>
                        : <span className={`badge ${requestStatus(q).tone}`}>{requestStatus(q).label}</span>}</td>
                    </tr>)
                  })}</tbody>
                </table>}
              </section>

              <section className="card panel" id="engagements">
                <div className="panel-head"><h2>Engagements</h2><Link className="small" to="/app/professional/engagements">View all</Link></div>
                {listsLoading ? <Loading lines={3} /> : <table className="data">
                  <thead><tr><th>Buyer</th><th>Service</th><th>Status</th><th>Milestone</th><th>Payment</th><th>Next action</th></tr></thead>
                  <tbody>{contracts.length === 0 ? <tr><td colSpan={6} className="empty-row">
                    <strong>No engagements yet.</strong> When a buyer accepts your proposal, the contract appears here for signing.
                  </td></tr> : contracts.slice(0, 5).map((k) => {
                    const done = k.milestones.filter((m) => m.status === 'ACCEPTED').length
                    const pct = k.milestones.length ? Math.round((done / k.milestones.length) * 100) : 0
                    return (
                    <tr key={k.id}>
                      <td className="small">{k.parties.find((p) => p.role === 'BUYER')?.name}</td>
                      <td><Link to={`/app/professional/engagements/${k.id}`}><strong>{k.title}</strong></Link></td>
                      <td>{isDisputed(k) ? <span className="badge red">Disputed</span>
                        : <span className={`badge ${CONTRACT_STATUS[k.status].tone}`}>{CONTRACT_STATUS[k.status].label}</span>}</td>
                      <td className="small" title={`${done} of ${k.milestones.length} milestones accepted`}>
                        <div className="bar" aria-hidden><span style={{ width: `${pct}%` }} /></div>{done}/{k.milestones.length}</td>
                      <td className="small">{engagementMoney(k).text}<div className="muted small">of {formatMoney(k.total)}</div></td>
                      <td className="small">{k.canSign ? <Link className="btn btn-primary btn-sm" to={`/app/professional/engagements/${k.id}`}>Countersign</Link> : k.nextAction}</td>
                    </tr>)
                  })}</tbody>
                </table>}
              </section>

              <EarningsPanel earnings={earnings} contracts={contracts} pendingRelease={pendingRelease} />
            </div>

            <aside>
              <section className="card panel attention" id="actions">
                <div className="panel-head"><h2>Pending Actions</h2></div>
                {listsLoading ? <Loading lines={2} /> : <ActionList actions={actions} empty="You're all set. New requests from buyers will appear here." />}
              </section>
              <AvailabilityPanel profile={profile} active={contracts.filter((k) => k.status === 'ACTIVE').length} onSaved={setProfile} />
              {trust && (
                <section className="card panel" id="verification">
                  <div className="panel-head"><h2>Verification &amp; Trust</h2>
                    <TrustLight tier={trust.tier} /></div>
                  <ul className="checklist">
                    {DIMENSIONS.map((d) => {
                      const v = DIMENSION_VALUE[trust.dimensions[d.key]] ?? { label: 'Not verified', good: false }
                      return <li key={d.key}><span>{d.label}</span><span className={`badge ${v.good ? 'green' : ''}`}>{v.label}</span></li>
                    })}
                  </ul>
                  {expiring.length > 0 && (
                    <div className="alert alert-warn" style={{ margin: '10px 0 0' }}>
                      {expiring.map((c) => <div key={c.id}>{c.label} expires {new Date(c.expiresAt!).toLocaleDateString()}</div>)}
                    </div>
                  )}
                  <Link className="btn btn-secondary btn-sm" style={{ marginTop: 12 }} to="/app/professional/verification">Complete verification →</Link>
                </section>
              )}
              <RecentMessages />
              <OpportunitiesPanel />
            </aside>
          </div>
        </>
      )}
    </>
  )
}

// ---- Profile setup (step by step) ----------------------------------------------

const STEPS = [
  { key: 'basics', label: 'Basics', why: 'Buyers decide in seconds from your name, role title and photo. Your legal name stays private and is only matched against your ID.' },
  { key: 'specializations', label: 'Services', why: 'Search and buyer policies work from these. Some need a validated credential or a Green trust light before you can take the work.' },
  { key: 'engagement', label: 'Pricing & availability', why: 'Buyers filter by engagement type, delivery, price and availability. Rates are a guide only; the price is agreed in each proposal. At your limit, buyers see “At capacity” instead of waiting on you.' },
  { key: 'verification', label: 'Verification', why: 'Verified identity (Amber light) is needed to send proposals; full verification (Green light) for regulated work and many enterprise buyers.' },
  { key: 'credentials', label: 'Credentials', why: 'Credentials are checked with the issuing body before they show as validated. Buyers and their policies rely on them.' },
  { key: 'jurisdictions', label: 'Jurisdictions', why: 'Engagements can only be agreed where you serve clients and, for regulated work, where you are licensed.' },
  { key: 'publish', label: 'Review & publish', why: 'You confirm the profile is accurate before buyers can find it. You can unpublish at any time.' },
] as const
type StepKey = (typeof STEPS)[number]['key']

interface StepProps {
  profile: Profile
  onSaved: (p: Profile) => void
  next: () => void
}

/** Autosave for a step (Onboarding s.20/s.22): kept in this browser while unsaved, offered back on return. */
function useStepDraft<T>(name: string, value: T, restore: (v: T) => void) {
  const { user } = useAuth()
  const key = user ? `${user.id}.profile.${name}` : null
  const [initial] = useState(() => JSON.stringify(value))
  const dirty = JSON.stringify(value) !== initial
  const savedAt = useAutosave(key, value, dirty)
  const [pending, setPending] = useState(() => readDraft<T>(key))
  const banner = pending && !dirty && JSON.stringify(pending.value) !== initial
    ? <ResumeDraft savedAt={pending.savedAt} onResume={() => { restore(pending.value); setPending(null) }} onDiscard={() => { clearDraft(key); setPending(null) }} />
    : null
  return { banner, saved: <div style={{ textAlign: 'right', minHeight: 18 }}><DraftSaved at={savedAt} /></div>, clear: () => clearDraft(key) }
}

/** Shared save wiring for each step's form. */
function useSave(onError: (e: unknown) => void) {
  const [busy, setBusy] = useState(false)
  async function save(action: () => Promise<void>) {
    setBusy(true)
    onError(null)
    try {
      await action()
    } catch (err) {
      onError(err)
    } finally {
      setBusy(false)
    }
  }
  return { busy, save }
}

function StepActions({ busy, label = 'Save and continue' }: { busy: boolean; label?: string }) {
  return <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : label}</button>
}

const CROP_PREVIEW = 200
const CROP_OUTPUT = 512

/** Profile photo (Onboarding s.7, required to publish): pick a JPEG, PNG or WebP, crop it square, then upload a
    512 px JPEG (always under the 2 MB limit). Cropping happens in the browser with a canvas. */
function PhotoUploader({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  const [crop, setCrop] = useState({ zoom: 1, x: 50, y: 50 })
  const preview = useRef<HTMLCanvasElement>(null)

  function draw(canvas: HTMLCanvasElement | null, size: number) {
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx || !img) return
    canvas.width = size
    canvas.height = size
    const r = cropRect(img.naturalWidth, img.naturalHeight, crop.zoom, crop.x, crop.y)
    ctx.drawImage(img, r.sx, r.sy, r.side, r.side, 0, 0, size, size)
  }
  useEffect(() => { draw(preview.current, CROP_PREVIEW) })

  function pick(file: File | undefined) {
    if (!file) return
    setError(null)
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { setError(new Error('Use a JPEG, PNG or WebP photo.')); return }
    if (file.size > 10 * 1024 * 1024) { setError(new Error('Use a photo under 10 MB.')); return }
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => { setImg(image); setCrop({ zoom: 1, x: 50, y: 50 }) }
    image.onerror = () => { URL.revokeObjectURL(url); setError(new Error('The photo could not be read.')) }
    image.src = url
  }

  async function upload() {
    setBusy(true)
    setError(null)
    try {
      const out = document.createElement('canvas')
      draw(out, CROP_OUTPUT)
      const base64 = out.toDataURL('image/jpeg', 0.9).split(',')[1] ?? ''
      if (!base64) throw new Error('The photo could not be prepared.')
      onSaved(await proApi.setPhoto('image/jpeg', base64))
      if (img) URL.revokeObjectURL(img.src)
      setImg(null)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  if (img) {
    return (
      <div className="crop-box" aria-label="Crop your photo">
        <canvas ref={preview} width={CROP_PREVIEW} height={CROP_PREVIEW} role="img" aria-label="Cropped photo preview" />
        <div style={{ minWidth: 200, flex: 1 }}>
          <label className="small" htmlFor="crop-zoom">Zoom</label>
          <input id="crop-zoom" type="range" min={1} max={3} step={0.05} value={crop.zoom} onChange={(e) => setCrop({ ...crop, zoom: Number(e.target.value) })} style={{ width: '100%' }} />
          <label className="small" htmlFor="crop-x">Left – right</label>
          <input id="crop-x" type="range" min={0} max={100} value={crop.x} onChange={(e) => setCrop({ ...crop, x: Number(e.target.value) })} style={{ width: '100%' }} />
          <label className="small" htmlFor="crop-y">Top – bottom</label>
          <input id="crop-y" type="range" min={0} max={100} value={crop.y} onChange={(e) => setCrop({ ...crop, y: Number(e.target.value) })} style={{ width: '100%' }} />
          <div className="row" style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={upload}>{busy ? 'Uploading…' : 'Use this photo'}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { URL.revokeObjectURL(img.src); setImg(null) }}>Cancel</button>
          </div>
          <ErrorAlert error={error} />
        </div>
      </div>
    )
  }
  return (
    <div className="photo-row">
      <Avatar name={profile.displayName} photoUrl={profile.photoUrl} size={72} />
      <div>
        <label className="btn btn-secondary btn-sm" style={{ cursor: busy ? 'wait' : 'pointer' }}>
          {busy ? 'Uploading…' : profile.photoUrl ? 'Change photo' : 'Upload photo *'}
          <input type="file" accept="image/jpeg,image/png,image/webp" hidden disabled={busy}
            onChange={(e) => { pick(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        {profile.photoUrl && (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
            onClick={async () => { try { onSaved(await proApi.removePhoto()) } catch (err) { setError(err) } }}>Remove</button>
        )}
        <p className="muted small" style={{ margin: '6px 0 0' }}>A clear, professional head-and-shoulders photo. JPEG, PNG or WebP; you can crop it before it is saved.</p>
        <ErrorAlert error={error} />
      </div>
    </div>
  )
}

/** Practise independently or under a firm you belong to. Joining a firm links an unlinked profile automatically;
    being removed from the firm unlinks it. Saved on change, separately from the form. */
function FirmPicker({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const [firms, setFirms] = useState<Firm[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [saved, setSaved] = useState(false)
  useEffect(() => { firmApi.mine().then(setFirms).catch(() => setFirms([])) }, [])
  if (!firms) return null
  if (firms.length === 0 && !profile.firmId) {
    return <p className="muted small">Practising independently. If a firm invites you, accept the invitation to practise under it.</p>
  }
  return (
    <Field label="Practising as" id="b-firm" hint="Buyers see the firm on your public profile. You can only choose firms you are a member of.">
      <ErrorAlert error={error} />
      <select id="b-firm" className="input" value={profile.firmId ?? ''} onChange={async (e) => {
        setError(null); setSaved(false)
        try { onSaved(await proApi.setFirm(e.target.value || null)); setSaved(true) } catch (err) { setError(err) }
      }}>
        <option value="">Independent professional</option>
        {firms.map((fm) => <option key={fm.id} value={fm.id}>{fm.tradingName || fm.legalName}</option>)}
      </select>
      {saved && <span className="ok-text small">Saved</span>}
    </Field>
  )
}

// Standard role titles (Onboarding s.6): offered first so search and buyers see consistent titles; your own wording is allowed.
const ROLE_TITLES = ['Fractional CFO', 'Fractional Controller', 'Financial Controller', 'Chartered Accountant', 'Certified Public Accountant',
  'Management Accountant', 'Tax Adviser', 'Transfer Pricing Specialist', 'VAT / Indirect Tax Specialist', 'Internal Auditor',
  'External Auditor', 'FP&A Lead', 'Treasury Specialist', 'M&A / Transaction Adviser', 'Valuation Specialist', 'Bookkeeper',
  'Payroll Specialist', 'Forensic Accountant', 'Risk & Compliance Adviser', 'ERP Finance Consultant', 'ESG Reporting Adviser']

const INDUSTRY_OPTIONS = ['Professional Services', 'Financial Services', 'Technology', 'Healthcare', 'Manufacturing', 'Retail & Consumer',
  'Energy & Utilities', 'Public Sector', 'Education', 'Real Estate', 'Other']

function BasicsStep({ profile, onSaved, next }: StepProps) {
  const initial = {
    displayName: profile.displayName, legalName: profile.legalName ?? '', headline: profile.headline ?? '',
    yearsExperienceBand: profile.yearsExperienceBand ?? '', bio: profile.bio ?? '', languages: profile.languages.join(', '),
    city: profile.city ?? '', country: profile.country, website: profile.website ?? '', industries: profile.industries ?? [],
  }
  const [f, setF] = useState(initial)
  const [error, setError] = useState<unknown>(null)
  const { busy, save } = useSave(setError)
  const kindOf: Partial<Record<keyof typeof f, TextKind>> = { displayName: 'person', legalName: 'person', headline: 'role', languages: 'language', city: 'city' }
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => {
    const kind = kindOf[k]
    setTouched(true)
    setF({ ...f, [k]: kind ? keepText(kind, e.target.value) : e.target.value })  // digits and symbols are dropped as they are typed
  }
  // Errors show after leaving a field or on submit, never while typing.
  const [shown, setShown] = useState<Set<string>>(new Set())
  const errs: Record<string, string> = {
    displayName: textError('person', f.displayName), legalName: textError('person', f.legalName), headline: textError('role', f.headline),
    languages: f.languages.split(',').map((l) => textError('language', l, false)).find(Boolean) ?? '', city: textError('city', f.city, false),
  }
  const errOf = (k: string) => (shown.has(k) ? errs[k] : '') || undefined
  const blur = (k: string) => () => setShown((s0) => new Set(s0).add(k))
  // Autosave (Onboarding s.20/s.22): an unfinished step is kept in this browser and offered back on return.
  const { user } = useAuth()
  const draftKey = user ? `${user.id}.profile.basics` : null
  const [touched, setTouched] = useState(false)
  const [pending, setPending] = useState(() => readDraft<typeof initial>(draftKey))
  const savedAt = useAutosave(draftKey, f, touched)

  function submit(e: FormEvent) {
    e.preventDefault()
    setShown(new Set(Object.keys(errs)))
    if (Object.values(errs).some(Boolean)) return
    save(async () => {
      const { languages, yearsExperienceBand, ...rest } = f
      onSaved(await proApi.update(profile.version, {
        ...rest, languages: languages.split(',').map((l) => l.trim()).filter(Boolean),
        ...(yearsExperienceBand ? { yearsExperienceBand } : {}),
      }))
      clearDraft(draftKey)
      next()
    })
  }

  return (
    <form id="step-form" onSubmit={submit} noValidate>
      {pending && !touched && <ResumeDraft savedAt={pending.savedAt}
        onResume={() => { setF(pending.value); setPending(null); setTouched(true) }} onDiscard={() => { clearDraft(draftKey); setPending(null) }} />}
      <PhotoUploader profile={profile} onSaved={onSaved} />
      <ErrorAlert error={error} />
      <div style={{ textAlign: 'right', minHeight: 18 }}><DraftSaved at={savedAt} /></div>
      <div className="row">
        <Field label="Display name" id="b-name" hint="Shown to buyers." error={errOf('displayName')}>
          <input id="b-name" className="input" maxLength={200} value={f.displayName} onChange={set('displayName')} onBlur={blur('displayName')} aria-invalid={!!errOf('displayName')} />
        </Field>
        <Field label="Legal name (private) *" id="b-legal" hint="As on your ID. Used for verification, never shown publicly." error={errOf('legalName')}>
          <input id="b-legal" className="input" maxLength={200} value={f.legalName} onChange={set('legalName')} onBlur={blur('legalName')} aria-invalid={!!errOf('legalName')} />
        </Field>
      </div>
      <div style={{ height: 16 }} />
      <Field label="Primary role title *" id="b-headline" hint="e.g. “Fractional CFO for SaaS companies”." error={errOf('headline')}>
        <input id="b-headline" className="input" maxLength={120} value={f.headline} onChange={set('headline')} onBlur={blur('headline')} aria-invalid={!!errOf('headline')} list="role-titles" />
        <datalist id="role-titles">{ROLE_TITLES.map((t) => <option key={t} value={t} />)}</datalist>
      </Field>
      <Field label="Bio (optional)" id="b-bio" hint={`What you do and for whom, in plain words: 150–250 words reads best, 300 at most ` +
        `(${f.bio.trim() ? f.bio.trim().split(/\s+/).length : 0} words). Avoid superlatives and guarantees such as “best”, “top-rated” or “#1”.`}>
        <textarea id="b-bio" className="input" rows={6} maxLength={3000} value={f.bio} onChange={set('bio')} aria-describedby="b-bio-read" />
        <BioReadability text={f.bio} />
      </Field>
      <div className="row">
        <Field label="Years of experience *" id="b-exp">
          <select id="b-exp" className="input" value={f.yearsExperienceBand} onChange={set('yearsExperienceBand')} required>
            <option value="">Select…</option>
            {EXPERIENCE_BANDS.map((b) => <option key={b} value={b}>{b} years</option>)}
          </select>
        </Field>
        <Field label="Languages" id="b-lang" hint="Separate with commas." error={errOf('languages')}>
          <input id="b-lang" className="input" value={f.languages} onChange={set('languages')} onBlur={blur('languages')} aria-invalid={!!errOf('languages')} placeholder="English, Spanish" />
        </Field>
      </div>
      <fieldset className="plain-fieldset" style={{ marginTop: 16 }}>
        <legend className="small"><strong>Industries you have served</strong> <span className="muted">(up to 8; buyers can filter by these)</span></legend>
        {INDUSTRY_OPTIONS.map((i) => <label key={i} className="checkbox small" style={{ display: 'inline-flex', marginRight: 12 }}>
          <input type="checkbox" checked={f.industries.includes(i)} disabled={!f.industries.includes(i) && f.industries.length >= 8}
            onChange={(e) => { setTouched(true); setF({ ...f, industries: e.target.checked ? [...f.industries, i] : f.industries.filter((x) => x !== i) }) }} />
          <span>{i}</span></label>)}
      </fieldset>
      <div style={{ height: 16 }} />
      <div className="row">
        <Field label="City" id="b-city" error={errOf('city')}>
          <input id="b-city" className="input" maxLength={100} value={f.city} onChange={set('city')} onBlur={blur('city')} aria-invalid={!!errOf('city')} />
        </Field>
        <Field label="Country" id="b-country">
          <select id="b-country" className="input" value={f.country} onChange={set('country')}>
            {COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
        </Field>
      </div>
      <div style={{ height: 16 }} />
      <Field label="Website (optional)" id="b-web" hint="Must start with https://">
        <input id="b-web" className="input" value={f.website} onChange={set('website')} placeholder="https://" />
      </Field>
      <FirmPicker profile={profile} onSaved={onSaved} />
      <StepActions busy={busy} />
    </form>
  )
}

function SpecializationsStep({ profile, onSaved, next }: StepProps) {
  const [taxonomy, setTaxonomy] = useState<TaxonomyCategory[]>([])
  const [primary, setPrimary] = useState(profile.specializations.find((s) => s.primary)?.slug ?? '')
  const [secondary, setSecondary] = useState(profile.specializations.filter((s) => !s.primary).map((s) => s.slug))
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [error, setError] = useState<unknown>(null)
  const { busy, save } = useSave(setError)
  useEffect(() => { taxonomyApi.all().then(setTaxonomy).catch(setError) }, [])
  const draft = useStepDraft('services', { primary, secondary }, (v) => { setPrimary(v.primary); setSecondary(v.secondary) })

  function submit(e: FormEvent) {
    e.preventDefault()
    save(async () => {
      onSaved(await proApi.setSpecializations(primary, secondary.filter((s) => s !== primary)))
      draft.clear()
      next()
    })
  }

  const flags = (s: { requiresCredential: boolean; regulated: boolean }) => (
    <>{s.requiresCredential && <span className="badge warn">Credential required</span>}{' '}
      {s.regulated && <span className="badge">Regulated</span>}</>
  )
  // Search across every category (name, group or category); chosen ones always stay visible.
  const term = query.trim().toLowerCase()
  const all = taxonomy.flatMap((c) => c.groups.flatMap((g) => g.specializations.map((s) => ({ ...s, group: g, category: c }))))
  const byName = Object.fromEntries(all.map((s) => [s.slug, s]))
  const visible = (c: TaxonomyCategory, g: TaxonomyCategory['groups'][number]) => g.specializations.filter((s) =>
    (!category || c.slug === category) && (!term || `${s.name} ${g.name} ${c.name}`.toLowerCase().includes(term)))
  const shown = taxonomy.flatMap((c) => c.groups.map((g) => ({ c, g, specs: visible(c, g) }))).filter((x) => x.specs.length > 0)
  const total = all.length
  const pick = (slug: string, as: 'primary' | 'secondary') => {
    if (as === 'primary') { if (primary && primary !== slug) setSecondary([...secondary.filter((x) => x !== slug), primary].slice(0, 5)); setPrimary(slug) }
    else if (slug !== primary && !secondary.includes(slug) && secondary.length < 5) setSecondary([...secondary, slug])
  }

  return (
    <form id="step-form" onSubmit={submit}>
      {draft.banner}
      {draft.saved}
      <ErrorAlert error={error} />
      <p className="muted small">
        Pick from the Zoikorum list so buyers can find you: one primary specialization and up to five more.
        Specializations marked “Credential required” need a verified credential before you reach a Green trust light for them.
      </p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="filter-box grow"><span>Search {total} specializations</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. machine learning, tax, contracts, SEO" aria-label="Search specializations" /></label>
        <label className="filter-box"><span>Category</span>
          <select value={category} onChange={(e) => setCategory(e.target.value)}><option value="">All categories</option>
            {taxonomy.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}</select></label>
      </div>
      <Field label="Primary specialization" id="s-primary" hint={primary ? `${byName[primary]?.category.name ?? ''} · ${byName[primary]?.group.name ?? ''}` : 'Your main expertise: the one buyers filter by first.'}>
        <select id="s-primary" className="input" value={primary} onChange={(e) => setPrimary(e.target.value)} required>
          <option value="">{shown.length ? 'Select…' : 'No match: clear the search or use “Can’t find yours?” below'}</option>
          {primary && !shown.some((x) => x.specs.some((s) => s.slug === primary)) && byName[primary] && <option value={primary}>{byName[primary].name}</option>}
          {shown.map(({ c, g, specs }) => (
            <optgroup key={g.slug} label={`${c.name} › ${g.name}`}>
              {specs.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
            </optgroup>
          ))}
        </select>
      </Field>
      {primary && byName[primary] && <SpecPreview spec={byName[primary]} group={byName[primary].group.name} category={byName[primary].category.name} />}
      {(profile.pendingSpecializations ?? []).length > 0 && <p className="small">Under review: {(profile.pendingSpecializations ?? []).map((n) => <span key={n} className="badge warn" style={{ marginRight: 4 }}>{n}</span>)}</p>}
      <h3>Other specializations <span className="muted small">({secondary.filter((s) => s !== primary).length}/5)</span></h3>
      {(() => { const last = secondary.filter((s) => s !== primary).slice(-1)[0]; const s = last && byName[last]
        return s ? <SpecPreview spec={s} group={s.group.name} category={s.category.name} label="Last added" /> : null })()}
      {secondary.filter((s) => s !== primary).length > 0 && <div className="chips" style={{ marginBottom: 8 }}>{secondary.filter((s) => s !== primary).map((slug) => (
        <button type="button" key={slug} className="pill on" onClick={() => setSecondary(secondary.filter((x) => x !== slug))}>{byName[slug]?.name ?? slug} ×</button>))}</div>}
      {shown.length === 0 && <p className="muted small">Nothing matches “{query}”.</p>}
      {shown.map(({ c, g, specs }) => (
        <fieldset key={g.slug} className="group-set">
          <legend>{g.name} <span className="muted small">· {c.name}</span></legend>
          <Choices name={g.name} options={specs.filter((s) => s.slug !== primary).map((s) => s.slug)}
            value={secondary} onChange={setSecondary}
            disabled={() => secondary.filter((s) => s !== primary).length >= 5}
            label={(slug) => {
              const s = g.specializations.find((x) => x.slug === slug)!
              return <>{s.name} <span>{flags(s)}</span></>
            }} />
        </fieldset>
      ))}
      <CantFindSpecialization taxonomy={taxonomy} onPick={pick} />
      <StepActions busy={busy || !primary} />
    </form>
  )
}

/** Pricing & availability (one step): how you engage, deliver and price, where you work on-site, and when you can start. */
function EngagementStep({ profile, onSaved, next }: StepProps) {
  const [types, setTypes] = useState(profile.engagementTypes)
  const [modes, setModes] = useState(profile.deliveryModes)
  const [pricing, setPricing] = useState(profile.pricingModels)
  const [rate, setRate] = useState(toMajor(profile.indicativeRate))
  const [currency, setCurrency] = useState(profile.indicativeRate?.currency ?? 'USD')
  const [unit, setUnit] = useState(profile.rateUnit ?? 'HOUR')
  const [regions, setRegions] = useState((profile.onsiteRegions ?? []).join(', '))
  const [availability, setAvailability] = useState<Availability>(profile.availability)
  const [max, setMax] = useState(profile.maxConcurrentEngagements?.toString() ?? '')
  const [paused, setPaused] = useState(profile.temporarilyUnavailable)
  const [hours, setHours] = useState<number | null>(profile.weeklyHours ?? null)
  const [error, setError] = useState<unknown>(null)
  const { busy, save } = useSave(setError)
  const draft = useStepDraft('engagement', { types, modes, pricing, rate, currency, unit, regions, availability, max, paused, hours }, (v) => {
    setTypes(v.types); setModes(v.modes); setPricing(v.pricing); setRate(v.rate); setCurrency(v.currency); setUnit(v.unit)
    setRegions(v.regions ?? ''); setAvailability(v.availability ?? profile.availability); setMax(v.max ?? ''); setPaused(!!v.paused); setHours(v.hours ?? null)
  })
  const onSite = modes.includes('ONSITE') || modes.includes('HYBRID')
  const regionList = regions.split(',').map((r) => r.trim()).filter(Boolean)

  function submit(e: FormEvent) {
    e.preventDefault()
    if (onSite && regionList.length === 0) { setError(new Error('Add at least one city or region where you work on-site.')); return }
    save(async () => {
      const rateBody = rate.trim()
        ? { indicativeRate: { amountMinor: toMinor(rate, currency), currency }, rateUnit: unit }
        : profile.indicativeRate ? { clearRate: true } : {}
      await proApi.update(profile.version, { engagementTypes: types, deliveryModes: modes, pricingModels: pricing,
        onsiteRegions: onSite ? regionList.slice(0, 20) : [], ...rateBody })
      onSaved(await proApi.setAvailability({ availability, maxConcurrentEngagements: max ? Number(max) : null, temporarilyUnavailable: paused, weeklyHours: hours }))
      draft.clear()
      next()
    })
  }

  return (
    <form id="step-form" onSubmit={submit}>
      {draft.banner}
      <ErrorAlert error={error} />
      {draft.saved}
      <h3>How you engage</h3>
      <Choices name="Engagement types" options={ENGAGEMENT_TYPES} value={types} onChange={setTypes} />
      <h3 style={{ marginTop: 20 }}>How you deliver</h3>
      <Choices name="Delivery modes" options={DELIVERY_MODES} value={modes} onChange={setModes} />
      {onSite && <div style={{ marginTop: 12 }}>
        <Field label="Where do you work on-site? *" id="e-regions" hint="Cities or regions, separated by commas, e.g. “London, Manchester, South East England”. Shown on your profile.">
          <input id="e-regions" className="input" value={regions} onChange={(e) => setRegions(e.target.value)} placeholder="London, Manchester" />
        </Field>
      </div>}
      <h3 style={{ marginTop: 20 }}>How you price</h3>
      <Choices name="Pricing models" options={PRICING_MODELS} value={pricing} onChange={setPricing} />
      <h3 style={{ marginTop: 20 }}>Indicative rate (optional)</h3>
      <p className="muted small">A guide for buyers only. It is never binding: the price is agreed in each proposal.</p>
      <div className="row">
        <Field label="Amount" id="e-rate">
          <input id="e-rate" className="input" type="number" min="0" step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} />
        </Field>
        <Field label="Currency" id="e-cur">
          <select id="e-cur" className="input" value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Per" id="e-unit">
          <select id="e-unit" className="input" value={unit} onChange={(e) => setUnit(e.target.value)}>
            {RATE_UNITS.map((u) => <option key={u} value={u}>{RATE_UNIT_LABEL[u].replace('per ', '')}</option>)}
          </select>
        </Field>
      </div>
      <h3 style={{ marginTop: 20 }}>Availability</h3>
      <div className="row">
        <Field label="When can you start new work?" id="a-when">
          <select id="a-when" className="input" value={availability} onChange={(e) => setAvailability(e.target.value as Availability)}>
            {AVAILABILITY.map((a) => <option key={a} value={a}>{LABEL[a]}</option>)}
          </select>
        </Field>
        <Field label="Most engagements at once (optional)" id="a-max" hint="When you reach it, buyers see “At capacity”.">
          <input id="a-max" className="input" type="number" min={1} max={50} value={max} onChange={(e) => setMax(e.target.value)} />
        </Field>
      </div>
      <HoursSlider value={hours} onChange={setHours} />
      <label className="checkbox">
        <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
        <span>I'm temporarily not taking new work (buyers see “At capacity”)</span>
      </label>
      <StepActions busy={busy} />
    </form>
  )
}

/** Known countries as tiles, plus free-text ISO codes for the rest. */
function CountryPicker({ id, value, onChange }: { id: string; value: string[]; onChange: (v: string[]) => void }) {
  const known = COUNTRIES.map(([c]) => c)
  const [other, setOther] = useState(value.filter((c) => !known.includes(c)).join(', '))
  const update = (tiles: string[], text: string) =>
    onChange([...new Set([...tiles, ...text.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean)])])
  const tiles = value.filter((c) => known.includes(c))
  return (
    <>
      <Choices name={id} options={known} value={tiles} onChange={(t) => update(t, other)} label={(c) => countryName(c)} />
      <div style={{ height: 12 }} />
      <Field label="Other countries (two-letter codes)" id={`${id}-other`} hint="For example: JP, BR, MX">
        <input id={`${id}-other`} className="input" value={other} onChange={(e) => { setOther(e.target.value); update(tiles, e.target.value) }} />
      </Field>
    </>
  )
}

function JurisdictionsStep({ profile, onSaved, next }: StepProps) {
  const [served, setServed] = useState(profile.servedJurisdictions)
  const [licensed, setLicensed] = useState(profile.licensedJurisdictions)
  const [ack, setAck] = useState(profile.crossBorderAcknowledged)
  const [regulatedData, setRegulatedData] = useState(!!profile.handlesRegulatedData)
  const [error, setError] = useState<unknown>(null)
  const { busy, save } = useSave(setError)
  const draft = useStepDraft('jurisdictions', { served, licensed, ack, regulatedData }, (v) => {
    setServed(v.served); setLicensed(v.licensed); setAck(v.ack); setRegulatedData(v.regulatedData)
  })
  const crossBorder = served.filter((c) => c !== profile.country)

  function submit(e: FormEvent) {
    e.preventDefault()
    save(async () => {
      let saved = await proApi.setJurisdictions({ served, licensed, crossBorderAcknowledged: ack })
      if (regulatedData !== !!saved.handlesRegulatedData) saved = await proApi.update(saved.version, { handlesRegulatedData: regulatedData })
      onSaved(saved)
      draft.clear()
      next()
    })
  }

  return (
    <form id="step-form" onSubmit={submit}>
      {draft.banner}
      <ErrorAlert error={error} />
      {draft.saved}
      <h3>Where you serve clients</h3>
      <CountryPicker id="served" value={served} onChange={setServed} />
      <h3 style={{ marginTop: 8 }}>Where you hold a licence (if any)</h3>
      <p className="muted small">Licensed jurisdictions are checked during verification. They decide where you are eligible for regulated work.</p>
      <CountryPicker id="licensed" value={licensed} onChange={setLicensed} />
      {crossBorder.length > 0 && !profile.crossBorderAcknowledged && (
        <label className="checkbox">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>
            I understand that serving clients outside {countryName(profile.country)} ({crossBorder.map(countryName).join(', ')}) may
            be subject to local rules, licensing and tax, and I am responsible for complying with them.
          </span>
        </label>
      )}
      <label className="checkbox">
        <input type="checkbox" checked={regulatedData} onChange={(e) => setRegulatedData(e.target.checked)} />
        <span>I can handle regulated data (client financial records, personal data, client money) with appropriate controls:
          encrypted storage, access limited to the engagement, and deletion or return at the end. This shows on your profile and is recorded.</span>
      </label>
      <StepActions busy={busy} />
    </form>
  )
}

function CredentialsStep({ profile, next }: StepProps) {
  const [items, setItems] = useState<Credential[]>([])
  const [cases, setCases] = useState<VerificationCase[]>([])
  const [missingCertificate, setMissingCertificate] = useState(false)
  const [upload, setUpload] = useState<{ id: string; alternative: boolean } | null>(null)
  const empty = { credentialType: 'CERTIFICATION', name: '', issuingBody: '', registrationNumber: '', jurisdiction: '', issuedOn: '', expiresOn: '', specialization: '' }
  const [f, setF] = useState(empty)
  const [error, setError] = useState<unknown>(null)
  const { busy, save } = useSave(setError)
  const load = useCallback(() => Promise.all([
    proApi.credentials().then(setItems),
    verificationApi.forSubject('PROFESSIONAL', profile.id).then(setCases).catch(() => {}),
  ]).catch(setError), [profile.id])
  const caseFor = (c: Credential) => cases.find((k) => k.credentialClaimId === c.id && k.verificationType === 'CREDENTIAL')
  useEffect(() => { load() }, [load])
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value })

  function add(e: FormEvent) {
    e.preventDefault()
    save(async () => {
      const body = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '')) as unknown as Parameters<typeof proApi.addCredential>[0]
      const added = await proApi.addCredential(body)
      setF(empty)
      await load()
      // Evidence goes straight to the check that adding a credential starts; "can't find it" asks for other proof.
      setUpload({ id: added.id, alternative: missingCertificate })
      setMissingCertificate(false)
    })
  }

  function withdraw(c: Credential) {
    if (!confirm(`Remove ${c.name} from your profile?`)) return
    save(async () => { await proApi.withdrawCredential(c.id); await load() })
  }

  return (
    <>
      <ErrorAlert error={error} />
      <p className="muted small">
        Credentials appear on your profile as <strong>Self-reported</strong> until they are verified with the issuing body.
        Registration numbers are only used for verification and are never shown to buyers.
      </p>
      {items.length > 0 && (
        <table className="data" style={{ marginBottom: 24 }}>
          <thead><tr><th>Credential</th><th>Issued by</th><th>Expires</th><th>Status</th><th>Evidence</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {items.map((c) => {
              const k = caseFor(c)
              const open = !!k && k.isMine && ['PENDING', 'IN_REVIEW', 'NEEDS_INFO'].includes(k.status)
              return (<Fragment key={c.id}>
              <tr>
                <td><strong>{c.name}</strong><div className="muted small">{LABEL[c.credentialType]}{c.jurisdiction && ` · ${c.jurisdiction}`}</div></td>
                <td>{c.issuingBody}</td>
                <td>{c.expiresOn ?? '—'}</td>
                <td><span className={`badge ${c.status === 'VERIFIED' ? 'green' : ''}`}>{c.displayLabel}</span></td>
                <td className="small">{!k ? <span className="muted">Check starting…</span>
                  : k.evidence.length > 0 ? <span className="badge green">{k.evidence.length} file{k.evidence.length === 1 ? '' : 's'} sent</span>
                  : open ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => setUpload({ id: c.id, alternative: false })}>Upload evidence</button>
                  : <span className="muted">—</span>}
                  {open && <><br /><button type="button" className="link-btn small" style={{ padding: 0 }}
                    onClick={() => setUpload({ id: c.id, alternative: true })}>Can't find your certificate?</button></>}</td>
                <td style={{ textAlign: 'right' }}><button className="btn btn-danger btn-sm" disabled={busy} onClick={() => withdraw(c)}>Remove</button></td>
              </tr>
              {upload?.id === c.id && k && open && <tr><td colSpan={6}>
                <InlineEvidence c={k} alternative={upload.alternative} onDone={() => { setUpload(null); load() }} onCancel={() => setUpload(null)} />
              </td></tr>}
              </Fragment>)
            })}
          </tbody>
        </table>
      )}
      <form className="card panel" style={{ boxShadow: 'none' }} onSubmit={add}>
        <h3>Add a credential</h3>
        <div className="row row-top">
          <Field label="Type" id="c-type">
            <select id="c-type" className="input" value={f.credentialType} onChange={set('credentialType')}>
              {CREDENTIAL_TYPES.map((t) => <option key={t} value={t}>{LABEL[t]}</option>)}
            </select>
          </Field>
          <Field label="Name" id="c-name" hint="e.g. Certified Public Accountant (CPA)">
            <input id="c-name" className="input" value={f.name} onChange={set('name')} required minLength={2} />
          </Field>
        </div>
        <div style={{ height: 16 }} />
        <div className="row row-top">
          <Field label="Issuing body" id="c-issuer" hint="e.g. Texas State Board of Public Accountancy">
            <input id="c-issuer" className="input" value={f.issuingBody} onChange={set('issuingBody')} required minLength={2} />
          </Field>
          <Field label="Registration number (private)" id="c-reg">
            <input id="c-reg" className="input" value={f.registrationNumber} onChange={set('registrationNumber')} />
          </Field>
        </div>
        <div style={{ height: 16 }} />
        <div className="row row-top">
          <Field label="Jurisdiction" id="c-jur" hint="Country code, e.g. US">
            <input id="c-jur" className="input" maxLength={10} value={f.jurisdiction} onChange={set('jurisdiction')} />
          </Field>
          <Field label="Issued on" id="c-issued">
            <input id="c-issued" className="input" type="date" value={f.issuedOn} onChange={set('issuedOn')} />
          </Field>
          <Field label="Expires on" id="c-exp">
            <input id="c-exp" className="input" type="date" value={f.expiresOn} onChange={set('expiresOn')} />
          </Field>
        </div>
        <div style={{ height: 16 }} />
        {profile.specializations.length > 0 && (
          <Field label="Supports specialization (optional)" id="c-spec">
            <select id="c-spec" className="input" value={f.specialization} onChange={set('specialization')}>
              <option value="">None in particular</option>
              {profile.specializations.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
            </select>
          </Field>
        )}
        <label className="checkbox small">
          <input type="checkbox" checked={missingCertificate} onChange={(e) => setMissingCertificate(e.target.checked)} />
          <span>I can't find my certificate: I'll upload other evidence instead (a letter or email from the issuing body, a registry
            listing, a membership card or a transcript).</span>
        </label>
        <div className="row">
          <button className="btn btn-secondary" disabled={busy}>{busy ? 'Adding…' : 'Add credential'}</button>
          <button type="button" className="btn btn-primary" onClick={next}>Continue</button>
        </div>
      </form>
    </>
  )
}

/** Completion screen (Onboarding s.18, Peak-End Rule): your trust light, what you can do now, what to do next. */
function PublishedCompletion({ profile }: { profile: Profile }) {
  const [trust, setTrust] = useState<Trust | null>(null)
  useEffect(() => { trustApi.get(profile.id).then(setTrust).catch(() => {}) }, [profile.id])
  const tier = trust?.tier ?? 'C'
  const can: Record<string, string[]> = {
    A: ['Appear in search with the highest trust badge', 'Send proposals, including enterprise and regulated work', 'Sign contracts and receive protected payments'],
    B: ['Appear in search with a verified identity', 'Send proposals and sign standard engagements', 'Receive protected payments for accepted work'],
    C: ['Appear in search as Discovery (limited)', 'Receive requests from buyers', 'Verify your identity to send proposals'],
  }
  return (
    <section className="card panel confirm-state" style={{ margin: '0 0 16px', maxWidth: 'none' }}>
      <span className="kpi-icon green big"><Icon name="check" /></span>
      <h2 style={{ margin: 0 }}>Your profile is live</h2>
      <p style={{ margin: 0 }}><TrustLight tier={tier} /></p>
      <ul className="assurance compact">{can[tier].map((t) => <li key={t}><Icon name="check" /><span>{t}</span></li>)}</ul>
      <div className="row" style={{ justifyContent: 'center' }}>
        <Link className="btn btn-primary" to="/app/professional">Go to Dashboard</Link>
        {tier !== 'A' && <Link className="btn btn-secondary" to="/app/professional/verification">Improve verification</Link>}
        <Link className="btn btn-ghost" to={`/professionals/${profile.id}`}>View profile</Link>
      </div>
    </section>
  )
}

function PublishStep({ profile, onSaved }: StepProps) {
  const [readiness, setReadiness] = useState<Readiness | null>(null)
  const [attest, setAttest] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const { busy, save } = useSave(setError)
  const load = useCallback(() => proApi.readiness().then(setReadiness).catch(setError), [])
  useEffect(() => { load() }, [load, profile])

  const published = profile.status === 'PUBLISHED'
  return (
    <>
      <ErrorAlert error={error} />
      {published && <PublishedCompletion profile={profile} />}
      {profile.status === 'SUSPENDED' && (
        <div className="alert alert-warn">Your profile is suspended. You will have received a notice explaining why and what you can do.</div>
      )}
      {readiness && <ReadinessList readiness={readiness} />}
      <div style={{ height: 20 }} />
      {published ? (
        <button className="btn btn-secondary" disabled={busy}
          onClick={() => save(async () => { onSaved(await proApi.unpublish()) })}>
          Unpublish profile
        </button>
      ) : profile.status !== 'SUSPENDED' && (
        <>
          <label className="checkbox">
            <input type="checkbox" checked={attest} onChange={(e) => setAttest(e.target.checked)} />
            <span>I confirm that the information on my profile is accurate and that I hold the credentials I list.</span>
          </label>
          <div className="row">
            <Link className="btn btn-secondary" to={`/professionals/${profile.id}`}>Preview</Link>
            <button className="btn btn-primary" disabled={busy || !attest || !readiness?.canPublish}
              onClick={() => save(async () => { onSaved(await proApi.publish()); await load() })}>
              {busy ? 'Publishing…' : 'Publish profile'}
            </button>
          </div>
          <p className="muted small" style={{ marginTop: 12 }}>
            New profiles show a <strong>Red trust light · Not verified yet</strong> until identity is verified.{' '}
            <Link to="/app/professional/verification">Start verification</Link>
          </p>
        </>
      )}
    </>
  )
}

/** Verification checklist step (Onboarding s.10-11): what is verified, what each tier unlocks, where to start. */
function VerificationStep({ profile, next }: StepProps) {
  const [trust, setTrust] = useState<Trust | null>(null)
  const { user } = useAuth()
  useEffect(() => { trustApi.get(profile.id).then(setTrust).catch(() => {}) }, [profile.id])
  const row = (key: string, label: string, status: ReactNode) => (
    <li key={key}>
      <span><strong>{label}</strong>{' '}
        <button type="button" className="link-btn why-tip small muted" style={{ padding: 0 }} title={CHECK_INFO[key]?.why}
          aria-label={`Why we check this: ${CHECK_INFO[key]?.why ?? ''}`}>ⓘ why</button>
        {CHECK_INFO[key] && <><br /><span className="muted small">Usually takes: {CHECK_INFO[key].eta}</span></>}</span>
      {status}
    </li>
  )
  return (
    <>
      <p className="muted small">Verification moves your trust light from Red to Amber to Green. You can publish now and verify at any time.</p>
      {trust && (
        <ul className="checklist">
          <li><span><strong>Your trust light</strong></span><TrustLight tier={trust.tier} /></li>
          {row('email', 'Email confirmed', user?.emailConfirmed ? <span className="badge green">Confirmed</span>
            : <span className="row" style={{ gap: 6 }}><span className="badge warn">Not yet</span><ResendConfirmation /></span>)}
          {DIMENSIONS.map((d) => {
            const v = DIMENSION_VALUE[trust.dimensions[d.key]] ?? { label: 'Not verified', good: false }
            return row(d.key, d.label, <span className={`badge ${v.good ? 'green' : ''}`}>{v.label}</span>)
          })}
        </ul>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        <Link className="btn btn-secondary" to="/app/professional/verification">Verify identity and more</Link>
        <button type="button" className="btn btn-primary" onClick={next}>Continue</button>
      </div>
    </>
  )
}

const STEP_VIEW: Record<StepKey, (p: StepProps) => ReactNode> = {
  basics: BasicsStep, specializations: SpecializationsStep, engagement: EngagementStep,
  verification: VerificationStep, credentials: CredentialsStep, jurisdictions: JurisdictionsStep, publish: PublishStep,
}

const EXIT_NOTICE = { notice: 'Your profile progress is saved. Pick up where you left off any time from your dashboard.' }

export function ProfileSetupPage() {
  const { profile, setProfile, loading, error } = useMyProfile()
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const [saved, setSaved] = useState(false)
  // Old links to the separate availability step open the merged "Pricing & availability" step.
  const asked = params.get('step') === 'availability' ? 'engagement' : params.get('step')
  const step = (STEPS.find((s) => s.key === asked)?.key ?? 'basics') as StepKey
  const index = STEPS.findIndex((s) => s.key === step)
  const go = (key: StepKey) => { setParams({ step: key }); window.scrollTo(0, 0) }
  const navigate = useNavigate()
  const exiting = useRef(false)
  function saveAndExit() {
    const form = document.getElementById('step-form') as HTMLFormElement | null
    if (!form) { navigate('/app/professional', { state: EXIT_NOTICE }); return }
    exiting.current = true
    form.requestSubmit()
    window.setTimeout(() => { exiting.current = false }, 5000)  // the save failed: stay on the step with its error
  }

  if (loading) return <Loading />
  const View = STEP_VIEW[step]
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Your professional profile</h1>
          <p className="muted" style={{ margin: 0 }}>
            {profile ? <><ProfileStatusBadge status={profile.status} /> · Step {index + 1} of {STEPS.length}</> : 'Set up how buyers see you.'}
          </p>
        </div>
        <div className="onb-tools">
          <Link className="small" to="/app/help?topic=profile-setup">Need help?</Link>
        </div>
      </div>
      <p className="privacy-strip" role="note"><span aria-hidden>🔒</span><span>Your legal name, ID documents and registration numbers are never
        shown to buyers. Only you and Zoikorum's compliance reviewers can open your documents, and every opening is recorded.</span></p>
      <ErrorAlert error={error} />
      {!profile ? <CreateProfile onCreated={setProfile} /> : (
        <>
          <nav className="steps" aria-label="Profile setup steps">
            {STEPS.map((s, i) => (
              <button key={s.key} type="button" aria-current={s.key === step ? 'step' : undefined} onClick={() => { setSaved(false); go(s.key) }}>
                <span className="n">{i + 1}</span>{s.label}
              </button>
            ))}
          </nav>
          {saved && <div className="alert alert-success" role="status">Saved.</div>}
          {!user?.emailConfirmed && step === 'publish' && (
            <div className="alert alert-warn">Please confirm your email address: open the link we emailed you. You can still publish. <ResendConfirmation /></div>
          )}
          <div className="onb-layout">
          <section className="card panel">
            <div className="panel-head"><h2>{STEPS[index].label}</h2>
              <button type="button" className="btn btn-ghost btn-sm" onClick={saveAndExit}>Save &amp; exit</button></div>
            <details className="why-ask small"><summary>Why we ask this</summary><p className="muted" style={{ margin: '4px 0 0' }}>{STEPS[index].why}</p></details>
            {/* key: remount the form with fresh values when the profile changes elsewhere */}
            <View key={`${step}-${profile.version}`} profile={profile}
              onSaved={(p) => { setProfile(p); setSaved(true) }}
              next={() => {
                if (exiting.current) { exiting.current = false; navigate('/app/professional', { state: EXIT_NOTICE }); return }
                if (index < STEPS.length - 1) go(STEPS[index + 1].key)
              }} />
          </section>
          <OnboardingChecklist profile={profile} />
          </div>
        </>
      )}
    </>
  )
}

/** Right-hand checklist and trust light preview: what is done, what is left, and the tier it leads to. Collapses on
    small screens (open by default on wide ones). */
function OnboardingChecklist({ profile }: { profile: Profile }) {
  const [readiness, setReadiness] = useState<Readiness | null>(null)
  const [trust, setTrust] = useState<Trust | null>(null)
  const [wide] = useState(() => typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(min-width: 901px)').matches)
  useEffect(() => {
    proApi.readiness().then(setReadiness).catch(() => {})
    trustApi.get(profile.id).then(setTrust).catch(() => {})
  }, [profile.id, profile.version])
  const done = readiness?.items.filter((i) => i.done).length ?? 0
  const total = readiness?.items.length ?? 0
  const upcoming = trust ? nextTier(trust.tier, trust.dimensions) : null
  return (
    <aside className="card panel onb-aside" aria-label="Your progress">
      <details open={wide}>
        <summary>Your progress {total > 0 && <span className="muted small">· {done} of {total} done</span>}</summary>
        {total > 0 && <div className="bar" aria-hidden style={{ margin: '8px 0' }}><span style={{ width: `${Math.round((done / total) * 100)}%` }} /></div>}
        {readiness && <ul className="checklist small">
          {readiness.items.map((i) => <li key={i.key}>
            <span>{i.done ? i.label : <Link to={FIX_AT[i.key] ?? '/app/professional/profile'}>{i.label}</Link>}</span>
            <span className={`badge ${i.done ? 'green' : i.required ? 'warn' : ''}`}>{i.done ? '✓' : i.required ? 'Required' : 'Optional'}</span>
          </li>)}
        </ul>}
        {trust && <div style={{ marginTop: 12 }}>
          <p className="small" style={{ margin: 0 }}><strong>Trust light preview</strong></p>
          <p className="small" style={{ margin: '4px 0' }}><TrustLight tier={trust.tier} prefix="Now:" compact />
            {upcoming && <> → <TrustLight tier={upcoming.tier} prefix="Next:" compact /></>}</p>
          <p className="muted small" style={{ margin: 0 }}>{upcoming ? upcoming.needs : 'Fully verified: eligible for enterprise and regulated work.'}</p>
          {readiness?.canPublish && profile.status !== 'PUBLISHED' && <p className="small" style={{ margin: '6px 0 0' }}>
            Everything required is done: <Link to="/app/professional/profile?step=publish">publish your profile</Link>.</p>}
        </div>}
      </details>
    </aside>
  )
}

function BioReadability({ text }: { text: string }) {
  const r = readability(text)
  if (r.level === 'empty') return null
  const tone = r.level === 'easy' ? 'ok-text' : r.level === 'ok' ? 'muted' : 'warn-text'
  return <p id="b-bio-read" className={`readability ${tone}`} aria-live="polite">{r.message}</p>
}

/** What a specialization covers and the deliverables buyers usually expect from it. */
function SpecPreview({ spec, group, category, label = 'Primary' }: {
  spec: { name: string; requiresCredential: boolean; regulated: boolean; deliverableTemplates?: string[] }; group: string; category: string; label?: string
}) {
  const deliverables = spec.deliverableTemplates ?? []
  return (
    <div className="spec-preview small" aria-live="polite">
      <strong>{label}: {spec.name}</strong>
      <p style={{ margin: '4px 0 0' }}>{specDescription(spec, group, category)}</p>
      {deliverables.length > 0 && <>Typical deliverables:<ul>{deliverables.slice(0, 4).map((d) => <li key={d}>{d}</li>)}</ul></>}
    </div>
  )
}

/** Evidence for a credential check, uploaded in place (same verification evidence API as the Verification page).
    `alternative`: the certificate cannot be found, so other proof is sent and labelled as such for the reviewer. */
function InlineEvidence({ c, alternative, onDone, onCancel }: { c: VerificationCase; alternative: boolean; onDone: () => void; onCancel: () => void }) {
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const type: EvidenceType = alternative ? 'OTHER' : 'CERTIFICATE'
  return (
    <form className="evidence-form" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true); setError(null)
      try {
        await verificationApi.addEvidence(c.id, type, await Promise.all(files.map((f) => toUpload(f, ['pdf', 'jpg', 'jpeg', 'png']))))
        onDone()
      } catch (err) { setError(err) } finally { setBusy(false) }
    }}>
      <ErrorAlert error={error} />
      <Field label={alternative ? 'Alternative evidence' : 'Certificate or licence'} id={`ev-${c.id}`}
        hint={alternative ? 'A letter or email from the issuing body, a registry listing, a membership card or a transcript. A reviewer checks it with the issuer.'
          : 'PDF, JPG or PNG, up to 5 files of 10 MB. Only you and the compliance reviewer can open them.'}>
        <input id={`ev-${c.id}`} type="file" multiple accept=".pdf,.jpg,.jpeg,.png" onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 5))} />
      </Field>
      <div className="row">
        <button className="btn btn-secondary btn-sm" disabled={busy || files.length === 0}>{busy ? 'Sending…' : 'Send for review'}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>Later</button>
      </div>
    </form>
  )
}

/** Price shown on cards and the public profile. */
// eslint-disable-next-line react-refresh/only-export-components
export function priceText(o: { pricingModel: string; startingPrice: { amountMinor: number; currency: string } | null }) {
  if (o.pricingModel === 'CUSTOM' || !o.startingPrice) return LABEL.CUSTOM
  return `From ${formatMoney(o.startingPrice)}${o.pricingModel === 'HOURLY' ? ' per hour' : ''}`
}
