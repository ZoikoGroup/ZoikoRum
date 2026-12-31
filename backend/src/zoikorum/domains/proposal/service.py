"""Proposal domain: buyer requests -> professional proposals -> buyer decision (RFP wireframe, BUILD_SPEC s.proposal).

Zoikorum is not a job board (Homepage wireframe): a buyer sends a structured request to professionals they chose
(one, or several to compare), and each answers with a structured proposal or declines with a reason.

Until the policy domain exists, the platform baseline applies (BUILD_SPEC s.policy): restricted professionals cannot
be engaged, and tier C professionals cannot submit or have a proposal accepted. An accepting member's own spend limit
is respected; organisation approval workflows arrive with the policy domain.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import date, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from zoikorum.config import get_settings
from zoikorum.domains.admin import facade as admin_facade
from zoikorum.domains.buyer import facade as buyer_facade
from zoikorum.domains.escrow import facade as escrow_facade
from zoikorum.domains.identity import facade as identity_facade
from zoikorum.domains.policy import facade as policy_facade
from zoikorum.domains.professional import facade as professional_facade
from zoikorum.domains.proposal.models import Proposal, ProposalRequest
from zoikorum.domains.proposal.schemas import (
    FeeQuoteOut,
    Budget, CancelIn, DeclineIn, Delta, ProfessionalBrief, ProposalAttachmentsIn, ProposalBrief, ProposalIn, ProposalOut,
    ProposalReadinessOut, RejectIn, RequestIn, RequestOut, RequestSummaryOut, RevisionIn, ScopeChangeIn, ScopeDecisionIn,
    SuccessCriteria,
)
from zoikorum.domains.trust import facade as trust_facade
from zoikorum.shared import clock, deadlines, fx
from zoikorum.shared.auth import Actor, OrgRole
from zoikorum.shared.currencies import major, minor_digits, money_text
from zoikorum.shared.errors import Conflict, Forbidden, NotFound, PolicyBlocked, ValidationFailed
from zoikorum.shared.event_catalog import E
from zoikorum.shared.events import record_audit, record_event
from zoikorum.shared.http import expect_version, page_of, paginate
from zoikorum.shared.money import MoneyDTO
from zoikorum.shared.relay import cancel_timer, schedule_timer
from zoikorum.shared.trust_light import light
from zoikorum.shared.state_machine import StateMachine
from zoikorum.shared.uploads import file_out, find_file, read_file, store_uploads

REQUEST_STATES = StateMachine("ProposalRequest", {
    "DRAFT": {"OPEN", "CANCELLED"},
    "OPEN": {"PROPOSAL_RECEIVED", "DECLINED", "CANCELLED", "CLOSED"},
    "PROPOSAL_RECEIVED": {"CLOSED", "CANCELLED"},
    "CLOSED": set(),
    "DECLINED": set(),
    "CANCELLED": set(),
})
PROPOSAL_STATES = StateMachine("Proposal", {
    "DRAFT": {"SUBMITTED", "WITHDRAWN", "REJECTED"},
    "SUBMITTED": {"UNDER_REVIEW", "REVISION_REQUESTED", "PENDING_APPROVAL", "ACCEPTED", "REJECTED", "WITHDRAWN", "EXPIRED"},
    "UNDER_REVIEW": {"REVISION_REQUESTED", "PENDING_APPROVAL", "ACCEPTED", "REJECTED", "WITHDRAWN", "EXPIRED"},
    "REVISION_REQUESTED": {"SUBMITTED", "REJECTED", "WITHDRAWN", "EXPIRED"},
    "PENDING_APPROVAL": {"ACCEPTED", "REJECTED", "EXPIRED"},
    "ACCEPTED": set(),
    "REJECTED": set(),
    "WITHDRAWN": set(),
    "EXPIRED": set(),
})
OPEN_REQUEST = ("DRAFT", "OPEN", "PROPOSAL_RECEIVED")
LIVE_PROPOSAL = ("SUBMITTED", "UNDER_REVIEW", "REVISION_REQUESTED", "PENDING_APPROVAL")
DECIDERS = (OrgRole.REQUESTER, OrgRole.APPROVER)
POLICY_LABEL = "platform-default@1"
TIMER_EXPIRY = "proposal.expiry"
TIMER_REQUEST_REMINDER = "proposal.request_reminder"  # a day before the answer is due
TIMER_REQUEST_DUE = "proposal.request_due"  # the time to answer passed with no proposal
DURATION_DAYS = {"ONE_TWO_WEEKS": (7, 14), "THREE_SIX_WEEKS": (15, 42), "TWO_THREE_MONTHS": (43, 92),
                 "THREE_SIX_MONTHS": (93, 183), "ONGOING": (1, 100_000)}
DURATION_LABEL = {"ONE_TWO_WEEKS": "1–2 weeks", "THREE_SIX_WEEKS": "3–6 weeks", "TWO_THREE_MONTHS": "2–3 months",
                  "THREE_SIX_MONTHS": "3–6 months", "ONGOING": "Ongoing"}


# ---- Helpers -----------------------------------------------------------------

def _today() -> date:
    return clock.now().date()


def _money(minor: int, currency: str) -> str:
    whole = minor % 10 ** minor_digits(currency) == 0
    return f"{currency} {major(minor, currency):,.0f}" if whole else money_text(minor, currency)


def respond_by(r: ProposalRequest):
    return r.sent_at + timedelta(hours=get_settings().request_response_hours) if r.sent_at else None


async def _schedule_answer_timers(session: AsyncSession, r: ProposalRequest) -> None:
    due = respond_by(r)
    if due - timedelta(hours=24) > clock.now():
        await schedule_timer(session, TIMER_REQUEST_REMINDER, str(r.id), due - timedelta(hours=24), {"requestId": str(r.id)})
    await schedule_timer(session, TIMER_REQUEST_DUE, str(r.id), due, {"requestId": str(r.id)})


async def request_reminder(session: AsyncSession, payload: dict) -> None:
    r = await session.get(ProposalRequest, uuid.UUID(payload["requestId"]))
    if r is not None and r.status == "OPEN":
        _req_evt(session, E.PROPOSAL_REQUEST_REMINDER, r, audience="PROFESSIONAL", respondBy=respond_by(r),
                 message=f"Please answer by {respond_by(r):%d %b %Y %H:%M} UTC: send a proposal, or decline so the buyer "
                         "can look elsewhere.")


async def request_due(session: AsyncSession, payload: dict) -> None:
    r = await session.get(ProposalRequest, uuid.UUID(payload["requestId"]))
    if r is not None and r.status == "OPEN":
        pro = await professional_facade.get_professional(session, r.professional_id)
        name = pro.display_name if pro else "The professional"
        _req_evt(session, E.PROPOSAL_REQUEST_UNANSWERED, r, audience="BUYER",
                 message=f"{name} has not answered your request yet. You can wait, send a message, or ask similar "
                         "professionals from Find professionals.")


def _req_evt(session: AsyncSession, event_type: str, r: ProposalRequest, **extra) -> None:
    record_event(session, event_type, aggregate_type="ProposalRequest", aggregate_id=r.id, tenant_id=r.organization_id,
                 payload={"requestId": r.id, "groupId": r.group_id, "organizationId": r.organization_id,
                          "buyerIdentityId": r.buyer_identity_id, "professionalId": r.professional_id, **extra})


def _prop_evt(session: AsyncSession, event_type: str, p: Proposal, **extra) -> None:
    record_event(session, event_type, aggregate_type="Proposal", aggregate_id=p.id, tenant_id=p.organization_id,
                 payload={"proposalId": p.id, "requestId": p.request_id, "organizationId": p.organization_id,
                          "professionalId": p.professional_id, **extra}, policy_version=POLICY_LABEL)


async def _request(session: AsyncSession, request_id: uuid.UUID, lock: bool = False) -> ProposalRequest:
    r = await session.get(ProposalRequest, request_id, with_for_update=lock)
    if r is None:
        raise NotFound("Request not found")
    return r


async def _proposal(session: AsyncSession, proposal_id: uuid.UUID, lock: bool = False) -> Proposal:
    p = await session.get(Proposal, proposal_id, with_for_update=lock)
    if p is None:
        raise NotFound("Proposal not found")
    return p


async def _my_professional_id(session: AsyncSession, actor: Actor) -> uuid.UUID | None:
    pro = await professional_facade.get_professional_by_identity(session, actor.identity_id)
    return pro.id if pro else None


async def _buyer_roles(session: AsyncSession, actor: Actor, org_id: uuid.UUID) -> frozenset[str]:
    """Live membership from the buyer domain, so a token issued before the organisation existed still works."""
    return await buyer_facade.get_member_roles(session, org_id, actor.identity_id)


async def _viewer(session: AsyncSession, actor: Actor, r: ProposalRequest) -> str:
    if await _buyer_roles(session, actor, r.organization_id):
        return "BUYER"
    if r.status != "DRAFT" and r.professional_id == await _my_professional_id(session, actor):
        return "PROFESSIONAL"
    raise NotFound("Request not found")


async def _require_buyer(session: AsyncSession, actor: Actor, org_id: uuid.UUID, *roles: str) -> frozenset[str]:
    have = await _buyer_roles(session, actor, org_id)
    if not have:
        raise NotFound("Request not found")
    if roles and not have.intersection(roles):
        names = " or ".join(r.replace("_", " ").title() for r in roles)
        raise Forbidden(f"This needs the {names} role in your organisation", code="ROLE_REQUIRED")
    return have


async def _require_owner(session: AsyncSession, actor: Actor, professional_id: uuid.UUID) -> None:
    if await _my_professional_id(session, actor) != professional_id:
        raise NotFound("Not found")


def _restricted(trust: trust_facade.TrustSnapshot) -> bool:
    return trust.dimensions.get("restrictions") == "FLAGGED"


def _check_requestable(pro: professional_facade.ProfessionalSummary, trust: trust_facade.TrustSnapshot) -> None:
    if pro.status != "PUBLISHED":
        raise PolicyBlocked(f"{pro.display_name} is not accepting requests right now", code="PROFESSIONAL_NOT_AVAILABLE")
    if _restricted(trust):
        raise PolicyBlocked(f"{pro.display_name} cannot be engaged while a restriction is under review",
                            code="POLICY_BLOCKED_RESTRICTIONS")


async def nudge_verification(professional_id: uuid.UUID, identity_id: uuid.UUID, needed: str, request_id: uuid.UUID) -> None:
    """Recorded on its own, because the refused action itself is rolled back."""
    from zoikorum.shared.db import session_factory

    async with session_factory()() as s, s.begin():
        record_event(s, E.TRUST_TIER_NUDGE, aggregate_type="Professional", aggregate_id=professional_id,
                     payload={"identityId": identity_id, "professionalId": professional_id, "requiredTier": needed,
                              "requestId": request_id, "audience": "PROFESSIONAL",
                              "message": f"This buyer needs the {light(needed)} trust light before a proposal can be sent. Complete the "
                                         "missing checks under Verification; your proposal stays saved as a draft."})


def _check_tier(trust: trust_facade.TrustSnapshot, who: str) -> None:
    if _restricted(trust):
        raise PolicyBlocked(f"{who} cannot be engaged while a restriction is under review", code="POLICY_BLOCKED_RESTRICTIONS")
    if trust.tier == "C":
        raise PolicyBlocked(f"{who} must reach Amber (identity verified) before a proposal can be sent or accepted",
                            code="POLICY_BLOCKED_MINIMUM_TRUST_TIER")


async def _check_regulated(session: AsyncSession, r, trust: trust_facade.TrustSnapshot, who: str) -> None:
    """Regulated work (audit, tax filing, regulatory reporting...) needs tier A (Green light), whatever the buyer's own policy says."""
    from zoikorum.domains.marketplace import facade as marketplace_facade

    if not r.specialization or trust.tier == "A":
        return
    info = (await marketplace_facade.get_specializations(session, [r.specialization])).get(r.specialization)
    if info and info.regulated:
        raise PolicyBlocked(f"{who} must reach Green (fully verified) before taking regulated work ({info.name})",
                            code="POLICY_BLOCKED_MINIMUM_TRUST_TIER")


