from __future__ import annotations

from fastapi import Response, APIRouter
from pydantic import BaseModel, Field

from zoikorum.domains.admin import approvals, markets, service, switches
from zoikorum.domains.escrow import facade as escrow_facade
from zoikorum.domains.admin.incidents import IncidentIn, IncidentUpdateIn
from zoikorum.shared.auth import OptionalActor, CurrentActor
from zoikorum.shared.redaction import redact
from zoikorum.shared import metrics
from zoikorum.shared.db import AnalyticsSession, DbSession
import uuid
from typing import Literal
from datetime import datetime
from sqlalchemy import select
from fastapi import Query
from zoikorum.domains.admin.models import EnforcementCase
from zoikorum.domains.admin.schemas import (
    ActionIn, AppealDecisionIn, AppealIn, ApprovalDecisionIn, ApprovalRequestIn, ApprovalRequestOut, ApprovalSummaryOut,
    AssessmentIn, CaseIn, CloseCaseIn, OverrideIn, ReasonIn, RemediationDoneIn, ReportIn,
)
from zoikorum.shared.capabilities import ALL_CAPABILITIES, Cap, actor_capabilities, capabilities_for, destinations_for
from zoikorum.shared.idempotency import IdempotencyKey
from zoikorum.shared.platform_models import ConsumerFailure
from zoikorum.shared.relay import replay_dead_letter
from zoikorum.shared.db import session_factory
from zoikorum.shared.events import record_audit
from zoikorum.shared.errors import Conflict, Forbidden, NotFound

router = APIRouter(tags=["admin"])


@router.get("/v1/admin/enforcement-cases")
async def cases(actor: CurrentActor, session: DbSession, limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0),
                status_: str | None = Query(default=None, alias="status"), level: int | None = Query(default=None, ge=0, le=4),
                overdue: bool = False, source: str | None = None):
    """Staff queue. Cases past their triage target come first; filter by status, level, source or overdue."""
    return await service.queue(session, actor, status_, level, overdue, source, limit, offset)


@router.get("/v1/enforcement-cases")
async def own_cases(actor: CurrentActor, session: DbSession):
    from zoikorum.domains.professional import facade as professional
    from zoikorum.shared.auth import OrgRole
    from zoikorum.domains.buyer import facade as buyer
    from sqlalchemy import or_, and_
    pro = await professional.get_professional_by_identity(session, actor.identity_id)
    organizations = await buyer.list_identity_organizations(session, actor.identity_id)
    org_ids = [o for o in organizations if OrgRole.ORG_ADMIN in await buyer.get_member_roles(session, o, actor.identity_id)]
    scope = [and_(EnforcementCase.subject_type == "IDENTITY", EnforcementCase.subject_id == actor.identity_id),
             and_(EnforcementCase.subject_type == "ORGANIZATION", EnforcementCase.subject_id.in_(org_ids))]
    if pro:
        scope.append(and_(EnforcementCase.subject_type == "PROFESSIONAL", EnforcementCase.subject_id == pro.id))
    rows = (await session.scalars(select(EnforcementCase).where(or_(*scope), EnforcementCase.applied_at.is_not(None)).order_by(EnforcementCase.created_at.desc()))).all()
    return [service.case_out(c) for c in rows]


@router.post("/v1/admin/enforcement-cases", status_code=201)
async def open_case(body: CaseIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.open_case(session, actor, body), status_code=201)


@router.post("/v1/admin/enforcement-cases/{case_id}/assess")
async def assess(case_id: uuid.UUID, body: AssessmentIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.assess(session, actor, case_id, body))


@router.post("/v1/admin/enforcement-cases/{case_id}/propose-action")
async def propose(case_id: uuid.UUID, body: ActionIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.propose_action(session, actor, case_id, body))


@router.post("/v1/admin/enforcement-cases/{case_id}/approve-action")
async def approve(case_id: uuid.UUID, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.approve_action(session, actor, case_id))


