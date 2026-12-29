import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { briefApi } from '../../api/briefs'
import { savedApi, type SavedProfessional } from '../../api/saved'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { orgApi, type Organization, type CostCenter, type LegalEntity } from '../../api/orgs'
import { CURRENCIES, LABEL, proApi, taxonomyApi, type PublicProfile } from '../../api/professional'
import {
  MAX_REQUEST_PROFESSIONALS,
  budgetText, CADENCES, DEPENDENCIES, DURATION_LABEL, DURATIONS, PRICING_PREFS, proposalApi,
  type Dependency, type Duration, type EngagementType, type PaymentCadence, type PricingPreference, type ProposalRequest,
} from '../../api/proposals'
import { DOC_ACCEPT, toUpload, type Upload } from '../../api/files'
import { Avatar, Icon } from '../../components/dashboard'
import { PortalHeader } from '../../components/portal'
import { COUNTRIES } from '../Join'
import { TrustLight } from '../../components/TrustLight'
import { DraftSaved, ResumeDraft } from '../../components/ResumeDraft'
import { ErrorAlert, Field } from '../../components/ui'
import { PriceGuide } from '../../components/PriceGuide'
import { useAuth } from '../../auth/AuthContext'
import { toMajor, toMinor } from '../../lib/currencies'
import { clearDraft, readDraft, useAutosave } from '../../lib/autosave'

/* Request Proposal flow (RFP wireframe s.3–10): context → scope → commercial → governance → review & send.
   One requirement can go to several chosen professionals (MAX_REQUEST_PROFESSIONALS); each answers with their own proposal. */

const STEPS = ['Engagement context', 'Scope', 'Commercial', 'Protections', 'Review & send']
const CONTEXTS: [string, string][] = [['STARTUP', 'Startup'], ['SME', 'SME'], ['MID_MARKET', 'Mid-market'], ['ENTERPRISE', 'Enterprise'], ['INDIVIDUAL', 'Individual']]
const today = () => new Date().toISOString().slice(0, 10)

interface Form {
  service: string; engagementType: EngagementType; businessContext: string; objective: string; details: string
  desiredStartDate: string; estimatedDuration: Duration; deliveryMode: 'REMOTE' | 'ONSITE' | 'HYBRID'; location: string
  workCountry?: string  // empty: the organisation's own country
  budgetOn: boolean; budgetMin: string; budgetMax: string; currency: string; ndaRequired: boolean; attachments: Upload[]
  deliverables: string[]; dependencies: Dependency[]; pricingPreferences: PricingPreference[]; paymentCadence: PaymentCadence | ''
  successDefinition: string; successMeasures: string[]  // "What does done look like" / "How will it be measured" (optional)
  acknowledged: boolean
}