def _conflict(served: set[str], org) -> bool:
    """Professional not eligible for the buyer's region (RFP s.16): flagged early, blocked at agreement.
    A professional with no served countries listed is treated as unrestricted."""
    return bool(served) and org is not None and org.country.upper() not in {s.upper() for s in served}


def _budget(r: ProposalRequest) -> Budget | None:
    if r.budget_max_minor is None or r.budget_currency is None:
        return None
    return Budget(minMinor=r.budget_min_minor, maxMinor=r.budget_max_minor, currency=r.budget_currency)


def _success(r: ProposalRequest) -> SuccessCriteria:
    return SuccessCriteria(definition=r.success_definition, measures=list(r.success_measures or []))


def _total(p: Proposal) -> MoneyDTO:
    return MoneyDTO(amountMinor=p.total_minor, currency=p.currency)


async def _org_zone(session: AsyncSession, org_id: uuid.UUID) -> str | None:
    """The buyer's time zone: a proposal is valid until the end of its last day there (shared/deadlines.py)."""
    org = await buyer_facade.get_organization(session, org_id)
    return deadlines.known_zone(org.time_zone) if org else None


def _past_validity(p: Proposal, zone: str | None) -> bool:
    return p.valid_until is not None and p.valid_until < deadlines.local_date(clock.now(), zone)


def _expired(p: Proposal, zone: str | None) -> bool:
    return p.status == "EXPIRED" or (p.status in LIVE_PROPOSAL and _past_validity(p, zone))


async def _briefs(session: AsyncSession, ids: list[uuid.UUID]) -> dict[uuid.UUID, ProfessionalBrief]:
    pros = await professional_facade.get_professionals(session, ids)
    trusts = await trust_facade.get_trust_many(session, ids)
    out = {}
    for pid in ids:
        p = pros.get(pid)
        out[pid] = ProfessionalBrief(id=pid, displayName=p.display_name if p else "Professional", headline=p.headline if p else None,
                                     photoUrl=p.photo_url if p else None, tier=trusts[pid].tier, country=p.country if p else None)
    return out