@router.post("/v1/admin/enforcement-cases/{case_id}/reverse")
async def reverse(case_id: uuid.UUID, body: ReasonIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.reverse_case(session, actor, case_id, body.reason))


@router.post("/v1/enforcement-cases/{case_id}/appeal")
async def file_appeal(case_id: uuid.UUID, body: AppealIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    """The person appeals a Level 2+ action within the appeal window, with their reasons and documents."""
    return await idem.run(session, actor, lambda: service.file_appeal(session, actor, case_id, body.reason, body.evidence))


@router.post("/v1/admin/enforcement-cases/{case_id}/appeal/decision")
async def decide_appeal(case_id: uuid.UUID, body: AppealDecisionIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.decide_appeal(session, actor, case_id, body))


@router.get("/v1/admin/dead-letters")
async def dead_letters(actor: CurrentActor, session: DbSession, limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0)):
    await service.staff(session, actor, Cap.DLQ_READ)
    rows = (await session.scalars(select(ConsumerFailure).where(ConsumerFailure.status == "DEAD").order_by(ConsumerFailure.created_at.desc()).limit(limit).offset(offset))).all()
    return [{"id": r.id, "eventType": r.event_type, "consumer": r.consumer, "attempts": r.attempts, "financial": r.financial, "lastError": redact(r.last_error)} for r in rows]


class ReplayIn(BaseModel):
    justification: str | None = Field(default=None, min_length=10, max_length=2000)  # money events: for the approver


@router.post("/v1/admin/dead-letters/{failure_id}/replay",
             responses={202: {"model": ApprovalRequestOut, "description": "A money event: replay requested. It is replayed only "
                              "when another member of Financial Operations approves the approval request returned."}})
async def replay(failure_id: uuid.UUID, actor: CurrentActor, session: DbSession, response: Response, body: ReplayIn | None = None):
    """Replay a dead-lettered delivery. Other events are replayed at once ({"replayed": bool}). A money event (escrow,
    payments) is never replayed by one person: this answers 202 with a maker-checker approval request
    (DEAD_LETTER_REPLAY_FINANCIAL) and the replay happens when a second Financial Operations member approves it."""
    await service.staff(session, actor, Cap.DLQ_REPLAY)
    actor.require_step_up()
    row = await session.get(ConsumerFailure, failure_id)
    if not row:
        raise NotFound("Delivery failure not found")
    if row.status != "DEAD":
        raise Conflict("Only dead-lettered deliveries can be replayed")
    if row.financial:
        response.status_code = 202
        return await approvals.request(session, actor, "DEAD_LETTER_REPLAY_FINANCIAL", {"failureId": str(failure_id)},
                                       (body.justification if body else None) or "")
    live = await service.identity_facade.live_platform_roles(session, actor.identity_id)
    financial_ops = Cap.DLQ_REPLAY_FINANCIAL in capabilities_for(live)
    ok = await replay_dead_letter(session_factory(), failure_id, authorised_by=str(actor.identity_id), financial_ops=financial_ops)
    record_audit(session, "admin.dead_letter.replayed", object_type="ConsumerFailure", object_id=failure_id, details={"succeeded": ok})
    return {"replayed": ok}


class SwitchIn(BaseModel):
    paused: bool
    reason: str = Field(min_length=10, max_length=500)


@router.get("/v1/admin/switches")
async def list_switches(actor: CurrentActor, session: DbSession) -> list[dict]:
    """Staff: the operational switches and who last changed each one."""
    await service.staff(session, actor, Cap.SWITCHES_READ)
    return await switches.list_switches(session)


