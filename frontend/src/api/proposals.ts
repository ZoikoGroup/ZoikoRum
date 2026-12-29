import { allPages, api } from './client'
import type { StoredFile, Upload } from './files'
import { formatMoney, type Money } from './orgs'

/* Requests & proposals (Step 6). A buyer sends one requirement to 1–3 chosen professionals; each answers with a
   structured proposal or declines. Commercial actions carry an Idempotency-Key so a double click never doubles up. */

/** How many professionals one request can go to (backend setting max_professionals_per_request). */
export const MAX_REQUEST_PROFESSIONALS = 5

export type RequestStatus = 'DRAFT' | 'OPEN' | 'PROPOSAL_RECEIVED' | 'CLOSED' | 'DECLINED' | 'CANCELLED'
export type ProposalStatus = 'DRAFT' | 'SUBMITTED' | 'UNDER_REVIEW' | 'REVISION_REQUESTED' | 'PENDING_APPROVAL' | 'ACCEPTED'
  | 'REJECTED' | 'WITHDRAWN' | 'EXPIRED'
export type EngagementType = 'ADVISORY' | 'PROJECT' | 'RETAINER' | 'FRACTIONAL'
export type Duration = 'ONE_TWO_WEEKS' | 'THREE_SIX_WEEKS' | 'TWO_THREE_MONTHS' | 'THREE_SIX_MONTHS' | 'ONGOING'
export type DeclineReason = 'OUT_OF_SCOPE' | 'NO_CAPACITY' | 'TIMELINE' | 'BUDGET' | 'CONFLICT_OF_INTEREST' | 'JURISDICTION' | 'OTHER'

export type Dependency = 'BUYER_DATA' | 'THIRD_PARTY_ACCESS' | 'INTERNAL_APPROVALS'
export type PricingPreference = 'HOURLY' | 'FIXED' | 'RETAINER' | 'OPEN'
export type PaymentCadence = 'MILESTONE' | 'MONTHLY' | 'COMPLETION'
export const DEPENDENCIES: [Dependency, string][] = [['BUYER_DATA', 'Data or documents we provide'], ['THIRD_PARTY_ACCESS', 'Access to third-party systems'],
  ['INTERNAL_APPROVALS', 'Our internal approvals']]
export const PRICING_PREFS: [PricingPreference, string][] = [['HOURLY', 'Hourly'], ['FIXED', 'Fixed project fee'], ['RETAINER', 'Monthly retainer'], ['OPEN', 'Open to proposal']]
export const CADENCES: [PaymentCadence, string][] = [['MILESTONE', 'Milestone-based'], ['MONTHLY', 'Monthly'], ['COMPLETION', 'On completion']]

export interface Budget { minMinor: number | null; maxMinor: number; currency: string }
/** What the buyer said success looks like: carried into every proposal and into the contract scope. */
export interface SuccessCriteria { definition: string | null; measures: string[] }

export type ScopeChangeKind = 'ADD_DELIVERABLE' | 'REMOVE_DELIVERABLE' | 'MODIFY_DELIVERABLE' | 'TIMELINE' | 'BUDGET'
export const SCOPE_CHANGE_KINDS: [ScopeChangeKind, string][] = [['ADD_DELIVERABLE', 'Add a deliverable'],
  ['REMOVE_DELIVERABLE', 'Remove a deliverable'], ['MODIFY_DELIVERABLE', 'Change a deliverable'], ['TIMELINE', 'Change the timeline'],
  ['BUDGET', 'Change the budget']]
export const SCOPE_CHANGE_LABEL = Object.fromEntries(SCOPE_CHANGE_KINDS) as Record<ScopeChangeKind, string>
/** One suggested change to what the buyer asked for; `target` is the requested deliverable it removes or changes. */
export interface ScopeChangeInput { kind: ScopeChangeKind; target: string | null; proposed: string; reason: string | null }
export interface ScopeChange extends ScopeChangeInput {
  id: string; status: 'PENDING' | 'ACCEPTED' | 'REJECTED'; decidedAt: string | null; note: string | null
}
/** Governance signals on a proposal card. */
export interface ProposalReadiness {
  contractReady: boolean; contractReadyNote: string; paymentProtection: boolean; paymentProtectionNote: string
  auditRecord: boolean; auditRecordNote: string; disputeResolution: boolean
}
export interface Attachment { name: string; sha256: string; size: number }
export interface ProfessionalBrief { id: string; displayName: string; headline: string | null; photoUrl: string | null; tier: 'A' | 'B' | 'C'; country: string | null }