async def _requests_out(session: AsyncSession, actor: Actor, rows: list[ProposalRequest], viewer: str | None = None) -> list[RequestOut]:
    if not rows:
        return []
    briefs = await _briefs(session, list({r.professional_id for r in rows}))
    buyers = await identity_facade.get_identities(session, list({r.buyer_identity_id for r in rows}))
    orgs = {oid: await buyer_facade.get_organization(session, oid) for oid in {r.organization_id for r in rows}}
    served = {pid: set(p.jurisdictions_served) for pid, p in
              (await professional_facade.get_professionals(session, list({r.professional_id for r in rows}))).items()}
    props = {p.request_id: p for p in (await session.scalars(
        select(Proposal).where(Proposal.request_id.in_([r.id for r in rows])))).all()}
    sizes = dict((await session.execute(
        select(ProposalRequest.group_id, func.count()).where(ProposalRequest.group_id.in_({r.group_id for r in rows}))
        .group_by(ProposalRequest.group_id))).all())
    my_pro = await _my_professional_id(session, actor)
    zones = {oid: deadlines.known_zone(o.time_zone) for oid, o in orgs.items() if o}
    out = []
    for r in rows:
        role = viewer or ("PROFESSIONAL" if r.professional_id == my_pro and r.buyer_identity_id != actor.identity_id else "BUYER")
        hidden = role == "PROFESSIONAL" and r.nda_required and r.nda_accepted_at is None
        p = props.get(r.id)
        if p and role == "BUYER" and p.status == "DRAFT":
            p = None  # buyers never see a professional's unsent draft
        out.append(RequestOut(
            id=r.id, groupId=r.group_id, organizationId=r.organization_id, costCenterId=r.cost_center_id,
            legalEntityId=r.legal_entity_id,
            organizationName=orgs[r.organization_id].name if orgs.get(r.organization_id) else None,
            buyerIdentityId=r.buyer_identity_id, buyerName=buyers[r.buyer_identity_id].display_name if r.buyer_identity_id in buyers else None,
            professional=briefs[r.professional_id], offeringId=r.offering_id, service=r.service, specialization=r.specialization,
            engagementType=r.engagement_type, businessContext=r.business_context, detailsHidden=hidden,
            objective=None if hidden else r.objective, details=None if hidden else r.details,
            location=None if hidden else r.location, workCountry=None if hidden else r.work_country, attachments=[] if hidden else [file_out(a) for a in r.attachments],
            desiredStartDate=r.desired_start_date, estimatedDuration=r.estimated_duration, budget=_budget(r),
            deliveryMode=r.delivery_mode, ndaRequired=r.nda_required, ndaAccepted=r.nda_accepted_at is not None,
            status=r.status, sentAt=r.sent_at, respondBy=respond_by(r), closedAt=r.closed_at, reasonCode=r.reason_code,
            reasonNote=r.reason_note,
            proposal=ProposalBrief(id=p.id, status="EXPIRED" if _expired(p, zones.get(r.organization_id)) else p.status, total=_total(p),
                                   submittedAt=p.submitted_at, validUntil=p.valid_until) if p else None,
            groupSize=sizes.get(r.group_id, 1), deliverables=[] if hidden else r.deliverables,
            customDeliverables=[] if hidden else (r.custom_deliverables or []), dependencies=[] if hidden else r.dependencies,
            pricingPreferences=r.pricing_preferences, paymentCadence=r.payment_cadence,
            successCriteria=SuccessCriteria() if hidden else _success(r),
            jurisdictionConflict=_conflict(served.get(r.professional_id, set()), orgs.get(r.organization_id)),
            viewerRole=role, createdAt=r.created_at, version=r.version,
        ))
    return out


def _deltas(r: ProposalRequest, p: Proposal) -> list[Delta]:
    out: list[Delta] = []
    b = _budget(r)
    if b and p.milestones:
        requested = (f"{_money(b.minMinor, b.currency)} – {_money(b.maxMinor, b.currency)}" if b.minMinor
                     else f"Up to {_money(b.maxMinor, b.currency)}")
        if b.currency != p.currency:
            status = "CHANGED"
        elif p.total_minor > b.maxMinor:
            status = "ABOVE"
        elif b.minMinor and p.total_minor < b.minMinor:
            status = "BELOW"
        else:
            status = "WITHIN"
        out.append(Delta(field="price", label="Price vs budget", requested=requested, proposed=_money(p.total_minor, p.currency), status=status))
    if p.start_date:
        s = "MATCH" if p.start_date == r.desired_start_date else "EARLIER" if p.start_date < r.desired_start_date else "LATER"
        out.append(Delta(field="startDate", label="Start date", requested=r.desired_start_date.isoformat(), proposed=p.start_date.isoformat(), status=s))
    if p.start_date and p.end_date:
        days = (p.end_date - p.start_date).days + 1
        lo, hi = DURATION_DAYS[r.estimated_duration]
        s = "WITHIN" if lo <= days <= hi else "BELOW" if days < lo else "ABOVE"
        out.append(Delta(field="duration", label="Duration", requested=DURATION_LABEL[r.estimated_duration], proposed=f"{days} days", status=s))
    changes = p.scope_changes or []
    if changes:
        counts = {s: sum(1 for c in changes if c.get("status") == s) for s in ("ACCEPTED", "PENDING", "REJECTED")}
        parts = [f"{n} {s.lower()}" for s, n in counts.items() if n]
        proposed = f"{len(changes)} suggested change{'s' if len(changes) > 1 else ''} ({', '.join(parts)})"
    else:
        proposed = ("Adjusted" + (f": {p.scope_notes}" if p.scope_notes else "")) if p.scope_alignment == "ADJUSTED" else "Confirmed"
    out.append(Delta(field="scope", label="Scope", requested="As requested", proposed=proposed,
                     status="CHANGED" if p.scope_alignment == "ADJUSTED" or changes else "MATCH"))
    return out


def _pending_changes(p: Proposal) -> int:
    return sum(1 for c in p.scope_changes or [] if c.get("status") == "PENDING")


def _readiness(p: Proposal, conflict: bool, zone: str | None) -> ProposalReadinessOut:
    """Governance signals for the buyer's proposal card: can a contract be generated, is payment protected, is it on record."""
    pending, missing = _pending_changes(p), _completeness(p, zone)
    if _expired(p, zone):
        ready, note = False, "This proposal has expired"
    elif conflict:
        ready, note = False, "The professional does not serve your country, so no contract can be agreed"
    elif p.status == "REVISION_REQUESTED":
        ready, note = False, "Waiting for the revised proposal"
    elif pending:
        ready, note = False, f"Decide the {pending} suggested scope change{'s' if pending > 1 else ''} first"
    elif missing:
        ready, note = False, "Incomplete: " + "; ".join(missing)
    else:
        ready, note = True, "Complete terms: the contract is generated from them when you accept"
    n = len(p.milestones or [])
    protected = n > 0 and p.total_minor > 0
    return ProposalReadinessOut(
        contractReady=ready, contractReadyNote=note, paymentProtection=protected,
        paymentProtectionNote=(f"{n} milestone{'s' if n > 1 else ''}, each funded into escrow before work starts and released "
                               "only when you accept it") if protected else "No priced milestones yet",
        auditRecord=p.submitted_at is not None,
        auditRecordNote="The submitted terms are on the audit record; accepting fingerprints them into the contract"
        if p.submitted_at else "Not submitted yet")


async def _proposals_out(session: AsyncSession, rows: list[Proposal]) -> list[ProposalOut]:
    if not rows:
        return []
    briefs = await _briefs(session, list({p.professional_id for p in rows}))
    reqs = {r.id: r for r in (await session.scalars(select(ProposalRequest).where(ProposalRequest.id.in_([p.request_id for p in rows])))).all()}
    pros = await professional_facade.get_professionals(session, list({p.professional_id for p in rows}))
    orgs = {oid: await buyer_facade.get_organization(session, oid) for oid in {p.organization_id for p in rows}}

    zones = {oid: deadlines.known_zone(o.time_zone) for oid, o in orgs.items() if o}

    def conflict(p: Proposal) -> bool:
        pro = pros.get(p.professional_id)
        return _conflict(set(pro.jurisdictions_served) if pro else set(), orgs.get(p.organization_id))

    return [ProposalOut(
        id=p.id, requestId=p.request_id, groupId=reqs[p.request_id].group_id, organizationId=p.organization_id,
        professional=briefs[p.professional_id], status="EXPIRED" if _expired(p, zones.get(p.organization_id)) else p.status, summary=p.summary,
        scopeAlignment=p.scope_alignment, scopeNotes=p.scope_notes, deliverables=p.deliverables, milestones=p.milestones,
        pricingModel=p.pricing_model, currency=p.currency, total=_total(p), feeQuote=_fee_out(p), startDate=p.start_date, endDate=p.end_date, assumptions=p.assumptions,
        exclusions=p.exclusions, validUntil=p.valid_until, expired=_expired(p, zones.get(p.organization_id)), revisionRequests=p.revision_requests,
        revisionCount=p.revision_count, submittedAt=p.submitted_at, decidedAt=p.decided_at, reasonCode=p.reason_code,
        reasonNote=p.reason_note, termsHash=p.terms_hash, deltas=_deltas(reqs[p.request_id], p),
        scopeChanges=p.scope_changes or [], successCriteria=_success(reqs[p.request_id]), readiness=_readiness(p, conflict(p), zones.get(p.organization_id)),
        attachments=[file_out(a) for a in p.attachments or []],
        createdAt=p.created_at, updatedAt=p.updated_at, version=p.version,
    ) for p in rows]