@router.put("/v1/admin/switches/{key}", status_code=202, response_model=ApprovalRequestOut)
async def set_switch(key: str, body: SwitchIn, actor: CurrentActor, session: DbSession) -> dict:
    """Ask to pause or resume one kind of action (step-up, reason). 202: a maker-checker approval request
    (SWITCH_CHANGE, status REQUESTED); the switch changes only when a second person with the same authority approves it
    (POST /v1/admin/approval-requests/{id}/decision). Money switches: Platform Admin or Financial Operations; the
    others: Platform Admin."""
    return await approvals.request(session, actor, "SWITCH_CHANGE", {"key": key, "paused": body.paused}, body.reason)


class MarketIn(markets.MarketPayload):
    reason: str = Field(min_length=10, max_length=500)


@router.get("/v1/admin/markets")
async def list_markets(actor: CurrentActor, session: DbSession) -> dict:
    """Staff: where new engagements may be offered, on whose authority, and which rules are due for review."""
    await service.staff(session, actor, Cap.MARKETS_READ)
    return await markets.list_rules(session)


@router.put("/v1/admin/markets", status_code=202, response_model=ApprovalRequestOut)
async def set_market(body: MarketIn, actor: CurrentActor, session: DbSession) -> dict:
    """Ask to open or close a market (step-up, reason, legal authority). 202: a maker-checker request (MARKET_CHANGE); it takes
    effect when a second person in Legal or Compliance approves it."""
    return await approvals.request(session, actor, "MARKET_CHANGE", body.model_dump(mode="json", exclude={"reason"}), body.reason)


class FeeScheduleIn(escrow_facade.FeeSchedulePayload):
    reason: str = Field(min_length=10, max_length=500)


@router.get("/v1/admin/fee-schedules")
async def list_fee_schedules(actor: CurrentActor, session: DbSession) -> dict:
    """Staff: every published platform fee, newest first, with who pays it, the signed decision and the one in force."""
    await service.staff(session, actor, Cap.FEES_READ)
    return await escrow_facade.list_fee_schedules(session)


@router.post("/v1/admin/fee-schedules", status_code=202, response_model=ApprovalRequestOut)
async def request_fee_schedule(body: FeeScheduleIn, actor: CurrentActor, session: DbSession) -> dict:
    """Ask to publish a platform fee (step-up, reason, signed decision). 202: a maker-checker request (FEE_SCHEDULE_CHANGE); it
    applies to proposals sent after a second person approves it, never to a proposal or agreement that already has its fee."""
    return await approvals.request(session, actor, "FEE_SCHEDULE_CHANGE", body.model_dump(mode="json", exclude={"reason"}), body.reason)


# ---- Maker-checker approvals for privileged staff actions (admin/approvals.py) -----------------------------------------

@router.post("/v1/admin/approval-requests", status_code=201, response_model=ApprovalRequestOut)
async def create_approval_request(body: ApprovalRequestIn, actor: CurrentActor, session: DbSession) -> dict:
    """Ask for a privileged action (step-up). Nothing changes until a different staff member with the required role
    approves it. The older direct endpoints (staff roles, switches, financial exceptions, money replays, audit exports)
    create the same requests."""
    return await approvals.request(session, actor, body.kind, body.payload, body.justification)


@router.get("/v1/admin/approval-requests", response_model=list[ApprovalRequestOut])
async def list_approval_requests(actor: CurrentActor, session: DbSession, status_: str | None = Query(default=None, alias="status"),
                                 kind: str | None = None, mine: bool = False, awaitingMe: bool = False,
                                 limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0)) -> list[dict]:
    """Staff: approval requests, newest first. ``mine``: ones I asked for; ``awaitingMe``: ones I can decide now."""
    return await approvals.list_requests(session, actor, status_, kind, mine, awaitingMe, limit, offset)


@router.get("/v1/admin/approval-requests/summary", response_model=ApprovalSummaryOut)
async def approval_summary(actor: CurrentActor, session: DbSession) -> dict:
    return await approvals.summary(session, actor)