export interface ProposalRequest {
  respondBy?: string | null  // the professional is asked to answer by then
  id: string
  groupId: string
  organizationId: string
  organizationName: string | null
  buyerIdentityId: string
  buyerName: string | null
  professional: ProfessionalBrief
  offeringId: string | null
  service: string
  specialization: string | null
  engagementType: EngagementType
  businessContext: string | null
  detailsHidden: boolean
  objective: string | null
  details: string | null
  location: string | null
  workCountry?: string | null  // on-site or hybrid work; empty means the buyer organisation's country
  attachments: StoredFile[]
  desiredStartDate: string
  estimatedDuration: Duration
  budget: Budget | null
  deliveryMode: 'REMOTE' | 'ONSITE' | 'HYBRID'
  ndaRequired: boolean
  ndaAccepted: boolean
  status: RequestStatus
  sentAt: string | null
  closedAt: string | null
  reasonCode: string | null
  reasonNote: string | null
  proposal: { id: string; status: ProposalStatus; total: Money; submittedAt: string | null; validUntil: string | null } | null
  groupSize: number
  deliverables: string[]
  customDeliverables?: string[]
  dependencies: Dependency[]
  pricingPreferences: PricingPreference[]
  paymentCadence: PaymentCadence | null
  successCriteria?: SuccessCriteria  // hidden with the details until the NDA is accepted
  jurisdictionConflict: boolean
  viewerRole: 'BUYER' | 'PROFESSIONAL' | 'OPERATOR'
  createdAt: string
  version: number
}

export interface RequestInput {
  costCenterId?: string | null
  legalEntityId?: string | null  // the organisation's contracting entity; empty: its default
  organizationId: string
  professionalIds: string[]
  offeringId?: string | null
  service: string
  specialization?: string | null
  engagementType: EngagementType
  businessContext?: string | null
  objective: string
  details: string
  desiredStartDate: string
  estimatedDuration: Duration
  budget?: Budget | null
  deliveryMode: 'REMOTE' | 'ONSITE' | 'HYBRID'
  location?: string | null
  workCountry?: string | null
  ndaRequired: boolean
  attachments: Upload[]
  deliverables: string[]
  customDeliverables?: string[]
  dependencies: Dependency[]
  pricingPreferences: PricingPreference[]
  paymentCadence: PaymentCadence | null
  successDefinition?: string | null  // "What does done look like"
  successMeasures?: string[]  // "How will it be measured"
  acknowledged: boolean
  draft: boolean
}

export interface Deliverable { key: string; title: string; description: string; acceptanceCriteria: string }
export interface Milestone { title: string; description: string; amountMinor: number; dueDate: string | null; deliverableKeys: string[] }
export interface Delta { field: string; label: string; requested: string; proposed: string; status: 'MATCH' | 'WITHIN' | 'ABOVE' | 'BELOW' | 'EARLIER' | 'LATER' | 'CHANGED' }

export interface ProposalInput {
  summary: string
  scopeAlignment: 'CONFIRMED' | 'ADJUSTED'
  scopeNotes: string | null  // optional context for the structured changes
  scopeChanges?: ScopeChangeInput[]
  deliverables: Deliverable[]
  milestones: Milestone[]
  pricingModel: 'HOURLY' | 'FIXED' | 'RETAINER'
  currency: string
  startDate: string | null
  endDate: string | null
  assumptions: string[]
  exclusions: string[]
  validUntil: string | null
}

export interface FeeQuote { reference: string; version: number; payer: 'BUYER' | 'PROFESSIONAL'; rateBps: number; fee: Money; buyerTotal: Money; professionalNet: Money }
export interface Proposal extends Omit<ProposalInput, 'scopeChanges'> {
  attachments?: StoredFile[]  // portfolio items / supporting documents
  scopeChanges?: ScopeChange[]
  successCriteria?: SuccessCriteria
  readiness?: ProposalReadiness | null
  id: string
  requestId: string
  groupId: string
  organizationId: string
  professional: ProfessionalBrief
  status: ProposalStatus
  total: Money
  feeQuote?: FeeQuote | null  // fixed when the proposal was sent
  expired: boolean
  revisionRequests: { at: string; changes: { field: string; requested: string }[]; note: string | null }[]
  revisionCount: number
  submittedAt: string | null
  decidedAt: string | null
  reasonCode: string | null
  reasonNote: string | null
  termsHash: string | null
  deltas: Delta[]
  createdAt: string
  updatedAt: string
  version: number
}

