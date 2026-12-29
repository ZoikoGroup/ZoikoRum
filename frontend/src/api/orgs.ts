import { api } from './client'
import { fromMinor, minorDigits } from '../lib/currencies'

export interface Money {
  amountMinor: number
  currency: string
}

export const ORG_ROLES = ['ORG_ADMIN', 'REQUESTER', 'APPROVER', 'BUDGET_OWNER', 'LEGAL_REVIEWER', 'EXCEPTION_AUTHORITY'] as const
export type OrgRole = (typeof ORG_ROLES)[number]

// Enterprise Policy Profiles doc, s.11 "Approval & Authority Model".
export const ORG_ROLE_INFO: Record<OrgRole, { label: string; desc: string }> = {
  ORG_ADMIN: { label: 'Org Admin', desc: 'Manages the organization, team access and settings.' },
  REQUESTER: { label: 'Requester', desc: 'Raises engagement requests and proposal requests.' },
  APPROVER: { label: 'Approver', desc: 'Approves engagements and releases up to their spend limit.' },
  BUDGET_OWNER: { label: 'Budget Owner', desc: 'Owns cost-center spend and release thresholds.' },
  LEGAL_REVIEWER: { label: 'Legal Reviewer', desc: 'Reviews contracts, clauses and audit exports.' },
  EXCEPTION_AUTHORITY: { label: 'Exception Authority', desc: 'The only role that may approve policy exceptions.' },
}

export const FIRM_ROLES = ['FIRM_ADMIN', 'FIRM_MEMBER', 'AUTHORIZED_REPRESENTATIVE'] as const
export type FirmRole = (typeof FIRM_ROLES)[number]
export const FIRM_ROLE_INFO: Record<FirmRole, { label: string; desc: string }> = {
  FIRM_ADMIN: { label: 'Firm Admin', desc: 'Manages the firm profile and its professionals.' },
  FIRM_MEMBER: { label: 'Firm Member', desc: 'A professional delivering work under the firm.' },
  AUTHORIZED_REPRESENTATIVE: { label: 'Authorized Representative', desc: 'Legally acts for the firm. Identity must be verified.' },
}

export interface Organization {
  id: string
  version: number
  name: string
  orgType: 'INDIVIDUAL' | 'BUSINESS' | 'ENTERPRISE'
  country: string
  status: string
  businessContext: string | null
  industry: string | null
  timeZone: string | null
  myRoles: OrgRole[]
  memberCount: number
  createdAt: string
}

export interface BillingContact { identityId: string; displayName: string; email: string; isPrimary: boolean }

export interface OrgMember {
  identityId: string
  email: string
  displayName: string
  roles: OrgRole[]
  spendLimit: Money | null
  businessUnitId: string | null
  joinedAt: string
  lastActiveAt: string | null
}

export interface Invitation {
  id: string
  organizationId?: string
  organizationName?: string
  firmId?: string
  firmName?: string
  email: string
  roles: string[]
  spendLimit?: Money | null
  status: string
  expiresAt: string
  createdAt: string
  devInviteUrl: string | null
}

export interface BusinessUnit { id: string; name: string; parentId: string | null }
export interface CostCenter { id: string; name: string; code: string; businessUnitId: string | null; quarterlyBudget: Money | null }

/** A registered company the organisation contracts and is invoiced through. */
export interface LegalEntity {
  id: string
  legalName: string
  registrationNumber: string | null
  country: string
  registeredAddress: string
  taxId: string | null
  isDefault: boolean
  status: 'ACTIVE' | 'ARCHIVED'
}
export type LegalEntityInput = Omit<LegalEntity, 'id' | 'status'>

export interface Firm {
  id: string
  legalName: string
  tradingName: string | null
  registrationNumber: string | null
  hqCountry: string
  sizeBand: string | null
  primaryCategory: string | null
  website: string | null
  status: string
  myRoles: FirmRole[]
  memberCount: number
  hasAuthorizedRepresentative: boolean
  /** At least one representative whose own identity check is verified (needed for regulated firm work). */
  hasVerifiedRepresentative: boolean
  representatives: { identityId: string; displayName: string; identityVerified: boolean }[]
  version: number
  createdAt: string
}