def _close_request(r: ProposalRequest, status: str, reason: str) -> None:
    REQUEST_STATES.assert_can(r.status, status)
    r.status = status
    r.closed_at = clock.now()
    r.reason_code = reason


async def _end_proposal(session: AsyncSession, p: Proposal, status: str, reason: str | None, actor: Actor | None,
                        note: str | None = None) -> None:
    PROPOSAL_STATES.assert_can(p.status, status)
    p.status = status
    p.decided_at = clock.now()
    p.decided_by = actor.identity_id if actor else None
    p.reason_code = reason
    p.reason_note = note
    await cancel_timer(session, TIMER_EXPIRY, str(p.id))
    event = {"REJECTED": E.PROPOSAL_REJECTED, "WITHDRAWN": E.PROPOSAL_WITHDRAWN, "EXPIRED": E.PROPOSAL_EXPIRED}.get(status)
    if event:
        _prop_evt(session, event, p, reasonCode=reason)


# ---- Buyer: requests -------------------------------------------------------------

NEED_DELIVERABLE = "Add at least one deliverable: what you expect to receive (e.g. \"Audited financial statements\")."


async def create_requests(session: AsyncSession, actor: Actor, body: RequestIn) -> list[RequestOut]:
    await admin_facade.require_on(session, "NEW_REQUESTS")
    await _require_buyer(session, actor, body.organizationId, OrgRole.REQUESTER)
    org = await buyer_facade.get_organization(session, body.organizationId)
    if body.costCenterId:
        center = await buyer_facade.get_cost_center(session, body.costCenterId)
        if center is None or center.organization_id != body.organizationId:
            raise NotFound("Cost center not found in this organization")
    if org is None or org.status != "ACTIVE":
        raise Forbidden("This organisation cannot send requests", code="ORGANIZATION_INACTIVE")
    entity = await buyer_facade.contracting_entity(session, body.organizationId, body.legalEntityId)
    if not body.draft and not body.acknowledged:
        raise ValidationFailed("Confirm that you understand Zoikorum facilitates the engagement but does not provide the "
                               "professional services", code="ACKNOWLEDGEMENT_REQUIRED")
    if not body.draft and not body.deliverables:
        raise ValidationFailed(NEED_DELIVERABLE, code="DELIVERABLES_REQUIRED")
    if body.desiredStartDate < _today():
        raise ValidationFailed("The desired start date cannot be in the past", code="START_DATE_IN_PAST")

    pros = await professional_facade.get_professionals(session, body.professionalIds)
    trusts = await trust_facade.get_trust_many(session, body.professionalIds)
    mine = await _my_professional_id(session, actor)
    for pid in body.professionalIds:
        if pid not in pros:
            raise NotFound("Professional not found")
        if pid == mine:
            raise ValidationFailed("You cannot request a proposal from yourself", code="SELF_REQUEST")
        _check_requestable(pros[pid], trusts[pid])
    if body.offeringId:
        off = await professional_facade.get_offering(session, body.offeringId)
        if off is None or off.professional_id != body.professionalIds[0] or off.status != "ACTIVE":
            raise ValidationFailed("That service is not available from this professional", code="INVALID_OFFERING")

    now, group = clock.now(), uuid.uuid4()
    attachments = store_uploads(f"proposals/{group}", body.attachments)  # one copy shared by the group
    rows = []
    for pid in body.professionalIds:
        r = ProposalRequest(
            organization_id=body.organizationId, buyer_identity_id=actor.identity_id, professional_id=pid,
            cost_center_id=body.costCenterId, legal_entity_id=uuid.UUID(entity["id"]) if entity else None,
            offering_id=body.offeringId, group_id=group, service=body.service.strip(), specialization=body.specialization,
            engagement_type=body.engagementType, business_context=body.businessContext or org.business_context,
            objective=body.objective.strip(), details=body.details.strip(), desired_start_date=body.desiredStartDate,
            estimated_duration=body.estimatedDuration,
            budget_min_minor=body.budget.minMinor if body.budget else None,
            budget_max_minor=body.budget.maxMinor if body.budget else None,
            budget_currency=body.budget.currency if body.budget else None,
            delivery_mode=body.deliveryMode, location=(body.location or "").strip() or None, work_country=body.workCountry,
            nda_required=body.ndaRequired,
            attachments=attachments,
            deliverables=body.deliverables, custom_deliverables=body.customDeliverables, dependencies=list(body.dependencies),
            pricing_preferences=list(body.pricingPreferences),
            payment_cadence=body.paymentCadence,
            success_definition=body.successDefinition, success_measures=list(body.successMeasures),
            status="DRAFT" if body.draft else "OPEN", sent_at=None if body.draft else now,
        )
        session.add(r)
        rows.append(r)
    await session.flush()
    if not body.draft:
        for r in rows:
            await _request_policy(session, actor, r)
            _req_evt(session, E.PROPOSAL_REQUESTED, r, offeringId=r.offering_id, engagementType=r.engagement_type,
                     ndaRequired=r.nda_required)
            await _schedule_answer_timers(session, r)
    return await _requests_out(session, actor, rows, viewer="BUYER")


async def send_drafts(session: AsyncSession, actor: Actor, request_id: uuid.UUID, acknowledged: bool) -> list[RequestOut]:
    """Send every draft in the request's group (one requirement, several professionals)."""
    first = await _request(session, request_id)
    await _require_buyer(session, actor, first.organization_id, OrgRole.REQUESTER)
    if not acknowledged:
        raise ValidationFailed("Confirm the acknowledgement before sending", code="ACKNOWLEDGEMENT_REQUIRED")
    rows = (await session.scalars(select(ProposalRequest).where(
        ProposalRequest.group_id == first.group_id, ProposalRequest.status == "DRAFT").with_for_update())).all()
    if not rows:
        raise Conflict("This request has already been sent", code="NOT_A_DRAFT")
    if not first.deliverables:
        raise ValidationFailed(NEED_DELIVERABLE, code="DELIVERABLES_REQUIRED")
    if first.desired_start_date < _today():
        raise ValidationFailed("The desired start date is now in the past; cancel this draft and create a new request",
                               code="START_DATE_IN_PAST")
    pros = await professional_facade.get_professionals(session, [r.professional_id for r in rows])
    trusts = await trust_facade.get_trust_many(session, [r.professional_id for r in rows])
    for r in rows:
        if r.professional_id not in pros:
            raise NotFound("Professional not found")
        _check_requestable(pros[r.professional_id], trusts[r.professional_id])
    now = clock.now()
    for r in rows:
        await _request_policy(session, actor, r)
        REQUEST_STATES.assert_can(r.status, "OPEN")
        r.status, r.sent_at = "OPEN", now
        _req_evt(session, E.PROPOSAL_REQUESTED, r, offeringId=r.offering_id, engagementType=r.engagement_type,
                 ndaRequired=r.nda_required)
        await _schedule_answer_timers(session, r)
    await session.flush()
    return await _requests_out(session, actor, list(rows), viewer="BUYER")


async def cancel_request(session: AsyncSession, actor: Actor, request_id: uuid.UUID, body: CancelIn) -> RequestOut:
    r = await _request(session, request_id, lock=True)
    await _require_buyer(session, actor, r.organization_id, OrgRole.REQUESTER, OrgRole.ORG_ADMIN)
    if r.status not in OPEN_REQUEST:
        raise Conflict("This request is already closed", code="REQUEST_CLOSED")
    p = await session.scalar(select(Proposal).where(Proposal.request_id == r.id).with_for_update())
    if p and p.status in ("DRAFT", *LIVE_PROPOSAL):
        await _end_proposal(session, p, "REJECTED", "REQUEST_CANCELLED", actor, body.note)
    was_sent = r.status != "DRAFT"
    _close_request(r, "CANCELLED", body.reasonCode)
    r.reason_note = body.note
    if was_sent:
        _req_evt(session, E.PROPOSAL_REQUEST_CANCELLED, r, reasonCode=body.reasonCode)
    await session.flush()
    return (await _requests_out(session, actor, [r], viewer="BUYER"))[0]