@router.get("/v1/admin/approval-requests/{request_id}", response_model=ApprovalRequestOut)
async def get_approval_request(request_id: uuid.UUID, actor: CurrentActor, session: DbSession) -> dict:
    return await approvals.get(session, actor, request_id)


@router.post("/v1/admin/approval-requests/{request_id}/decision", response_model=ApprovalRequestOut)
async def decide_approval_request(request_id: uuid.UUID, body: ApprovalDecisionIn, actor: CurrentActor, session: DbSession) -> dict:
    """Approve (the action is carried out now: APPLIED, or FAILED with applyError) or reject (with a note). Step-up; never
    the requester, nor the person a role change is about."""
    return await approvals.decide(session, actor, request_id, body.approve, body.note)


@router.post("/v1/admin/approval-requests/{request_id}/cancel", response_model=ApprovalRequestOut)
async def cancel_approval_request(request_id: uuid.UUID, actor: CurrentActor, session: DbSession) -> dict:
    """The requester withdraws a request that is still waiting."""
    return await approvals.cancel(session, actor, request_id)


@router.get("/v1/admin/worker")
async def worker(actor: CurrentActor, session: DbSession) -> dict:
    """Staff: how far behind the background worker is (the same numbers as GET /metrics)."""
    await service.staff(session, actor, Cap.HEALTH_READ)
    return await metrics.worker_backlog(session)


class DestinationOut(BaseModel):
    id: str  # registry id (D01-D24), or APPROVALS / AI_GOVERNANCE
    slug: str
    route: str  # /platform-admin/<slug>
    title: str
    group: str


class MyCapabilitiesOut(BaseModel):
    capabilities: list[str]
    destinations: list[DestinationOut]  # registry order, only those whose read capability is held


@router.get("/v1/admin/me/capabilities", response_model=MyCapabilitiesOut)
async def my_capabilities(actor: CurrentActor) -> dict:
    """Staff: what this staff sign-in may see and do now (live roles), and the console pages it opens, in sidebar order.
    The web app draws the navigation and guards its routes from this; every API still checks for itself."""
    if not actor.admin_session:
        raise Forbidden("Staff tools need a staff sign-in. Sign in on the staff sign-in page.", code="ADMIN_SESSION_REQUIRED")
    actor.require_capability(*ALL_CAPABILITIES)  # staff only, with MFA
    caps = actor_capabilities(actor)
    return {"capabilities": sorted(caps),
            "destinations": [{"id": d.id, "slug": d.slug, "route": d.route, "title": d.title, "group": d.group}
                             for d in destinations_for(caps)]}


@router.get("/v1/admin/overview")
async def overview(actor: CurrentActor, session: DbSession) -> dict:
    """Staff: platform counts (accounts, professional profiles, open verification checks)."""
    return await service.overview(session, actor)



# ---- User reports ------------------------------------------------------------------------------------------------

@router.post("/v1/reports", status_code=201)
async def submit_report(body: ReportIn, actor: CurrentActor, session: DbSession):
    """Report a profile, account, organisation, review or message to Trust & Safety. The reported person is never told
    who reported; a report never restricts anyone by itself."""
    from zoikorum.domains.admin import reports
    return await reports.submit(session, actor, body)


@router.get("/v1/reports/mine")
async def my_reports(actor: CurrentActor, session: DbSession):
    from zoikorum.domains.admin import reports
    return await reports.mine(session, actor)