export interface FirmMoney { currency: string; heldMinor: number; releasedMinor: number }
export interface FirmProfessionalWork {
  professionalId: string; displayName: string; headline: string | null; published: boolean; tier: 'A' | 'B' | 'C'; availability?: string
  openRequests: number; awaitingSignature: number; activeContracts: number; completedContracts: number; money: FirmMoney[]
}
/** Counts and money totals only: buyers, contract terms and documents stay with each professional. */
export interface FirmOverview {
  professionals: FirmProfessionalWork[]
  openRequests: number; awaitingSignature: number; activeContracts: number; completedContracts: number; money: FirmMoney[]
}
export interface PublicFirm {
  id: string; name: string; legalName: string; hqCountry: string; sizeBand: string | null; primaryCategory: string | null
  website: string | null; verified: boolean; hasVerifiedRepresentative: boolean; verifiedCredentials: string[]
  professionals: { professionalId: string; displayName: string; headline: string | null; photoUrl: string | null; tier: string }[]
  offerings?: FirmOffering[]
}

/** A service the firm publishes, delivered by named member professionals. Regulated specializations publish only with
    a verified firm, a verified representative and a verified, licensed delivering member. */
export interface FirmOffering {
  id: string; firmId: string; title: string; summary: string; specialization: string; specializationName: string | null
  regulated: boolean; engagementTypes: string[]; pricingModel: string; startingPriceMinor: number | null; currency: string | null
  deliveredBy: { professionalId: string; displayName: string; tier: string; licensed: boolean }[]
  status: 'DRAFT' | 'PUBLISHED' | 'UNPUBLISHED'; publishedAt: string | null; unpublishedReason: string | null; version: number; createdAt: string
}
export interface FirmOfferingInput {
  title: string; summary: string; specialization: string; engagementTypes: string[]; pricingModel: string
  startingPriceMinor: number | null; currency: string | null; deliveredBy: string[]
}

export interface FirmMember { identityId: string; email: string; displayName: string; roles: FirmRole[]; joinedAt: string }

const O = '/v1/organizations'
export const orgApi = {
  mine: () => api<Organization[]>(`${O}/mine`),
  get: (id: string) => api<Organization>(`${O}/${id}`),
  /** version: the one this edit started from; a newer one on the server is refused (409 VERSION_CONFLICT). */
  update: (id: string, version: number, body: { name?: string; industry?: string; timeZone?: string; businessContext?: string }) =>
    api<Organization>(`${O}/${id}`, { method: 'PATCH', body, headers: { 'If-Match': String(version) } }),
  billingContacts: (id: string) => api<BillingContact[]>(`${O}/${id}/billing-contacts`),
  setBillingContacts: (id: string, primaryIdentityId: string, backupIdentityId?: string | null) =>
    api<BillingContact[]>(`${O}/${id}/billing-contacts`, { method: 'PUT', body: { primaryIdentityId, backupIdentityId: backupIdentityId || null } }),
  members: (id: string) => api<OrgMember[]>(`${O}/${id}/members`),
  updateMember: (id: string, identityId: string, body: { roles?: OrgRole[]; spendLimit?: Money | null; clearSpendLimit?: boolean }) =>
    api<OrgMember>(`${O}/${id}/members/${identityId}`, { method: 'PATCH', body }),
  removeMember: (id: string, identityId: string) => api<void>(`${O}/${id}/members/${identityId}`, { method: 'DELETE' }),
  invite: (id: string, body: { email: string; roles: OrgRole[]; spendLimit?: Money | null }) =>
    api<Invitation>(`${O}/${id}/invitations`, { method: 'POST', body }),
  invitations: (id: string) => api<Invitation[]>(`${O}/${id}/invitations`),
  revokeInvitation: (id: string, invId: string) => api<void>(`${O}/${id}/invitations/${invId}`, { method: 'DELETE' }),
  myInvitations: () => api<Invitation[]>(`${O}/invitations/mine`),
  acceptByToken: (token: string) => api<Organization>(`${O}/invitations/accept`, { method: 'POST', body: { token } }),
  acceptById: (invId: string) => api<Organization>(`${O}/invitations/${invId}/accept`, { method: 'POST' }),
  decline: (invId: string) => api<void>(`${O}/invitations/${invId}/decline`, { method: 'POST' }),
  businessUnits: (id: string) => api<BusinessUnit[]>(`${O}/${id}/business-units`),
  mergeBusinessUnits: (id: string, unitId: string, targetId: string) =>
    api<BusinessUnit[]>(`${O}/${id}/business-units/${unitId}/merge`, { method: 'POST', body: { targetId } }),
  createBusinessUnit: (id: string, name: string) => api<BusinessUnit>(`${O}/${id}/business-units`, { method: 'POST', body: { name } }),
  costCenters: (id: string) => api<CostCenter[]>(`${O}/${id}/cost-centers`),
  legalEntities: (id: string) => api<LegalEntity[]>(`${O}/${id}/legal-entities`),
  createLegalEntity: (id: string, body: LegalEntityInput) => api<LegalEntity>(`${O}/${id}/legal-entities`, { method: 'POST', body }),
  updateLegalEntity: (id: string, entityId: string, body: LegalEntityInput) =>
    api<LegalEntity>(`${O}/${id}/legal-entities/${entityId}`, { method: 'PUT', body }),
  archiveLegalEntity: (id: string, entityId: string) => api<LegalEntity>(`${O}/${id}/legal-entities/${entityId}/archive`, { method: 'POST' }),
  createCostCenter: (id: string, body: { name: string; code: string; businessUnitId?: string | null; quarterlyBudget?: Money | null }) =>
    api<CostCenter>(`${O}/${id}/cost-centers`, { method: 'POST', body }),
}