def market_facts(r: ProposalRequest) -> dict:
    return {policy_facade.Attr.MARKET_SPECIALIZATION: r.specialization, policy_facade.Attr.MARKET_DELIVERY: r.delivery_mode,
            policy_facade.Attr.MARKET_WORK_COUNTRY: r.work_country}


async def _request_policy(session, actor, request):
    await policy_facade.require_allowed(session, await policy_facade.commercial_context(session,
        org_id=request.organization_id, professional_id=request.professional_id,
        action=policy_facade.PolicyAction.ENGAGEMENT_ELIGIBILITY, subject_type="Professional",
        subject_id=request.professional_id, actor_identity_id=actor.identity_id,
        amount=request.budget_max_minor or 0, currency=request.budget_currency,
        engagement_type=request.engagement_type, specialization=request.specialization,
        cost_center_id=request.cost_center_id,
        extra={**market_facts(request), "request.briefDigest": hashlib.sha256(json.dumps({"service": request.service,
            "objective": request.objective, "details": request.details,
            "deliverables": request.deliverables, "desiredStartDate": request.desired_start_date},
            sort_keys=True, default=str).encode()).hexdigest()}))


# ---- Shared reads ----------------------------------------------------------------------

async def get_request(session: AsyncSession, actor: Actor, request_id: uuid.UUID) -> RequestOut:
    r = await _request(session, request_id)
    return (await _requests_out(session, actor, [r], viewer=await _viewer(session, actor, r)))[0]


async def attachment_file(session: AsyncSession, actor: Actor, request_id: uuid.UUID, sha256: str) -> tuple[bytes, str | None, str]:
    """A request attachment, for the buyer's organisation and the invited professional (after the NDA if one is required)."""
    r = await _request(session, request_id)
    role = await _viewer(session, actor, r)
    if role == "PROFESSIONAL" and r.nda_required and r.nda_accepted_at is None:
        raise Forbidden("Accept the NDA to open the attachments", code="NDA_NOT_ACCEPTED")
    rec = find_file(r.attachments, sha256)
    data = read_file(rec)
    record_audit(session, "proposal.request.attachment.viewed", object_type="ProposalRequest", object_id=r.id,
                 tenant_id=r.organization_id, evidence_hash=rec["sha256"], details={"viewer": role})
    return data, rec.get("contentType"), rec["name"]


def _status_filter(stmt, model, status: str | None):
    if status:
        stmt = stmt.where(model.status.in_([s.strip().upper() for s in status.split(",") if s.strip()]))
    return stmt


async def _scope(session: AsyncSession, actor: Actor, role: str):
    """WHERE clause for the caller's requests, or None when they have none."""
    if role == "buyer":
        # Live memberships only (see contract._scope): removed members stop seeing the organisation's requests at once.
        return ProposalRequest.organization_id.in_(await buyer_facade.list_identity_organizations(session, actor.identity_id))
    pid = await _my_professional_id(session, actor)
    if pid is None:
        return None
    return (ProposalRequest.professional_id == pid) & (ProposalRequest.status != "DRAFT")


async def list_requests(session: AsyncSession, actor: Actor, role: str, status: str | None, cursor: str | None,
                        limit: int | None) -> dict:
    where = await _scope(session, actor, role)
    if where is None:
        return {"items": [], "nextCursor": None}
    stmt, lim = paginate(_status_filter(select(ProposalRequest).where(where), ProposalRequest, status), ProposalRequest, cursor, limit)
    rows = list((await session.scalars(stmt)).all())
    items = await _requests_out(session, actor, rows[:lim], viewer="BUYER" if role == "buyer" else "PROFESSIONAL")
    by_id = {i.id: i for i in items}
    return page_of(rows, lim, lambda r: by_id[r.id])


async def summary(session: AsyncSession, actor: Actor, role: str) -> RequestSummaryOut:
    where = await _scope(session, actor, role)
    if where is None:
        return RequestSummaryOut(role=role, requests={}, proposals={})
    reqs = dict((await session.execute(select(ProposalRequest.status, func.count()).where(where).group_by(ProposalRequest.status))).all())
    prop_q = select(Proposal.status, func.count()).join(ProposalRequest, ProposalRequest.id == Proposal.request_id).where(where)
    if role == "buyer":
        prop_q = prop_q.where(Proposal.status != "DRAFT")
    props = dict((await session.execute(prop_q.group_by(Proposal.status))).all())
    return RequestSummaryOut(role=role, requests=reqs, proposals=props)


# ---- Professional: respond ----------------------------------------------------------------

async def accept_nda(session: AsyncSession, actor: Actor, request_id: uuid.UUID) -> RequestOut:
    r = await _request(session, request_id, lock=True)
    if await _viewer(session, actor, r) != "PROFESSIONAL":
        raise NotFound("Request not found")
    if not r.nda_required:
        raise Conflict("This request does not require an NDA", code="NDA_NOT_REQUIRED")
    if r.nda_accepted_at is None:
        r.nda_accepted_at = clock.now()
        record_audit(session, "proposal.request.nda_accepted", object_type="ProposalRequest", object_id=r.id,
                     tenant_id=r.organization_id, details={"professionalId": str(r.professional_id)})
    await session.flush()
    return (await _requests_out(session, actor, [r], viewer="PROFESSIONAL"))[0]


async def decline_request(session: AsyncSession, actor: Actor, request_id: uuid.UUID, body: DeclineIn) -> RequestOut:
    r = await _request(session, request_id, lock=True)
    if await _viewer(session, actor, r) != "PROFESSIONAL":
        raise NotFound("Request not found")
    if r.status != "OPEN":
        raise Conflict("Only a request that is waiting for your proposal can be declined", code="REQUEST_NOT_OPEN")
    p = await session.scalar(select(Proposal).where(Proposal.request_id == r.id).with_for_update())
    if p and p.status == "DRAFT":
        await _end_proposal(session, p, "WITHDRAWN", "REQUEST_DECLINED", actor)
    _close_request(r, "DECLINED", body.reasonCode)
    r.reason_note = body.note
    _req_evt(session, E.PROPOSAL_REQUEST_DECLINED, r, reasonCode=body.reasonCode)
    await session.flush()
    return (await _requests_out(session, actor, [r], viewer="PROFESSIONAL"))[0]


def _merge_scope_changes(old: list[dict], new: list[ScopeChangeIn]) -> list[dict]:
    """The professional's suggestions as now written. An unchanged suggestion keeps the buyer's decision; a new or
    reworded one waits for a decision again."""
    known = {(c["kind"], c.get("target"), c["proposed"]): c for c in old or []}
    out, seen = [], set()
    for ch in new:
        key = (ch.kind, ch.target, ch.proposed)
        if key in seen:
            continue
        seen.add(key)
        prev = known.get(key)
        out.append({**prev, "reason": ch.reason} if prev else {
            "id": uuid.uuid4().hex[:12], "kind": ch.kind, "target": ch.target, "proposed": ch.proposed, "reason": ch.reason,
            "status": "PENDING", "decidedAt": None, "decidedBy": None, "note": None})
    return out


def _apply(p: Proposal, body: ProposalIn) -> None:
    p.summary = body.summary.strip()
    p.scope_changes = _merge_scope_changes(p.scope_changes, body.scopeChanges)
    p.scope_alignment = "ADJUSTED" if p.scope_changes else body.scopeAlignment
    p.scope_notes = (body.scopeNotes or "").strip() or None
    p.deliverables = [d.model_dump() for d in body.deliverables]
    p.milestones = [m.model_dump(mode="json") for m in body.milestones]
    p.pricing_model = body.pricingModel
    p.currency = body.currency
    p.total_minor = sum(m.amountMinor for m in body.milestones)
    p.start_date, p.end_date, p.valid_until = body.startDate, body.endDate, body.validUntil
    p.assumptions = [a.strip() for a in body.assumptions]
    p.exclusions = [x.strip() for x in body.exclusions]