@router.get("/v1/admin/enforcement-cases/{case_id}/reports")
async def case_reports(case_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    from zoikorum.domains.admin import reports
    await service.staff(session, actor, Cap.SAFETY_REPORTS_READ)
    return await reports.for_case(session, actor, case_id)


@router.post("/v1/admin/enforcement-cases/{case_id}/close")
async def close_case(case_id: uuid.UUID, body: CloseCaseIn, actor: CurrentActor, session: DbSession):
    """Reviewed, no action needed. Reporters are told it was reviewed."""
    return await service.close_case(session, actor, case_id, body.reason)



@router.post("/v1/enforcement-cases/{case_id}/remediation/{index}/done")
async def remediation_done(case_id: uuid.UUID, index: int, body: RemediationDoneIn, actor: CurrentActor, session: DbSession):
    return await service.remediation_done(session, actor, case_id, index, body.note)


@router.post("/v1/admin/enforcement-cases/{case_id}/remediation/{index}/confirm")
async def remediation_confirm(case_id: uuid.UUID, index: int, actor: CurrentActor, session: DbSession):
    return await service.remediation_confirm(session, actor, case_id, index)


@router.post("/v1/admin/enforcement-cases/{case_id}/executive-override")
async def executive_override(case_id: uuid.UUID, body: OverrideIn, actor: CurrentActor, session: DbSession):
    """Executive final authority: end an active action, with a recorded justification."""
    return await service.executive_override(session, actor, case_id, body.reason)



# ---- Incident register ---------------------------------------------------------------------------------------------

@router.get("/v1/admin/incidents")
async def incidents(actor: CurrentActor, session: DbSession, status_: str | None = Query(default=None, alias="status")):
    from zoikorum.domains.admin import incidents as register
    return await register.list_incidents(session, actor, status_)


@router.post("/v1/admin/incidents", status_code=201)
async def open_incident(body: IncidentIn, actor: CurrentActor, session: DbSession):
    from zoikorum.domains.admin import incidents as register
    return await register.open_incident(session, actor, body)


@router.patch("/v1/admin/incidents/{incident_id}")
async def update_incident(incident_id: uuid.UUID, body: IncidentUpdateIn, actor: CurrentActor, session: DbSession):
    from zoikorum.domains.admin import incidents as register
    return await register.update_incident(session, actor, incident_id, body)


@router.get("/v1/admin/kpis")
async def platform_kpis(actor: CurrentActor, session: AnalyticsSession, since: datetime | None = Query(None, alias="from"),
                        until: datetime | None = Query(None, alias="to")) -> dict:
    """Staff: platform KPIs for a period (default the last 30 days): board figures, onboarding, trust, engagements,
    money through escrow, disputes and enforcement."""
    from zoikorum.domains.admin import kpis

    return await kpis.report(session, actor, since, until)


class FlagIn(BaseModel):
    rolloutPct: int = Field(ge=0, le=100)
    organizationIds: list[uuid.UUID] = Field(default_factory=list, max_length=200)
    reason: str = Field(min_length=10, max_length=500)


@router.get("/v1/flags")
async def my_flags(actor: OptionalActor, session: DbSession) -> dict:
    """Which feature flags are on for the signed-in person (and their organisation), for the web app."""
    from zoikorum.domains.admin import flags
    from zoikorum.domains.buyer import facade as buyer_facade

    org = None
    if actor:
        orgs = await buyer_facade.list_identity_organizations(session, actor.identity_id)
        org = orgs[0] if orgs else None
    return {k: await flags.enabled(session, k, actor.identity_id if actor else None, org) for k in flags.FLAGS}


@router.get("/v1/admin/flags")
async def list_flags(actor: CurrentActor, session: DbSession) -> list[dict]:
    from zoikorum.domains.admin import flags

    await service.staff(session, actor, Cap.FLAGS_MANAGE)
    return await flags.list_flags(session)


@router.get("/v1/admin/flags/{key}/fairness")
async def flag_fairness(key: str, actor: CurrentActor, session: DbSession) -> dict:
    """Ranking experiments: each group's share of top-10 search places with and without the change."""
    from zoikorum.domains.admin import flags

    await service.staff(session, actor, Cap.FLAGS_MANAGE)
    return await flags.fairness(session, key)


@router.put("/v1/admin/flags/{key}")
async def set_flag(key: str, body: FlagIn, actor: CurrentActor, session: DbSession) -> dict:
    """Platform Admin: roll a flag out to a percentage of people and named organisations (step-up, reason, audited)."""
    from zoikorum.domains.admin import flags

    return await flags.set_flag(session, actor, key, body.rolloutPct, body.organizationIds, body.reason)


class ApiKeyTierIn(BaseModel):
    tier: Literal["STANDARD", "ENTERPRISE"]


@router.put("/v1/admin/api-keys/{key_id}/tier")
async def set_api_key_tier(key_id: uuid.UUID, body: ApiKeyTierIn, actor: CurrentActor, session: DbSession) -> dict:
    """Platform Admin: the request budget agreed with the organisation for this key."""
    from zoikorum.domains.buyer import facade as buyer_facade
    return await buyer_facade.set_api_key_tier(session, actor, key_id, body.tier)


@router.get("/v1/procurement-pack")
async def procurement_pack(actor: CurrentActor, format: Literal["pdf", "json"] = "pdf") -> Response:
    """Signed-in customers: the security and compliance summary for a procurement review, built from live configuration."""
    from zoikorum.domains.admin import procurement

    data, name, media = procurement.render(format)
    return Response(data, media_type=media, headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})