const F = '/v1/firms'
export const firmApi = {
  mine: () => api<Firm[]>(`${F}/mine`),
  update: (id: string, version: number, body: Partial<Pick<Firm, 'legalName' | 'tradingName' | 'registrationNumber' | 'hqCountry' | 'sizeBand' | 'primaryCategory' | 'website'>>) =>
    api<Firm>(`${F}/${id}`, { method: 'PATCH', body, headers: { 'If-Match': String(version) } }),
  members: (id: string) => api<FirmMember[]>(`${F}/${id}/members`),
  updateMember: (id: string, identityId: string, roles: FirmRole[]) =>
    api<FirmMember>(`${F}/${id}/members/${identityId}`, { method: 'PATCH', body: { roles } }),
  removeMember: (id: string, identityId: string) => api<void>(`${F}/${id}/members/${identityId}`, { method: 'DELETE' }),
  invite: (id: string, email: string, roles: FirmRole[]) => api<Invitation>(`${F}/${id}/invitations`, { method: 'POST', body: { email, roles } }),
  invitations: (id: string) => api<Invitation[]>(`${F}/${id}/invitations`),
  revokeInvitation: (id: string, invId: string) => api<void>(`${F}/${id}/invitations/${invId}`, { method: 'DELETE' }),
  myInvitations: () => api<Invitation[]>(`${F}/invitations/mine`),
  acceptByToken: (token: string) => api<Firm>(`${F}/invitations/accept`, { method: 'POST', body: { token } }),
  acceptById: (invId: string) => api<Firm>(`${F}/invitations/${invId}/accept`, { method: 'POST' }),
  decline: (invId: string) => api<void>(`${F}/invitations/${invId}/decline`, { method: 'POST' }),
  overview: (id: string) => api<FirmOverview>(`${F}/${id}/overview`),
  publicFirm: (id: string) => api<PublicFirm>(`${F}/${id}/public`),
  offerings: (id: string) => api<FirmOffering[]>(`${F}/${id}/offerings`),
  createOffering: (id: string, body: FirmOfferingInput) => api<FirmOffering>(`${F}/${id}/offerings`, { method: 'POST', body }),
  updateOffering: (id: string, offeringId: string, body: Partial<FirmOfferingInput>) =>
    api<FirmOffering>(`${F}/${id}/offerings/${offeringId}`, { method: 'PATCH', body }),
  publishOffering: (id: string, offeringId: string) => api<FirmOffering>(`${F}/${id}/offerings/${offeringId}/publish`, { method: 'POST' }),
  unpublishOffering: (id: string, offeringId: string, reason?: string) =>
    api<FirmOffering>(`${F}/${id}/offerings/${offeringId}/unpublish`, { method: 'POST', body: { reason: reason ?? null } }),
}

export function formatMoney(m: Money | null | undefined): string {
  if (!m) return '—'
  if (!/^[A-Z]{3}$/.test(m.currency ?? '')) return (m.amountMinor / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })
  const amount = fromMinor(m.amountMinor, m.currency)
  const digits = Number.isInteger(amount) ? 0 : minorDigits(m.currency)  // cents only when there are any
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: m.currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount)
}