async def create_proposal(session: AsyncSession, actor: Actor, request_id: uuid.UUID, body: ProposalIn) -> ProposalOut:
    r = await _request(session, request_id, lock=True)
    if await _viewer(session, actor, r) != "PROFESSIONAL":
        raise NotFound("Request not found")
    if r.status != "OPEN":
        raise Conflict("This request is no longer open", code="REQUEST_NOT_OPEN")
    if r.nda_required and r.nda_accepted_at is None:
        raise Forbidden("Accept the NDA to see the request details before you write a proposal", code="NDA_NOT_ACCEPTED")
    if await session.scalar(select(Proposal.id).where(Proposal.request_id == r.id)):
        raise Conflict("You already have a proposal for this request; edit it instead", code="PROPOSAL_EXISTS")
    p = Proposal(request_id=r.id, organization_id=r.organization_id, buyer_identity_id=r.buyer_identity_id,
                 professional_id=r.professional_id, status="DRAFT", currency=body.currency)
    _apply(p, body)
    session.add(p)
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


async def update_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, body: ProposalIn,
                          if_match: str | None = None) -> ProposalOut:
    p = await _proposal(session, proposal_id, lock=True)
    await _require_owner(session, actor, p.professional_id)
    expect_version(if_match, p.version, "This proposal")
    if p.status not in ("DRAFT", "REVISION_REQUESTED"):
        raise Conflict("Only a draft, or a proposal the buyer asked you to revise, can be edited", code="PROPOSAL_LOCKED")
    _apply(p, body)
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


def _completeness(p: Proposal, zone: str | None) -> list[str]:
    missing = []
    if not p.summary:
        missing.append("a short summary for the buyer")
    if not p.deliverables:
        missing.append("at least one deliverable")
    if not p.milestones or p.total_minor <= 0:
        missing.append("milestones with a price")
    used = {k for m in p.milestones for k in m["deliverableKeys"]}
    if p.deliverables and any(d["key"] not in used for d in p.deliverables):
        missing.append("a milestone for every deliverable")
    if not (p.start_date and p.end_date):
        missing.append("start and completion dates")
    if not p.valid_until or _past_validity(p, zone):
        missing.append("a validity date that is today or later")
    return missing


def _capacity_note(pro) -> str:
    if pro.availability != "AT_CAPACITY":
        return ""
    if pro.max_concurrent_engagements is not None and pro.active_engagements >= pro.max_concurrent_engagements:
        return f"{pro.active_engagements} active engagements against your limit of {pro.max_concurrent_engagements}"
    return "marked as temporarily unavailable"


async def submit_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID,
                          confirm_capacity: bool = False) -> ProposalOut:
    """Capacity must not be exceeded without an explicit override: at capacity, the professional confirms they can
    take this on (recorded on the proposal), or raises their limit first."""
    await admin_facade.require_on(session, "PROPOSAL_SUBMISSION")
    p = await _proposal(session, proposal_id, lock=True)
    await _require_owner(session, actor, p.professional_id)
    pro = await professional_facade.get_professional(session, p.professional_id)
    note = _capacity_note(pro) if pro else ""
    if note and not confirm_capacity:
        raise Conflict(f"You are at capacity ({note}). Confirm you can take this on, or raise your limit in Services.",
                       code="AT_CAPACITY")
    p.capacity_confirmed_at = clock.now() if note else None
    r = await _request(session, p.request_id, lock=True)
    if r.status not in ("OPEN", "PROPOSAL_RECEIVED"):
        raise Conflict("This request is no longer open", code="REQUEST_NOT_OPEN")
    zone = await _org_zone(session, p.organization_id)
    missing = _completeness(p, zone)
    if missing:
        raise ValidationFailed("Before sending, add " + "; ".join(missing), code="PROPOSAL_INCOMPLETE", extra={"missing": missing})
    try:
        _check_tier(await trust_facade.get_trust(session, p.professional_id), "You")
        await _check_regulated(session, r, await trust_facade.get_trust(session, p.professional_id), "You")
        await policy_facade.require_allowed(session, await policy_facade.commercial_context(session,
            org_id=p.organization_id, professional_id=p.professional_id, action=policy_facade.PolicyAction.PROPOSAL_SUBMIT,
            subject_type="Proposal", subject_id=p.id, actor_identity_id=actor.identity_id,
            amount=p.total_minor, currency=p.currency, engagement_type=r.engagement_type, specialization=r.specialization,
            cost_center_id=r.cost_center_id,
            extra={**market_facts(r), "proposal.termsDigest": hashlib.sha256(json.dumps(_terms(r, p), sort_keys=True, default=str).encode()).hexdigest()}))
    except PolicyBlocked as blocked:
        if blocked.code == "POLICY_BLOCKED_MINIMUM_TRUST_TIER":
            needed = "A" if "Green" in blocked.detail else "B"
            await nudge_verification(p.professional_id, actor.identity_id, needed, r.id)
        raise
    # The platform fee is fixed here and holds while the proposal is valid; sending a revision prices it again.
    p.fee_quote = await escrow_facade.quote_fee(session, [int(m["amountMinor"]) for m in p.milestones], p.currency)
    revised = p.status == "REVISION_REQUESTED"
    PROPOSAL_STATES.assert_can(p.status, "SUBMITTED")
    p.status, p.submitted_at = "SUBMITTED", clock.now()
    if r.status == "OPEN":
        REQUEST_STATES.assert_can(r.status, "PROPOSAL_RECEIVED")
        r.status = "PROPOSAL_RECEIVED"
    fire_at = deadlines.start_of_day(p.valid_until + timedelta(days=1), zone)
    await schedule_timer(session, TIMER_EXPIRY, str(p.id), fire_at, {"proposalId": str(p.id)})
    _prop_evt(session, E.PROPOSAL_REVISED if revised else E.PROPOSAL_SUBMITTED, p, totalMinor=p.total_minor,
              currency=p.currency, validUntil=p.valid_until)
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


async def withdraw_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID) -> ProposalOut:
    p = await _proposal(session, proposal_id, lock=True)
    await _require_owner(session, actor, p.professional_id)
    if p.status not in LIVE_PROPOSAL:
        raise Conflict("Only a sent proposal can be withdrawn; decline the request instead", code="PROPOSAL_NOT_SENT")
    r = await _request(session, p.request_id, lock=True)
    await _end_proposal(session, p, "WITHDRAWN", "WITHDRAWN_BY_PROFESSIONAL", actor)
    _close_request(r, "CLOSED", "PROPOSAL_WITHDRAWN")
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


# ---- Buyer: review and decide -------------------------------------------------------------------

async def get_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID) -> ProposalOut:
    p = await _proposal(session, proposal_id)
    if p.professional_id != await _my_professional_id(session, actor):
        if p.status == "DRAFT" or not await _buyer_roles(session, actor, p.organization_id):
            raise NotFound("Proposal not found")
    return (await _proposals_out(session, [p]))[0]


async def request_proposals(session: AsyncSession, actor: Actor, request_id: uuid.UUID) -> list[ProposalOut]:
    """Buyer: every sent proposal for this requirement (all professionals in the group), for side-by-side comparison.
    Professional: their own proposal for this request."""
    r = await _request(session, request_id)
    if await _viewer(session, actor, r) == "PROFESSIONAL":
        rows = (await session.scalars(select(Proposal).where(Proposal.request_id == r.id))).all()
    else:
        rows = (await session.scalars(
            select(Proposal).join(ProposalRequest, ProposalRequest.id == Proposal.request_id)
            .where(ProposalRequest.group_id == r.group_id, Proposal.status != "DRAFT")
            .order_by(Proposal.submitted_at))).all()
    return await _proposals_out(session, list(rows))