export interface RequestSummary { role: 'buyer' | 'professional'; requests: Partial<Record<RequestStatus, number>>; proposals: Partial<Record<ProposalStatus, number>> }

const R = '/v1/proposal-requests'
const P = '/v1/proposals'
const idem = () => ({ 'Idempotency-Key': crypto.randomUUID() })

export const attachmentUrl = (requestId: string, sha256: string) => `${R}/${requestId}/attachments/${sha256}`
export const proposalFileUrl = (proposalId: string, sha256: string) => `${P}/${proposalId}/attachments/${sha256}`

export const proposalApi = {
  createRequests: (body: RequestInput) => api<ProposalRequest[]>(R, { method: 'POST', body, headers: idem() }),
  list: (role: 'buyer' | 'professional', status?: string) =>
    allPages<ProposalRequest>(R, { role, ...(status ? { status } : {}) }),
  summary: (role: 'buyer' | 'professional') => api<RequestSummary>(`${R}/summary`, { query: { role } }),
  get: (id: string) => api<ProposalRequest>(`${R}/${id}`),
  send: (id: string) => api<ProposalRequest[]>(`${R}/${id}/send`, { method: 'POST', body: { acknowledged: true }, headers: idem() }),
  cancel: (id: string, note?: string) => api<ProposalRequest>(`${R}/${id}/cancel`, { method: 'POST', body: { note: note || null } }),
  acceptNda: (id: string) => api<ProposalRequest>(`${R}/${id}/accept-nda`, { method: 'POST' }),
  decline: (id: string, reasonCode: DeclineReason, note?: string) =>
    api<ProposalRequest>(`${R}/${id}/decline`, { method: 'POST', body: { reasonCode, note: note || null } }),
  proposals: (requestId: string) => api<Proposal[]>(`${R}/${requestId}/proposals`),
  createProposal: (requestId: string, body: ProposalInput) => api<Proposal>(`${R}/${requestId}/proposals`, { method: 'POST', body }),
  getProposal: (id: string) => api<Proposal>(`${P}/${id}`),
  /** version: the one this edit started from; a newer one on the server is refused (409 VERSION_CONFLICT). */
  updateProposal: (id: string, version: number, body: ProposalInput) =>
    api<Proposal>(`${P}/${id}`, { method: 'PATCH', body, headers: { 'If-Match': String(version) } }),
  addProposalFiles: (id: string, files: Upload[]) => api<Proposal>(`${P}/${id}/attachments`, { method: 'POST', body: { files } }),
  removeProposalFile: (id: string, sha256: string) => api<Proposal>(`${P}/${id}/attachments/${sha256}`, { method: 'DELETE' }),
  /** confirmCapacity: the professional confirms they can take this on although at capacity. */
  submit: (id: string, confirmCapacity = false) =>
    api<Proposal>(`${P}/${id}/submit`, { method: 'POST', headers: idem(), query: confirmCapacity ? { confirmCapacity: 'true' } : undefined }),
  withdraw: (id: string) => api<Proposal>(`${P}/${id}/withdraw`, { method: 'POST' }),
  requestRevision: (id: string, changes: { field: string; requested: string }[], note?: string) =>
    api<Proposal>(`${P}/${id}/request-revision`, { method: 'POST', body: { changes, note: note || null } }),
  /** Buyer: accept or reject one suggested scope change (accepted ones join the agreed scope and the contract). */
  decideScopeChange: (id: string, changeId: string, accept: boolean, note?: string) =>
    api<Proposal>(`${P}/${id}/scope-changes/${changeId}/decide`, { method: 'POST', body: { accept, note: note || null } }),
  reject: (id: string, reasonCode: BuyerDeclineReason, note?: string) =>
    api<Proposal>(`${P}/${id}/reject`, { method: 'POST', body: { reasonCode, note: note || null } }),
  accept: (id: string) => api<Proposal>(`${P}/${id}/accept`, { method: 'POST', headers: idem() }),
}