export default function RequestWizard() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const ids = useMemo(() => params.getAll('pro').slice(0, MAX_REQUEST_PROFESSIONALS), [params])
  const offeringId = params.get('offering')
  const [pros, setPros] = useState<PublicProfile[]>([])
  const [org, setOrg] = useState<Organization | null>(null)
  const [costCenters, setCostCenters] = useState<CostCenter[]>([])
  const [costCenterId, setCostCenterId] = useState('')
  const [entities, setEntities] = useState<LegalEntity[]>([])
  const [legalEntityId, setLegalEntityId] = useState('')
  const [step, setStep] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [sent, setSent] = useState<ProposalRequest[] | null>(null)
  const [f, setF] = useState<Form>({
    service: '', engagementType: 'PROJECT', businessContext: '', objective: '', details: '', desiredStartDate: '',
    estimatedDuration: 'THREE_SIX_WEEKS', deliveryMode: 'REMOTE', location: '', budgetOn: false, budgetMin: '', budgetMax: '',
    currency: 'USD', ndaRequired: false, attachments: [], deliverables: [], dependencies: [], pricingPreferences: [], paymentCadence: '',
    successDefinition: '', successMeasures: [], acknowledged: false,
  })
  const [savedList, setSavedList] = useState<SavedProfessional[] | null>(null)
  useEffect(() => {
    if (ids.length === 0) savedApi.list().then(setSavedList).catch(() => setSavedList([]))
  }, [ids.length])
  const [measure, setMeasure] = useState('')
  const measures = f.successMeasures ?? []  // drafts saved before this field existed have none
  const [templates, setTemplates] = useState<string[]>([])
  const [custom, setCustom] = useState('')
  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setTouched(true); setF((x) => ({ ...x, [k]: v })) }
  const fromId = params.get('from')
  const briefId = params.get('brief')
  // Autosave (RFP s.5 "auto-save on input"): per user and per set of professionals; attachments are not kept in drafts.
  const { user } = useAuth()
  const draftKey = user && ids.length ? `${user.id}.request.${[...ids].sort().join('+')}` : null
  const [touched, setTouched] = useState(false)
  const [pending, setPending] = useState(() => readDraft<Form>(draftKey))
  const draftable = useMemo(() => ({ ...f, attachments: [] }), [f])
  const savedAt = useAutosave(draftKey, draftable, touched && !sent)

  useEffect(() => {
    let live = true
    Promise.all([Promise.all(ids.map((id) => proApi.publicProfile(id))), taxonomyApi.all().catch(() => []),
      fromId ? proposalApi.get(fromId).catch(() => null) : Promise.resolve(null)]).then(([list, taxonomy, previous]) => {
      if (!live) return
      setPros(list)
      const offering = offeringId ? list[0]?.offerings.find((o) => o.id === offeringId) : undefined
      const first = list[0]
      // Deliverable templates (RFP s.6): from the chosen service, else the professional's specialisations.
      const bySlug = Object.fromEntries(taxonomy.flatMap((c) => c.groups.flatMap((g) => g.specializations)).map((s) => [s.slug, s.deliverableTemplates]))
      setTemplates([...new Set([...(offering?.deliverables ?? []), ...(first?.specializations ?? []).flatMap((s) => bySlug[s.slug] ?? [])])].slice(0, 12))
      setF((x) => previous ? {
        // "Request again" keeps the earlier scope (RFP s.16: re-request with preserved scope).
        ...x, service: previous.service, engagementType: previous.engagementType, businessContext: previous.businessContext ?? '',
        objective: previous.objective ?? '', details: previous.details ?? '', estimatedDuration: previous.estimatedDuration,
        deliveryMode: previous.deliveryMode, location: previous.location ?? '', workCountry: previous.workCountry ?? '', ndaRequired: previous.ndaRequired,
        budgetOn: !!previous.budget, budgetMin: previous.budget?.minMinor ? toMajor(previous.budget.minMinor, previous.budget.currency) : '',
        budgetMax: previous.budget ? toMajor(previous.budget.maxMinor, previous.budget.currency) : '', currency: previous.budget?.currency ?? x.currency,
        deliverables: previous.deliverables, dependencies: previous.dependencies, pricingPreferences: previous.pricingPreferences,
        paymentCadence: previous.paymentCadence ?? '',
        successDefinition: previous.successCriteria?.definition ?? '', successMeasures: previous.successCriteria?.measures ?? [],
      } : {
        ...x,
        service: x.service || offering?.title || first?.specializations[0]?.name || first?.headline || '',
        engagementType: (offering?.engagementTypes[0] ?? first?.engagementTypes[0] ?? x.engagementType) as EngagementType,
        currency: first?.indicativeRate?.currency ?? x.currency,
      })
    }).catch(setError)
    orgApi.mine().then((orgs) => { if (live) setOrg(orgs.find((o) => o.myRoles.includes('REQUESTER')) ?? null) }).catch(setError)
    return () => { live = false }
  }, [ids, offeringId, fromId])
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v])
  useEffect(() => { if (org) orgApi.costCenters(org.id).then(setCostCenters).catch(setError) }, [org])
  useEffect(() => {  // from an open brief: its wording carries over
    if (!org || !briefId) return
    briefApi.mine(org.id).then((all) => {
      const b = all.find((x) => x.id === briefId)
      if (b) setF((x) => ({ ...x, service: b.service, objective: b.objective, details: b.details || x.details,
        estimatedDuration: (b.estimatedDuration as Form['estimatedDuration']) ?? x.estimatedDuration,
        budgetOn: !!b.budget, budgetMax: b.budget ? toMajor(b.budget.maxMinor, b.budget.currency) : x.budgetMax, currency: b.budget?.currency ?? x.currency }))
    }).catch(() => {})
  }, [org, briefId])
  useEffect(() => {
    if (org) orgApi.legalEntities(org.id).then((all) => {
      const active = all.filter((e) => e.status === 'ACTIVE')
      setEntities(active)
      setLegalEntityId(active.find((e) => e.isDefault)?.id ?? '')
    }).catch(() => setEntities([]))
  }, [org])
  // Buyer location vs professional eligibility (Onboarding s.13, RFP s.16): surfaced before sending, blocked at agreement.
  const outOfArea = org ? pros.filter((p) => p.servedJurisdictions.length > 0 && !p.servedJurisdictions.includes(org.country)) : []

  if (ids.length === 0) {
    return (
      <>
        <PortalHeader eyebrow="Requests" title="Request a proposal" subtitle="Choose who you want to hear from first." />
        <section className="card panel"><p style={{ margin: 0 }}>Requests go to professionals you choose — up to {MAX_REQUEST_PROFESSIONALS} at once so you can
          compare their proposals. <Link to="/app/find">Find professionals</Link> or pick from your <Link to="/app/saved">saved list</Link>, then
          use <strong>Request proposal</strong>.</p></section>
        <section className="card panel" aria-label="Saved list">
          <div className="panel-head"><h2>Saved list</h2><Link className="small" to="/app/saved">Manage</Link></div>
          {savedList === null ? <p className="muted small" style={{ margin: 0 }}>Loading…</p>
            : savedList.length === 0 ? <p className="muted small" style={{ margin: 0 }}>Nothing saved yet. <Link to="/app/find">Find professionals</Link> and save them to build a list.</p>
            : <ul className="plain-list">{savedList.map((s) => (
              <li key={s.professionalId} className="row" style={{ justifyContent: 'space-between' }}>
                <span><strong>{s.displayName}</strong>{s.headline && <span className="muted small"> · {s.headline}</span>}</span>
                <Link className="btn btn-secondary btn-sm" to={`/app/requests/new?pro=${s.professionalId}`}>Request proposal</Link></li>))}</ul>}
        </section>
      </>
    )
  }

  const problems = [
    !f.service.trim() || f.objective.trim().length < 5 ? 0 : -1,
    f.deliverables.length === 0 || !f.desiredStartDate || f.desiredStartDate < today() || (f.deliveryMode !== 'REMOTE' && !f.location.trim()) ? 1 : -1,
    f.budgetOn && (!f.budgetMax || (f.budgetMin !== '' && Number(f.budgetMin) > Number(f.budgetMax))) ? 2 : -1,
  ].filter((s) => s >= 0)
  const canNext = !problems.includes(step) && (step !== 3 || f.acknowledged)
  // Plain reasons for a disabled Continue, shown under the step (no guessing what is missing).
  const missing = [
    ...(step === 0 ? [!f.service.trim() && 'Say which service you need.', f.objective.trim().length < 5 && 'Describe the outcome in a sentence.'] : []),
    ...(step === 1 ? [f.deliverables.length === 0 && 'Add at least one deliverable: what you expect to receive.',
      !f.desiredStartDate && 'Choose a start date.', f.desiredStartDate && f.desiredStartDate < today() && 'The start date cannot be in the past.',
      f.deliveryMode !== 'REMOTE' && !f.location.trim() && 'Add the location for on-site or hybrid work.'] : []),
    ...(step === 2 && f.budgetOn ? [!f.budgetMax && 'Enter a maximum budget, or switch the budget off.',
      f.budgetMin !== '' && f.budgetMax && Number(f.budgetMin) > Number(f.budgetMax) && 'The minimum budget is above the maximum.'] : []),
    ...(step === 3 && !f.acknowledged ? ['Tick the acknowledgement to continue.'] : []),
  ].filter((x): x is string => !!x)

  async function addFiles(files: FileList | null) {
    if (!files) return
    const room = 3 - f.attachments.length
    const picked = Array.from(files).slice(0, room)
    const hashed = await Promise.all(picked.map((file) => toUpload(file)))
    set('attachments', [...f.attachments, ...hashed])
  }

  async function submit(draft: boolean) {
    if (!org) return
    setBusy(true)
    setError(null)
    try {
      const result = await proposalApi.createRequests({
        organizationId: org.id, costCenterId: costCenterId || null, legalEntityId: legalEntityId || null, professionalIds: ids, offeringId: ids.length === 1 ? offeringId : null, service: f.service.trim(),
        engagementType: f.engagementType, businessContext: f.businessContext || null, objective: f.objective.trim(), details: f.details.trim(),
        desiredStartDate: f.desiredStartDate, estimatedDuration: f.estimatedDuration, deliveryMode: f.deliveryMode,
        location: f.deliveryMode === 'REMOTE' ? null : f.location.trim(),
        workCountry: f.deliveryMode === 'REMOTE' ? null : f.workCountry || null,
        budget: f.budgetOn ? { minMinor: f.budgetMin ? toMinor(f.budgetMin, f.currency) : null, maxMinor: toMinor(f.budgetMax, f.currency), currency: f.currency } : null,
        ndaRequired: f.ndaRequired, attachments: f.attachments, deliverables: f.deliverables,
        customDeliverables: f.deliverables.filter((d) => !templates.includes(d)), dependencies: f.dependencies,
        pricingPreferences: f.pricingPreferences, paymentCadence: f.paymentCadence || null,
        successDefinition: (f.successDefinition ?? '').trim() || null, successMeasures: measures, acknowledged: f.acknowledged, draft,
      })
      clearDraft(draftKey)
      if (draft) navigate(`/app/requests/${result[0].id}`)
      else setSent(result)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  if (sent) {
    return (
      <section className="card panel confirm-state">
        <span className="kpi-icon green big"><Icon name="check" /></span>
        <h1>Your proposal request has been sent.</h1>
        <ul className="assurance compact">
          <li><Icon name="check" /><span>{sent.length === 1 ? sent[0].professional.displayName : `${sent.length} professionals`} notified</span></li>
          <li><Icon name="check" /><span>You'll see each proposal on the request page as it arrives</span></li>
          <li><Icon name="check" /><span>No payment required yet</span></li>
        </ul>
        <div className="row" style={{ justifyContent: 'center' }}>
          <Link className="btn btn-primary" to={`/app/requests/${sent[0].id}`}>Track request</Link>
          <Link className="btn btn-secondary" to="/app/saved">Request another proposal</Link>
          <Link className="btn btn-secondary" to="/app/find">Browse similar professionals</Link>
        </div>
      </section>
    )
  }

  const review = (title: string, at: number, body: ReactNode) => (
    <div className="review-block"><div className="panel-head"><h3>{title}</h3>
      <button className="btn btn-ghost btn-sm" onClick={() => setStep(at)}>Edit</button></div>{body}</div>
  )

  return (
    <>
      <PortalHeader eyebrow="Requests" title="Request a proposal" subtitle="A structured request: professionals reply with scope, milestones and price — no payment until you accept and sign."
        actions={<Link className="btn btn-ghost" to="/app/help?from=/app/requests/new"><Icon name="help" /> Need help?</Link>} />
      <div className="governance-strip"><span><Icon name="shield" /> Verified identity</span><span><Icon name="contract" /> Contract-ready</span>
        <span><Icon name="lock" /> Payment protection</span><span><Icon name="clock" /> Audit record</span></div>
      <ol className="wizard-steps">{STEPS.map((s, i) => (
        <li key={s} className={i === step ? 'active' : i < step ? 'done' : ''}>
          <button disabled={i > step && problems.some((p) => p < i)} onClick={() => setStep(i)}><span className="n">{i < step ? '✓' : i + 1}</span>{s}</button>
        </li>))}</ol>
      {!org && <div className="alert alert-error" role="alert">You need the Requester role in an organisation to send requests. Ask your Org Admin.</div>}
      {outOfArea.length > 0 && <div className="alert alert-warn" role="status">
        {outOfArea.map((p) => p.displayName).join(', ')} {outOfArea.length > 1 ? 'do' : 'does'} not list your country ({org?.country}) among the places they serve.
        You can still ask, but an engagement cannot be agreed unless they serve your country. <Link to={`/app/find?jurisdiction=${org?.country ?? ''}`}>Show professionals who serve {org?.country}</Link>
      </div>}
      {pending && !touched && <ResumeDraft savedAt={pending.savedAt} note="Attachments are not kept in drafts; add them again."
        onResume={() => { setF((x) => ({ ...x, ...pending.value, attachments: x.attachments })); setPending(null); setTouched(true) }}
        onDiscard={() => { clearDraft(draftKey); setPending(null) }} />}
      <ErrorAlert error={error} />
      <div style={{ textAlign: 'right', minHeight: 18 }}><DraftSaved at={savedAt} /></div>
      {missing.length > 0 && touched && <ul className="field-problems" role="status">{missing.map((m) => <li key={m}>{m}</li>)}</ul>}

      <div className="home-grid wide">
        <section className="card panel wizard-body">
          {step === 0 && <>
            <h2>What do you need?</h2>
            <Field label="Service needed" id="w-service"><input id="w-service" className="input" value={f.service} maxLength={200} onChange={(e) => set('service', e.target.value)} /></Field>
            <div className="field"><span className="label">Engagement type</span>
              <div className="choice-grid">{(['ADVISORY', 'PROJECT', 'RETAINER', 'FRACTIONAL'] as const).map((t) => (
                <label key={t} className={`choice ${f.engagementType === t ? 'on' : ''}`}><input type="radio" name="et" checked={f.engagementType === t} onChange={() => set('engagementType', t)} />
                  <strong>{LABEL[t]}</strong></label>))}</div></div>
            <Field label="Business context (optional)" id="w-ctx"><select id="w-ctx" className="input" value={f.businessContext} onChange={(e) => set('businessContext', e.target.value)}>
              <option value="">Use my organisation's</option>{CONTEXTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
            <Field label="In one sentence, what outcome are you looking to achieve?" id="w-obj" hint={`${f.objective.length}/300 · Try: “Need help preparing audited financials for year-end close.”`}>
              <textarea id="w-obj" className="input" rows={2} maxLength={300} value={f.objective} onChange={(e) => set('objective', e.target.value)} /></Field>
          </>}

          {step === 1 && <>
            <h2>Scope and timing</h2>
            <div className="field"><span className="label">Deliverables (what you expect to receive)</span>
              <div className="chips">{[...new Set([...templates, ...f.deliverables])].map((d) => (
                <label key={d} className={`chip pick ${f.deliverables.includes(d) ? 'on' : ''}`}>
                  <input type="checkbox" checked={f.deliverables.includes(d)} onChange={() => set('deliverables', toggle(f.deliverables, d))} />{d}</label>))}</div>
              <div className="row" style={{ marginTop: 8, alignItems: 'center' }}>
                <input className="input" style={{ flex: 1 }} placeholder="Add your own deliverable" maxLength={200} value={custom} onChange={(e) => setCustom(e.target.value)} />
                <button type="button" className="btn btn-secondary btn-sm" disabled={custom.trim().length < 2 || f.deliverables.length >= 15}
                  onClick={() => { set('deliverables', [...new Set([...f.deliverables, custom.trim()])]); setCustom('') }}>Add</button>
              </div>
              <p className="muted small" style={{ margin: '4px 0 0' }}>Suggestions come from the professional's services. Your own deliverables are marked
                so the professional confirms what you mean in the proposal.</p></div>
            <Field label="Details" id="w-details" hint={`${f.details.length}/1200 · Context, constraints and what you will provide.`}>
              <textarea id="w-details" className="input" rows={6} maxLength={1200} value={f.details} onChange={(e) => set('details', e.target.value)} /></Field>
            <Field label="What does done look like? (optional)" id="w-done" hint={`${(f.successDefinition ?? '').length}/1000 · e.g. “Year-end accounts signed off by the auditors.”`}>
              <textarea id="w-done" className="input" rows={2} maxLength={1000} value={f.successDefinition ?? ''} onChange={(e) => set('successDefinition', e.target.value)} /></Field>
            <div className="field"><span className="label">How will it be measured? (optional, up to 10)</span>
              {measures.length > 0 && <ul className="why" style={{ margin: '0 0 6px' }}>{measures.map((m) => <li key={m}>{m}{' '}
                <button type="button" className="link-button" aria-label={`Remove ${m}`} onClick={() => set('successMeasures', measures.filter((x) => x !== m))}>Remove</button></li>)}</ul>}
              <div className="row" style={{ alignItems: 'center' }}>
                <input className="input" style={{ flex: 1 }} aria-label="Success measure" placeholder="e.g. No audit adjustments above USD 5,000" maxLength={300}
                  value={measure} onChange={(e) => setMeasure(e.target.value)} />
                <button type="button" className="btn btn-secondary btn-sm" disabled={measure.trim().length < 2 || measures.length >= 10}
                  onClick={() => { set('successMeasures', [...new Set([...measures, measure.trim()])]); setMeasure('') }}>Add measure</button>
              </div>
              <p className="muted small" style={{ margin: '4px 0 0' }}>Carried into every proposal and into the contract's scope.</p></div>
            <div className="row">
              <Field label="Desired start date" id="w-start"><input id="w-start" type="date" className="input" min={today()} value={f.desiredStartDate} onChange={(e) => set('desiredStartDate', e.target.value)} /></Field>
              <Field label="Estimated duration" id="w-dur"><select id="w-dur" className="input" value={f.estimatedDuration} onChange={(e) => set('estimatedDuration', e.target.value as Duration)}>
                {DURATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
            </div>
            <div className="row">
              <Field label="Delivery" id="w-mode"><select id="w-mode" className="input" value={f.deliveryMode} onChange={(e) => set('deliveryMode', e.target.value as Form['deliveryMode'])}>
                <option value="REMOTE">Remote</option><option value="ONSITE">On-site</option><option value="HYBRID">Hybrid</option></select></Field>
              {f.deliveryMode !== 'REMOTE' && <Field label="Location" id="w-loc"><input id="w-loc" className="input" value={f.location} maxLength={200} onChange={(e) => set('location', e.target.value)} placeholder="City, country" /></Field>}
              {f.deliveryMode !== 'REMOTE' && <Field label="Country of the work" id="w-country"><select id="w-country" className="input" value={f.workCountry ?? ''} onChange={(e) => set('workCountry', e.target.value)}>
                <option value="">Same as your organisation</option>{COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></Field>}
            </div>
            <div className="field"><span className="label">Attachments (optional, up to 3)</span>
              {f.attachments.map((a) => <div key={a.sha256} className="file-row"><Icon name="request" /><span>{a.name}</span>
                <button className="btn btn-ghost btn-sm" onClick={() => set('attachments', f.attachments.filter((x) => x !== a))}>Remove</button></div>)}
              {f.attachments.length < 3 && <input type="file" accept={DOC_ACCEPT} multiple onChange={(e) => addFiles(e.target.files).catch(setError)} />}
              <p className="muted small" style={{ margin: '4px 0 0' }}>PDF, Word, Excel, CSV, JPG or PNG, up to 10 MB each. Stored securely; only you and the invited professional (after any NDA) can open them.</p></div>
            <details><summary className="small">Dependencies (optional)</summary>
              {DEPENDENCIES.map(([v, l]) => <label key={v} className="checkbox" style={{ marginTop: 6 }}>
                <input type="checkbox" checked={f.dependencies.includes(v)} onChange={() => set('dependencies', toggle(f.dependencies, v))} /><span>{l}</span></label>)}</details>
          </>}

          {step === 2 && <>
            <h2>Commercial preferences</h2>
            <div className="field"><span className="label">Pricing model you prefer (choose any)</span>
              <div className="chips">{PRICING_PREFS.map(([v, l]) => (
                <label key={v} className={`chip pick ${f.pricingPreferences.includes(v) ? 'on' : ''}`}>
                  <input type="checkbox" checked={f.pricingPreferences.includes(v)} onChange={() => set('pricingPreferences', toggle(f.pricingPreferences, v))} />{l}</label>))}</div></div>
            <Field label="Payment cadence (optional)" id="w-cad"><select id="w-cad" className="input" value={f.paymentCadence} onChange={(e) => set('paymentCadence', e.target.value as PaymentCadence | '')}>
              <option value="">No preference</option>{CADENCES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
            <PriceGuide specialization={pros[0]?.specializations.find((x) => x.primary)?.slug ?? pros[0]?.specializations[0]?.slug ?? null}
              currency={f.currency} engagementType={f.engagementType} />
            <label className="checkbox"><input type="checkbox" checked={f.budgetOn} onChange={(e) => set('budgetOn', e.target.checked)} /><span>Share a budget range (optional — helps professionals propose accurately)</span></label>
            {entities.length > 1 && <Field label="Contracting entity" id="w-entity" hint="Named as the buyer on the contract and on invoices.">
              <select id="w-entity" className="input" value={legalEntityId} onChange={(e) => setLegalEntityId(e.target.value)}>
                {entities.map((e) => <option key={e.id} value={e.id}>{e.legalName}{e.isDefault ? ' (default)' : ''}</option>)}</select></Field>}
            {!!costCenters.length && <Field label="Cost center" id="w-cost-center"><select id="w-cost-center" className="input" value={costCenterId} onChange={e => setCostCenterId(e.target.value)}><option value="">Organisation policy</option>{costCenters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>}
            {f.budgetOn && <div className="row">
              <Field label="Currency" id="w-cur"><select id="w-cur" className="input" value={f.currency} onChange={(e) => set('currency', e.target.value)}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
              <Field label="Minimum (optional)" id="w-min"><input id="w-min" className="input" inputMode="decimal" value={f.budgetMin} onChange={(e) => set('budgetMin', e.target.value.replace(/[^0-9.]/g, ''))} /></Field>
              <Field label="Maximum" id="w-max"><input id="w-max" className="input" inputMode="decimal" value={f.budgetMax} onChange={(e) => set('budgetMax', e.target.value.replace(/[^0-9.]/g, ''))} /></Field>
            </div>}
            {f.budgetOn && <div className="field">
              <label htmlFor="w-range">Budget range (slide to adjust the maximum)</label>
              <input id="w-range" type="range" min={0} max={200000} step={500} value={Math.min(Number(f.budgetMax) || 0, 200000)}
                onChange={(e) => set('budgetMax', e.target.value)} aria-valuetext={`Up to ${f.currency} ${f.budgetMax || 0}`} />
              <span className="hint">{f.budgetMin ? `${f.currency} ${f.budgetMin} – ` : 'Up to '}{f.currency} {f.budgetMax || 0}. Type above for exact amounts.</span>
            </div>}
            <p className="muted small">This does not lock pricing. Each professional proposes their own price and milestones.</p>
            <label className="checkbox"><input type="checkbox" checked={f.ndaRequired} onChange={(e) => set('ndaRequired', e.target.checked)} />
              <span><strong>NDA required before proposal</strong><br /><span className="muted small">Professionals see your objective, details and files only after accepting the NDA.</span></span></label>
          </>}

          {step === 3 && <>
            <h2>Your protections</h2>
            <ul className="assurance">{['Written agreement generated by the platform', 'Defined scope and milestones', 'Payment protection options',
              'Dispute resolution access', 'Audit-grade engagement records'].map((t) => <li key={t}><Icon name="check" /><span>{t}</span></li>)}</ul>
            <label className="checkbox"><input type="checkbox" checked={f.acknowledged} onChange={(e) => set('acknowledged', e.target.checked)} />
              <span>I understand Zoikorum facilitates the engagement but does not provide professional services.</span></label>
          </>}

          {step === 4 && <>
            <h2>Review and send</h2>
            {review('Professionals', 0, <p className="small">{pros.map((p) => p.displayName).join(', ')}</p>)}
            {review('Service & objective', 0, <p className="small"><strong>{f.service}</strong> · {LABEL[f.engagementType]}<br />{f.objective}</p>)}
            {review('Scope & timeline', 1, <p className="small" style={{ whiteSpace: 'pre-wrap' }}>
              {f.deliverables.length > 0 && <>Deliverables: {f.deliverables.join(' · ')}<br /></>}
              {f.details || <span className="muted">No extra details</span>}<br />
              {(f.successDefinition ?? '').trim() && <>Done looks like: {f.successDefinition}<br /></>}
              {measures.length > 0 && <>Measured by: {measures.join(' · ')}<br /></>}
              Start {f.desiredStartDate} · {DURATION_LABEL[f.estimatedDuration]} · {LABEL[f.deliveryMode]}{f.deliveryMode !== 'REMOTE' && f.location ? ` (${[f.location, f.workCountry].filter(Boolean).join(', ')})` : ''}
              {f.attachments.length > 0 && <><br />{f.attachments.length} attachment{f.attachments.length > 1 ? 's' : ''}</>}</p>)}
            {review('Commercial preferences', 2, <p className="small">{f.budgetOn && f.budgetMax ? budgetText({ minMinor: f.budgetMin ? toMinor(f.budgetMin, f.currency) : null, maxMinor: toMinor(f.budgetMax, f.currency), currency: f.currency }) : 'Open to proposal'}
              {f.pricingPreferences.length > 0 && ` · Prefers ${f.pricingPreferences.map((p) => PRICING_PREFS.find(([v]) => v === p)?.[1]).join(' / ')}`}
              {f.paymentCadence && ` · ${CADENCES.find(([v]) => v === f.paymentCadence)?.[1]} payments`}
              {f.ndaRequired && ' · NDA required'}</p>)}
            {review('Protections', 3, <p className="small">{f.acknowledged ? 'Acknowledged' : <span className="danger-text">Please confirm the acknowledgement</span>}</p>)}
          </>}

          <div className="wizard-nav">
            {step > 0 ? <button className="btn btn-secondary" onClick={() => setStep(step - 1)}>Back</button> : <Link className="btn btn-ghost" to="/app/requests">Cancel</Link>}
            <div style={{ flex: 1 }} />
            {step >= 1 && <button className="btn btn-ghost" disabled={busy || !org || problems.includes(0) || problems.includes(1)} onClick={() => submit(true)}>Save draft</button>}
            {step < 4 ? <button className="btn btn-primary btn-lg" disabled={!canNext} onClick={() => setStep(step + 1)}>Continue</button>
              : <button className="btn btn-primary btn-lg" disabled={busy || !org || problems.length > 0 || !f.acknowledged} onClick={() => submit(false)}>
                {busy ? 'Sending…' : `Send proposal request${ids.length > 1 ? 's' : ''}`}</button>}
          </div>
        </section>

        <aside>
          <section className="card panel">
            <div className="panel-head"><h2>Engagement summary</h2></div>
            <ul className="pro-list">{pros.map((p) => (
              <li key={p.id}><Avatar name={p.displayName} photoUrl={p.photoUrl} size={32} />
                <span><strong>{p.displayName}</strong><br /><span className="muted small">{p.headline}</span></span><TrustLight tier={p.trust.tier} /></li>))}</ul>
            {pros.some((p) => p.trust.tier === 'C') && <p className="tip" style={{ marginTop: 12 }}><Icon name="help" /><span>Professionals with a Red trust light (not verified yet) can read your request but must
              verify their identity (Amber) before they can send a proposal.</span></p>}
            <dl className="facts" style={{ marginTop: 14 }}>
              <dt>Service</dt><dd>{f.service || '—'}</dd>
              <dt>Type</dt><dd>{LABEL[f.engagementType]}</dd>
              <dt>Start</dt><dd>{f.desiredStartDate || '—'}</dd>
              <dt>Budget</dt><dd>{f.budgetOn && f.budgetMax ? budgetText({ minMinor: f.budgetMin ? toMinor(f.budgetMin, f.currency) : null, maxMinor: toMinor(f.budgetMax, f.currency), currency: f.currency }) : 'Open'}</dd>
            </dl>
          </section>
          <section className="card panel"><div className="panel-head"><h2>What happens next</h2></div>
            <ol className="side-steps">{[['They reply', 'A structured proposal, or a decline with a reason.'], ['You compare', 'Scope, milestones, price and timeline side by side.'],
              ['You accept one', 'A contract is generated from the accepted proposal.']].map(([t, d], i) => (
              <li key={t}><span className="n">{i + 1}</span><span><strong>{t}</strong><br /><span className="muted small">{d}</span></span></li>))}</ol></section>
        </aside>
      </div>
    </>
  )
}