@router.get("/v1/admin/risk")
async def risk_top(actor: CurrentActor, session: DbSession, limit: int = 25) -> list[dict]:
    """Trust & Safety: the highest risk scores (last 30 days) with the signals behind them. Advisory only."""
    from zoikorum.domains.ai import facade as ai_facade
    return await ai_facade.risk_top(session, actor, max(1, min(limit, 100)))


@router.get("/v1/admin/risk/{subject_type}/{subject_id}")
async def risk_of(subject_type: Literal["IDENTITY", "ORGANIZATION"], subject_id: uuid.UUID, actor: CurrentActor, session: DbSession) -> dict:
    from zoikorum.domains.ai import facade as ai_facade
    return await ai_facade.risk_explain(session, actor, subject_type, subject_id)


@router.get("/v1/admin/audit/archives")
async def audit_archives(actor: CurrentActor, session: DbSession) -> list[dict]:
    """Audit records archived to write-once storage after 90 days, newest first."""
    from zoikorum.domains.audit import facade as audit_facade
    return await audit_facade.list_archives(session, actor)


@router.post("/v1/admin/audit/archives/{archive_id}/verify")
async def verify_audit_archive(archive_id: uuid.UUID, actor: CurrentActor, session: DbSession) -> dict:
    """Read an archive back and check its fingerprint and hash chain."""
    from zoikorum.domains.audit import facade as audit_facade
    return await audit_facade.verify_archive(session, actor, archive_id)



class AdminConfigSettingOut(BaseModel):
    key: str  # the environment variable, e.g. ZK_PLATFORM_FEE_BPS
    value: str
    description: str | None


class AdminConfigGroupOut(BaseModel):
    domain: str
    settings: list[AdminConfigSettingOut]


class AdminConfigOut(BaseModel):
    environment: str
    version: str | None
    groups: list[AdminConfigGroupOut]


@router.get("/v1/admin/config", response_model=AdminConfigOut)
async def admin_config(actor: CurrentActor):
    """Platform Admin: the business rules in force (fees, windows, limits, service levels, providers). Secrets,
    credentials and connection strings are never included."""
    return service.admin_config(actor)


# Staff console federated search (admin/search.py), mounted by main.py as this domain's admin_router.
from zoikorum.domains.admin.search import router as admin_router  # noqa: E402,F401

# Case owners and escalations across the staff console (admin/assignments.py).
from zoikorum.domains.admin.assignments import router as _assignments_router  # noqa: E402

router.include_router(_assignments_router)

# Conflicts of interest, Level 4 referrals, fraud-alert intake and Level 3+ post-reviews (admin/governance.py).
from zoikorum.domains.admin.governance import router as _governance_router  # noqa: E402

router.include_router(_governance_router)