export type BuyerDeclineReason = 'NOT_SELECTED' | 'PRICE_TOO_HIGH' | 'TIMELINE_DOES_NOT_FIT' | 'SCOPE_MISMATCH' | 'NEED_CHANGED' | 'OTHER'
export const BUYER_DECLINE_REASONS: [BuyerDeclineReason, string][] = [
  ['NOT_SELECTED', 'I chose another proposal'], ['PRICE_TOO_HIGH', 'The price is too high'],
  ['TIMELINE_DOES_NOT_FIT', 'The timeline does not fit'], ['SCOPE_MISMATCH', 'The scope does not match what I need'],
  ['NEED_CHANGED', 'Our need has changed'], ['OTHER', 'Another reason'],
]

export const DURATIONS: [Duration, string][] = [
  ['ONE_TWO_WEEKS', '1–2 weeks'], ['THREE_SIX_WEEKS', '3–6 weeks'], ['TWO_THREE_MONTHS', '2–3 months'],
  ['THREE_SIX_MONTHS', '3–6 months'], ['ONGOING', 'Ongoing'],
]
export const DURATION_LABEL = Object.fromEntries(DURATIONS) as Record<Duration, string>
export const DECLINE_REASONS: [DeclineReason, string][] = [
  ['OUT_OF_SCOPE', 'Outside my expertise'], ['NO_CAPACITY', 'No capacity right now'], ['TIMELINE', 'Timeline does not work'],
  ['BUDGET', 'Budget does not fit'], ['CONFLICT_OF_INTEREST', 'Conflict of interest'], ['JURISDICTION', 'Jurisdiction restriction'],
  ['OTHER', 'Other'],
]

/** Plain-language status, from the viewer's point of view. */
export function requestStatus(r: ProposalRequest): { label: string; tone: '' | 'green' | 'warn' } {
  const p = r.proposal
  if (r.status === 'DRAFT') return { label: 'Draft', tone: '' }
  if (r.status === 'CANCELLED') return { label: 'Cancelled', tone: '' }
  if (r.status === 'DECLINED') return { label: 'Declined', tone: '' }
  if (p?.status === 'ACCEPTED') return { label: 'Accepted', tone: 'green' }
  if (p?.status === 'REVISION_REQUESTED') return { label: 'Revision requested', tone: 'warn' }
  if (p && ['SUBMITTED', 'UNDER_REVIEW'].includes(p.status)) return { label: r.viewerRole === 'BUYER' ? 'Proposal received' : 'Proposal sent', tone: 'green' }
  if (p?.status === 'EXPIRED') return { label: 'Expired', tone: '' }
  if (r.status === 'CLOSED') return { label: 'Closed', tone: '' }
  if (r.viewerRole === 'PROFESSIONAL') return { label: p?.status === 'DRAFT' ? 'Draft proposal' : 'Awaiting your proposal', tone: 'warn' }
  return { label: 'Awaiting proposal', tone: '' }
}

export const PROPOSAL_STATUS: Record<ProposalStatus, { label: string; tone: '' | 'green' | 'warn' }> = {
  DRAFT: { label: 'Draft', tone: '' }, SUBMITTED: { label: 'Awaiting review', tone: 'warn' }, UNDER_REVIEW: { label: 'Under review', tone: 'warn' },
  REVISION_REQUESTED: { label: 'Revision requested', tone: 'warn' }, PENDING_APPROVAL: { label: 'Pending approval', tone: 'warn' },
  ACCEPTED: { label: 'Accepted', tone: 'green' }, REJECTED: { label: 'Not selected', tone: '' }, WITHDRAWN: { label: 'Withdrawn', tone: '' },
  EXPIRED: { label: 'Expired', tone: '' },
}

export function budgetText(b: Budget | null): string {
  if (!b) return 'Open to proposal'
  const f = (amountMinor: number) => formatMoney({ amountMinor, currency: b.currency })
  return b.minMinor ? `${f(b.minMinor)} – ${f(b.maxMinor)}` : `Up to ${f(b.maxMinor)}`
}
