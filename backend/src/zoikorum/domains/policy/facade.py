"""Policy facade - CONTRACT. Signatures and DTOs are fixed; implement bodies.

Policy decisions: ALLOW < REQUIRE_APPROVAL < REQUIRE_EXCEPTION < BLOCK.
Most restrictive wins (Handbook 10.3). Every evaluation is persisted and audited.

How callers use it (e.g. proposal acceptance):

    decision = await policy.evaluate(session, PolicyContext(
        org_id=req.organization_id, action=PolicyAction.PROPOSAL_ACCEPT,
        subject_type="Proposal", subject_id=proposal.id,
        actor_identity_id=actor.identity_id,
        attributes={"engagement.valueMinor": 6_000_00, "engagement.currency": "USD", ...}))
    if decision.decision == Decision.BLOCK: raise PolicyBlocked(...)
    if decision.decision == Decision.REQUIRE_APPROVAL:
        # an ApprovalRequest now exists (decision.approval_request_id) and
        # APPROVAL_REQUIRED was emitted. Park the aggregate in a pending state and
        # finish when APPROVAL_GRANTED arrives with matching subjectType/subjectId/action.

Re-evaluating the same (subject, action) after its approval was GRANTED returns
ALLOW (the approval satisfies the rule). Same for a granted, unexpired exception.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession


class Decision:
    ALLOW = "ALLOW"
    REQUIRE_APPROVAL = "REQUIRE_APPROVAL"
    REQUIRE_EXCEPTION = "REQUIRE_EXCEPTION"
    BLOCK = "BLOCK"
    SEVERITY = {ALLOW: 0, REQUIRE_APPROVAL: 1, REQUIRE_EXCEPTION: 2, BLOCK: 3}


class PolicyAction:
    """Actions that domains ask the policy engine about."""

    ENGAGEMENT_ELIGIBILITY = "ENGAGEMENT_ELIGIBILITY"  # buyer -> professional request allowed?
    PROPOSAL_SUBMIT = "PROPOSAL_SUBMIT"  # professional may submit to this buyer?
    PROPOSAL_ACCEPT = "PROPOSAL_ACCEPT"
    CONTRACT_SIGN = "CONTRACT_SIGN"
    CHANGE_ORDER_APPROVE = "CHANGE_ORDER_APPROVE"
    ESCROW_FUND = "ESCROW_FUND"
    MILESTONE_ACCEPT = "MILESTONE_ACCEPT"
    ESCROW_RELEASE = "ESCROW_RELEASE"
    ALL = (ENGAGEMENT_ELIGIBILITY, PROPOSAL_SUBMIT, PROPOSAL_ACCEPT, CONTRACT_SIGN,
           CHANGE_ORDER_APPROVE, ESCROW_FUND, MILESTONE_ACCEPT, ESCROW_RELEASE)


class Attr:
    """Standard attribute keys for PolicyContext.attributes (rules reference these)."""

    ENGAGEMENT_VALUE_MINOR = "engagement.valueMinor"
    ENGAGEMENT_CURRENCY = "engagement.currency"
    ENGAGEMENT_TYPE = "engagement.type"  # ADVISORY|PROJECT|RETAINER|FRACTIONAL
    ENGAGEMENT_CATEGORY = "engagement.category"  # taxonomy category slug
    MARKET_SPECIALIZATION = "market.specialization"  # signing and funding: what the request was about
    MARKET_DELIVERY = "market.delivery"  # REMOTE | ONSITE | HYBRID
    MARKET_WORK_COUNTRY = "market.workCountry"  # where on-site work is done, when the request says
    ENGAGEMENT_SPECIALIZATION = "engagement.specialization"
    PRO_COUNTRY = "professional.country"
    ENGAGEMENT_CROSS_BORDER = "engagement.crossBorder"  # bool
    ENGAGEMENT_REGULATED = "engagement.regulated"  # bool (taxonomy flag)
    PRO_ID = "professional.id"
    PRO_TIER = "professional.tier"  # "A"|"B"|"C"
    PRO_DIMENSIONS = "professional.dimensions"  # dict dimension->status (trust facade)
    PRO_JURISDICTIONS = "professional.jurisdictions"  # list ISO-2 served
    PRO_LICENSED = "professional.licensedJurisdictions"
    PRO_RESTRICTED = "professional.restricted"  # bool, active enforcement restriction on the professional (profile or person)
    BUYER_RESTRICTED = "buyer.restricted"  # bool, the buyer organisation or the person acting for it is suspended from engagements
    BUYER_COUNTRY = "buyer.country"
    BUYER_ORG_TYPE = "buyer.orgType"
    COST_CENTER_ID = "buyer.costCenterId"
    AMOUNT_MINOR = "action.amountMinor"  # amount this specific action moves (release, milestone)


TIER_RANK = {"C": 0, "B": 1, "A": 2}


@dataclass(frozen=True)
class PolicyContext:
    org_id: uuid.UUID | None
    action: str
    subject_type: str
    subject_id: uuid.UUID
    actor_identity_id: uuid.UUID | None
    attributes: dict[str, Any] = field(default_factory=dict)
    pinned_policy_version_id: uuid.UUID | None = None  # engagements keep the version they started with


@dataclass(frozen=True)
class PolicyReason:
    code: str  # e.g. POLICY_BLOCKED_MINIMUM_TRUST_TIER
    message: str  # plain language, shown to users ("Why?")
    policy_id: uuid.UUID | None = None
    rule_id: str | None = None


@dataclass(frozen=True)
class PolicyDecision:
    decision: str
    reasons: tuple[PolicyReason, ...]
    policy_profile_id: uuid.UUID | None
    policy_version_id: uuid.UUID | None
    policy_version_label: str  # e.g. "platform-default@1" or "<profile name>@v4" - goes into audit
    evaluation_id: uuid.UUID
    approval_request_id: uuid.UUID | None = None
    exception_request_id: uuid.UUID | None = None

    @property
    def allowed(self) -> bool:
        return self.decision == Decision.ALLOW

    @property
    def first_reason(self) -> PolicyReason | None:
        return self.reasons[0] if self.reasons else None


@dataclass(frozen=True)
class ProfileSettings:
    """Structured settings of the effective policy profile for an org."""

    policy_profile_id: uuid.UUID | None
    policy_version_id: uuid.UUID | None
    policy_version_label: str
    min_trust_tier: str = "B"
    required_dimensions: tuple[str, ...] = ("identity",)
    allowed_jurisdictions: tuple[str, ...] | None = None
    escrow_required: bool = True
    partial_release_allowed: bool = True
    # Deadlines are always filled from the platform configuration first (service.platform_deadlines), then from the
    # profile; these placeholders are never the effective values.
    acceptance_window_days: int = 0
    auto_accept_after_days: int | None = None  # None => never auto-accept
    signature_deadline_days: int = 0
    dispute_evidence_days: int = 0
    direct_resolution_business_days: int = 0
    challenge_window_days: int = 0  # accepted milestones may be disputed within this window; their payment waits for it
    required_clauses: tuple[str, ...] = ("CONFIDENTIALITY", "IP_OWNERSHIP", "TERMINATION", "GOVERNING_LAW")
    allowed_currencies: tuple[str, ...] | None = None
    step_up_for_approvals: bool = True
    auto_dispute_missed_deadline: bool = False
    auto_dispute_rejection_count: int | None = None
    auto_dispute_compliance_flag: bool = False
    dispute_mediation_above_minor: int | None = None  # direct settlements above this go to a mediator
    dispute_legal_review_above_minor: int | None = None  # the buyer's settlement above this needs a Legal Reviewer
    dispute_escalation_roles: tuple[str, ...] | None = None
    dispute_retention_years: int | None = None  # org roles that may escalate; None => any dispute decider
    # Payment rules (escrow stays mandatory): milestone shape, and how retainer cycles are funded.
    milestone_max_share_percent: int | None = None
    milestone_acceptance_criteria_required: bool = False
    retainer_auto_fund_allowed: bool = True
    retainer_cycle_approval: bool = False
    retainer_cycle_approval_role: str = "APPROVER"
    # Exceptions: roles that may request (None => any member) and decide (None => EXCEPTION_AUTHORITY).
    exception_request_roles: tuple[str, ...] | None = None
    exception_approver_roles: tuple[str, ...] | None = None


@dataclass(frozen=True)
class ApprovalSummary:
    id: uuid.UUID
    org_id: uuid.UUID | None
    subject_type: str
    subject_id: uuid.UUID
    action: str
    status: str  # PENDING|GRANTED|DENIED|EXPIRED|CANCELLED


async def evaluate(session: AsyncSession, ctx: PolicyContext) -> PolicyDecision:
    from zoikorum.domains.policy import service
    return await service.evaluate(session, ctx)


async def get_settings_for_org(
    session: AsyncSession, org_id: uuid.UUID | None, pinned_version_id: uuid.UUID | None = None
) -> ProfileSettings:
    """Effective settings; platform defaults when the org has no active profile."""
    from zoikorum.domains.policy import service
    return await service.settings_for_org(session, org_id, pinned_version_id)


async def get_approval(session: AsyncSession, approval_id: uuid.UUID) -> ApprovalSummary | None:
    from zoikorum.domains.policy.models import ApprovalRequest
    request = await session.get(ApprovalRequest, approval_id)
    return ApprovalSummary(request.id, request.organization_id, request.subject_type,
        request.subject_id, request.action, request.status) if request else None


async def search_eligibility(session: AsyncSession, org_id: uuid.UUID | None) -> dict[str, Any]:
    """Filter that search must apply for a buyer org:
    {"minTier": "B", "requiredDimensions": [...], "jurisdictions": [...]|None}"""
    from zoikorum.domains.policy import service
    profile, version = await service.effective_version(session, org_id)
    if not version:
        return {"minTier": "C", "requiredDimensions": [], "jurisdictions": None}
    return {"minTier": version.settings["minTrustTier"],
        "requiredDimensions": version.settings["requiredDimensions"],
        "jurisdictions": version.settings.get("allowedJurisdictions")}


async def commercial_context(session, *, org_id, professional_id, action, subject_type,
    subject_id, actor_identity_id, amount=0, currency=None, engagement_type=None,
    specialization=None, cost_center_id=None, pinned_version_id=None, extra=None, platform_default_pinned=False):
    """Gather authoritative cross-domain facts; callers never accept these from a client."""
    from zoikorum.domains.policy import service
    attrs = await service.attributes_for(session, org_id, professional_id, amount=amount,
        currency=currency, engagement_type=engagement_type, specialization=specialization,
        cost_center_id=cost_center_id, extra=extra, actor_identity_id=actor_identity_id)
    if platform_default_pinned:
        attrs["policy.platformDefaultPinned"] = True
    return PolicyContext(org_id, action, subject_type, subject_id, actor_identity_id, attrs, pinned_version_id)


async def require_allowed(session: AsyncSession, ctx: PolicyContext) -> PolicyDecision:
    from zoikorum.shared.errors import ApprovalRequired, ExceptionRequired, PolicyBlocked
    result = await evaluate(session, ctx)
    if result.allowed:
        return result
    reason = result.first_reason
    extra = {"organizationId": str(ctx.org_id), "subjectType": ctx.subject_type,
        "subjectId": str(ctx.subject_id), "action": ctx.action,
        "approvalRequestId": str(result.approval_request_id) if result.approval_request_id else None,
        "policyVersionLabel": result.policy_version_label}
    error = {Decision.BLOCK: PolicyBlocked, Decision.REQUIRE_APPROVAL: ApprovalRequired,
        Decision.REQUIRE_EXCEPTION: ExceptionRequired}[result.decision]
    # A block says which rule it was (e.g. POLICY_BLOCKED_MINIMUM_TRUST_TIER), so screens can say what to do next.
    code = reason.code if reason and result.decision == Decision.BLOCK and reason.code.startswith("POLICY_BLOCKED") else None
    raise error(reason.message if reason else "Organization policy requires authorization", code=code, extra=extra)


async def contract_terms(session: AsyncSession, org_id: uuid.UUID, version_id: uuid.UUID, jurisdiction: str | None = None) -> dict:
    """Governing law and clause texts for a contract generated under this policy version. A regional contract variant
    whose countries include the contracting jurisdiction (default: the organisation's country) overrides the profile's
    own governing law and clause texts; the variant chosen is named in ``contractVariant``."""
    from zoikorum.domains.policy import service
    return await service.contract_terms(session, org_id, version_id, jurisdiction)


async def exception_roles(session: AsyncSession, org_id: uuid.UUID | None, version_id: uuid.UUID | None) -> dict:
    """{"request": [...] | None (any member), "approve": [...]} for exceptions under this policy version."""
    from zoikorum.domains.policy import service
    return await service.exception_roles(session, org_id, version_id)


async def engagement_indicators(session: AsyncSession, org_id: uuid.UUID, contract_ids: list[uuid.UUID]) -> dict[uuid.UUID, dict]:
    """Live policy indicators per contract of this organisation: risk level, exception flag, approval-chain progress."""
    from zoikorum.domains.policy import indicators
    return await indicators.for_contracts(session, org_id, contract_ids)


async def engagement_evidence(session: AsyncSession, org_id: uuid.UUID, subject_ids: list[uuid.UUID]) -> dict:
    """Policy evidence for an engagement record: {"approvals": [...], "exceptions": [...], "eligibility": [...]} for
    the given subjects (request, proposal, contract, milestones, escrow account)."""
    from zoikorum.domains.policy import indicators
    return await indicators.evidence(session, org_id, subject_ids)


async def record_ids(session: AsyncSession, org_id: uuid.UUID, subject_ids: list[uuid.UUID]) -> list[str]:
    """Approval and exception request ids about these subjects (their audit rows belong in the engagement's activity)."""
    from zoikorum.domains.policy import indicators
    return await indicators.record_ids(session, org_id, subject_ids)


async def continuation_actor(session, payload):
    """Rehydrate the original requester without inventing elevated authentication."""
    from zoikorum.domains.identity import facade as identity
    from zoikorum.domains.admin import facade as admin
    from zoikorum.shared.auth import Actor
    raw = payload.get("requesterIdentityId")
    if not raw:
        return None
    iid = uuid.UUID(str(raw))
    account = await identity.get_identity(session, iid)
    if not account or account.status != "ACTIVE" or set(await admin.active_restrictions(session, "IDENTITY", iid)).intersection({"SUSPEND_ACCOUNT", "OFFBOARD"}):
        return None
    return Actor(identity_id=iid, session_id=None, email=account.email)


async def preview(session: AsyncSession, ctx: PolicyContext) -> PolicyDecision:
    """What the policy would decide, without creating approval requests (a dry run, recorded as such)."""
    from zoikorum.domains.policy import service
    return await service.evaluate(session, ctx, dry_run=True)


async def approval_bottlenecks(session: AsyncSession, since, until) -> dict:
    """Platform-wide approval waits per step for requests raised in the period (staff KPIs): requests, pending now, per
    step the median wait and what still waits, and the slowest step."""
    from zoikorum.domains.policy import insights

    return await insights.step_waits(session, since, until)