async def _buyer_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID) -> tuple[Proposal, frozenset[str]]:
    p = await _proposal(session, proposal_id, lock=True)
    if p.status == "DRAFT":
        raise NotFound("Proposal not found")
    roles = await _require_buyer(session, actor, p.organization_id, *DECIDERS)
    return p, roles


async def request_revision(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, body: RevisionIn) -> ProposalOut:
    p, _ = await _buyer_proposal(session, actor, proposal_id)
    if _expired(p, await _org_zone(session, p.organization_id)):
        raise Conflict("This proposal has expired", code="PROPOSAL_EXPIRED")
    PROPOSAL_STATES.assert_can(p.status, "REVISION_REQUESTED")
    p.status = "REVISION_REQUESTED"
    p.revision_requests = [*p.revision_requests, {"at": clock.now().isoformat(), "by": str(actor.identity_id),
                                                  "changes": [c.model_dump() for c in body.changes], "note": body.note}]
    p.revision_count += 1
    _prop_evt(session, E.PROPOSAL_REVISION_REQUESTED, p, changes=[c.model_dump() for c in body.changes])
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


async def reject_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, body: RejectIn) -> ProposalOut:
    p, _ = await _buyer_proposal(session, actor, proposal_id)
    if p.status not in LIVE_PROPOSAL:
        raise Conflict("This proposal is already decided", code="PROPOSAL_DECIDED")
    r = await _request(session, p.request_id, lock=True)
    await _end_proposal(session, p, "REJECTED", body.reasonCode, actor, body.note)
    _close_request(r, "CLOSED", "PROPOSAL_REJECTED")
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


_CHANGE_LABEL = {"ADD_DELIVERABLE": "Add deliverable", "REMOVE_DELIVERABLE": "Remove deliverable",
                 "MODIFY_DELIVERABLE": "Modify deliverable", "TIMELINE": "Timeline", "BUDGET": "Budget"}


def _agreed_changes(p: Proposal) -> list[dict]:
    return [{"kind": c["kind"], "target": c.get("target"), "proposed": c["proposed"], "reason": c.get("reason")}
            for c in p.scope_changes or [] if c.get("status") == "ACCEPTED"]


FEE_TERMS = ("quoteId", "scheduleId", "version", "chargeCode", "payer", "rateBps", "rounding", "refundRule")


def _fee_out(p: Proposal) -> FeeQuoteOut | None:
    q = p.fee_quote
    return FeeQuoteOut(reference=escrow_facade.fee_reference(q["quoteId"]), version=q["version"], payer=q["payer"], rateBps=q["rateBps"], fee=MoneyDTO(amountMinor=q["feeMinor"], currency=p.currency),
                       buyerTotal=MoneyDTO(amountMinor=q["buyerTotalMinor"], currency=p.currency),
                       professionalNet=MoneyDTO(amountMinor=q["professionalNetMinor"], currency=p.currency)) if q else None


def _terms(r: ProposalRequest, p: Proposal) -> dict:
    agreed = _agreed_changes(p)
    scope = r.details + (f"\n\nProfessional's scope notes: {p.scope_notes}" if p.scope_notes else "")
    if agreed:
        scope += "\n\nAgreed scope changes:\n" + "\n".join(
            f"- {_CHANGE_LABEL.get(c['kind'], c['kind'])}" + (f" ({c['target']})" if c["target"] else "") + f": {c['proposed']}"
            for c in agreed)
    extra: dict = {}
    if r.success_definition or r.success_measures:
        extra["successCriteria"] = {"definition": r.success_definition, "measures": list(r.success_measures or [])}
    if agreed:
        extra["scopeChanges"] = agreed
    return {
        **extra,
        "objective": r.objective,
        "scope": scope,
        "deliverables": p.deliverables,
        "milestones": [{"sequence": i + 1, "title": m["title"], "description": m.get("description", ""),
                        "amountMinor": m["amountMinor"], "dueDate": m.get("dueDate"), "deliverableKeys": m["deliverableKeys"]}
                       for i, m in enumerate(p.milestones)],
        "assumptions": p.assumptions,
        "exclusions": p.exclusions,
        "startDate": p.start_date.isoformat() if p.start_date else None,
        "endDate": p.end_date.isoformat() if p.end_date else None,
        "governingLaw": None,
        "clauses": [],
    }


async def accept_proposal(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID) -> ProposalOut:
    p, _ = await _buyer_proposal(session, actor, proposal_id)
    if p.status == "REVISION_REQUESTED":
        raise Conflict("You asked for changes; wait for the revised proposal before accepting", code="REVISION_PENDING")
    if p.status not in ("SUBMITTED", "UNDER_REVIEW"):
        raise Conflict("This proposal is already decided", code="PROPOSAL_DECIDED")
    if _expired(p, await _org_zone(session, p.organization_id)):
        raise Conflict("This proposal has expired and can no longer be accepted", code="PROPOSAL_EXPIRED")
    if pending := _pending_changes(p):
        raise Conflict(f"Accept or reject the {pending} suggested scope change{'s' if pending > 1 else ''} before accepting the "
                       "proposal", code="SCOPE_CHANGES_PENDING")
    _check_tier(await trust_facade.get_trust(session, p.professional_id), "This professional")
    await _check_regulated(session, await _request(session, p.request_id), await trust_facade.get_trust(session, p.professional_id),
                           "This professional")
    org = await buyer_facade.get_organization(session, p.organization_id)
    pro = await professional_facade.get_professional(session, p.professional_id)
    if pro is not None and pro.availability == "AT_CAPACITY" and p.capacity_confirmed_at is None:
        raise Conflict(f"{pro.display_name} is now at capacity and cannot take on another engagement. Ask them to confirm "
                       "or revise the proposal, or choose another professional.", code="PROFESSIONAL_AT_CAPACITY")
    if pro is not None and _conflict(set(pro.jurisdictions_served), org):
        raise PolicyBlocked(f"{pro.display_name} does not serve {org.country}; the engagement cannot be agreed. "
                            "Choose a professional who serves your country.", code="JURISDICTION_CONFLICT")
    limit = await buyer_facade.get_member_spend_limit(session, p.organization_id, actor.identity_id)
    if limit is not None and not fx.within_limit(p.total_minor, p.currency, limit.minor, limit.currency):
        raise PolicyBlocked(f"{_money(p.total_minor, p.currency)} is above your approval limit of "
                            f"{_money(limit.minor, limit.currency)}; ask a colleague with a higher limit to accept",
                            code="SPEND_LIMIT_EXCEEDED")

    if p.fee_quote is None and get_settings().fee_schedule_required:
        raise Conflict("This proposal was sent before the platform fee was published. Ask for a revision so it shows the fee.",
                       code="FEE_SCHEDULE_MISSING")

    r = await _request(session, p.request_id, lock=True)
    terms = _terms(r, p)
    decision = await policy_facade.require_allowed(session, await policy_facade.commercial_context(session,
        org_id=p.organization_id, professional_id=p.professional_id, action=policy_facade.PolicyAction.PROPOSAL_ACCEPT,
        subject_type="Proposal", subject_id=p.id, actor_identity_id=actor.identity_id,
        amount=p.total_minor, currency=p.currency, engagement_type=r.engagement_type, specialization=r.specialization,
        cost_center_id=r.cost_center_id,
        extra={**market_facts(r), "proposal.termsDigest": hashlib.sha256(json.dumps(terms, sort_keys=True, default=str).encode()).hexdigest()}))
    p.policy_version_id = decision.policy_version_id
    if decision.policy_version_id:
        terms.update(await policy_facade.contract_terms(session, p.organization_id, decision.policy_version_id))
        settings = await policy_facade.get_settings_for_org(session, p.organization_id, decision.policy_version_id)
        terms["clauses"] = list(settings.required_clauses)
        terms["policySettings"] = {"acceptanceWindowDays": settings.acceptance_window_days,
            "autoAcceptAfterDays": settings.auto_accept_after_days, "signatureDeadlineDays": settings.signature_deadline_days,
            "disputeEvidenceDays": settings.dispute_evidence_days, "directResolutionBusinessDays": settings.direct_resolution_business_days,
            "challengeWindowDays": settings.challenge_window_days, "partialReleaseAllowed": settings.partial_release_allowed,
            "autoDisputeMissedDeadline": settings.auto_dispute_missed_deadline,
            "autoDisputeRejectionCount": settings.auto_dispute_rejection_count,
            "autoDisputeComplianceFlag": settings.auto_dispute_compliance_flag}
    else:
        settings = await policy_facade.get_settings_for_org(session, None)
        terms["policySettings"] = {"acceptanceWindowDays": settings.acceptance_window_days,
            "signatureDeadlineDays": settings.signature_deadline_days, "disputeEvidenceDays": settings.dispute_evidence_days,
            "directResolutionBusinessDays": settings.direct_resolution_business_days,
            "challengeWindowDays": settings.challenge_window_days, "partialReleaseAllowed": settings.partial_release_allowed}
    # Fixed here for the life of the contract: changing the organisation's setting later never moves an agreed deadline.
    if zone := deadlines.known_zone(org.time_zone if org else None):
        terms["timeZone"] = zone
    if p.fee_quote:  # the rule, not the amounts: a change order can change the price, never who pays the fee or how much
        terms["fee"] = {k: p.fee_quote[k] for k in FEE_TERMS}
    p.terms_hash = hashlib.sha256(json.dumps(terms, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()
    PROPOSAL_STATES.assert_can(p.status, "ACCEPTED")
    p.status, p.decided_at, p.decided_by = "ACCEPTED", clock.now(), actor.identity_id
    await cancel_timer(session, TIMER_EXPIRY, str(p.id))
    _close_request(r, "CLOSED", "PROPOSAL_ACCEPTED")
    # The buyer's contracting entity as it is now: the contract and its invoices keep exactly these details.
    try:
        entity = await buyer_facade.contracting_entity(session, r.organization_id, r.legal_entity_id)
    except ValidationFailed:  # archived since the request was sent: the organisation's default contracts instead
        entity = await buyer_facade.contracting_entity(session, r.organization_id, None)
    _prop_evt(session, E.PROPOSAL_ACCEPTED, p, buyerIdentityId=p.buyer_identity_id, engagementType=r.engagement_type,
              buyerLegalEntity=entity,
              currency=p.currency, totalMinor=p.total_minor, policyVersionId=p.policy_version_id, policyVersionLabel=decision.policy_version_label,
              termsHash=p.terms_hash, terms=terms, service=r.service, ndaRequired=r.nda_required,
              pricingModel=p.pricing_model, summary=p.summary)

    # Accepting one proposal closes the same requirement sent to other professionals.
    siblings = (await session.scalars(select(ProposalRequest).where(
        ProposalRequest.group_id == r.group_id, ProposalRequest.id != r.id,
        ProposalRequest.status.in_(OPEN_REQUEST)).with_for_update())).all()
    for s in siblings:
        sp = await session.scalar(select(Proposal).where(Proposal.request_id == s.id).with_for_update())
        if sp and sp.status in ("DRAFT", *LIVE_PROPOSAL):
            await _end_proposal(session, sp, "REJECTED", "ANOTHER_PROPOSAL_ACCEPTED", actor)
        _close_request(s, "CANCELLED" if s.status == "DRAFT" else "CLOSED", "ANOTHER_PROPOSAL_ACCEPTED")
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


async def decide_scope_change(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, change_id: str,
                              body: ScopeDecisionIn) -> ProposalOut:
    """Buyer: accept or reject one suggested scope change. Accepted ones become part of the agreed scope (and of the
    contract); a rejected one does not, and the buyer can ask for a revision. Audited."""
    p, _ = await _buyer_proposal(session, actor, proposal_id)
    if p.status not in ("SUBMITTED", "UNDER_REVIEW") or _expired(p, await _org_zone(session, p.organization_id)):
        raise Conflict("Scope changes are decided while the proposal waits for your decision", code="PROPOSAL_NOT_OPEN")
    changes = [dict(c) for c in p.scope_changes or []]
    target = next((c for c in changes if c["id"] == change_id), None)
    if target is None:
        raise NotFound("Scope change not found")
    if target["status"] != "PENDING":
        raise Conflict("This scope change has already been decided", code="SCOPE_CHANGE_DECIDED")
    target.update(status="ACCEPTED" if body.accept else "REJECTED", decidedAt=clock.now().isoformat(),
                  decidedBy=str(actor.identity_id), note=(body.note or "").strip() or None)
    p.scope_changes = changes
    record_audit(session, "proposal.scope_change." + ("accepted" if body.accept else "rejected"), object_type="Proposal",
                 object_id=p.id, tenant_id=p.organization_id,
                 details={"changeId": change_id, "kind": target["kind"], "target": target.get("target"), "proposed": target["proposed"]})
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


# ---- Timers --------------------------------------------------------------------------------

async def expire(session: AsyncSession, payload: dict) -> None:
    p = await session.get(Proposal, uuid.UUID(payload["proposalId"]), with_for_update=True)
    if p is None or p.status not in LIVE_PROPOSAL or (
            p.valid_until and not _past_validity(p, await _org_zone(session, p.organization_id))):
        return
    r = await session.get(ProposalRequest, p.request_id, with_for_update=True)
    await _end_proposal(session, p, "EXPIRED", "VALIDITY_ENDED", None)
    if r is not None and r.status in OPEN_REQUEST:
        _close_request(r, "CLOSED", "PROPOSAL_EXPIRED")



# ---- Proposal attachments (RFP flow s.8: optional portfolio items or supporting documents) -------------------------

MAX_PROPOSAL_ATTACHMENTS = 3


async def add_proposal_attachments(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, body: ProposalAttachmentsIn) -> ProposalOut:
    p = await _proposal(session, proposal_id, lock=True)
    await _require_owner(session, actor, p.professional_id)
    if p.status not in ("DRAFT", "REVISION_REQUESTED"):
        raise Conflict("Files can be changed while the proposal is a draft or being revised", code="PROPOSAL_LOCKED")
    existing = list(p.attachments or [])
    new = [f for f in body.files if f.sha256 not in {a["sha256"] for a in existing}]
    if len(existing) + len(new) > MAX_PROPOSAL_ATTACHMENTS:
        raise ValidationFailed(f"Attach at most {MAX_PROPOSAL_ATTACHMENTS} files to a proposal", code="TOO_MANY_ATTACHMENTS")
    p.attachments = existing + store_uploads(f"proposals/{p.request_id}/proposal-{p.id}", new)
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


async def remove_proposal_attachment(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, sha256: str) -> ProposalOut:
    p = await _proposal(session, proposal_id, lock=True)
    await _require_owner(session, actor, p.professional_id)
    if p.status not in ("DRAFT", "REVISION_REQUESTED"):
        raise Conflict("Files can be changed while the proposal is a draft or being revised", code="PROPOSAL_LOCKED")
    p.attachments = [a for a in p.attachments or [] if a["sha256"] != sha256]
    await session.flush()
    return (await _proposals_out(session, [p]))[0]


async def proposal_attachment_file(session: AsyncSession, actor: Actor, proposal_id: uuid.UUID, sha256: str) -> tuple[bytes, str | None, str]:
    """The professional who wrote it, or the buyer's organisation once it has been sent. Every opening is audited."""
    p = await _proposal(session, proposal_id)
    if p.professional_id != await _my_professional_id(session, actor):
        if p.status == "DRAFT" or not await _buyer_roles(session, actor, p.organization_id):
            raise NotFound("Proposal not found")
    rec = find_file(p.attachments or [], sha256)
    data = read_file(rec)
    record_audit(session, "proposal.attachment.viewed", object_type="Proposal", object_id=p.id, tenant_id=p.organization_id,
                 evidence_hash=rec["sha256"])
    return data, rec.get("contentType"), rec["name"]
