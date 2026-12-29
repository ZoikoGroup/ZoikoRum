import uuid
from typing import Literal
from fastapi import APIRouter, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from zoikorum.config import get_settings
from zoikorum.domains.ai import claude, service
from zoikorum.domains.ai.models import ChatFeedback, PromptVersion, InferenceLog
from zoikorum.domains.proposal import facade as proposal
from zoikorum.domains.professional import facade as professional
from zoikorum.domains.buyer import facade as buyer
from zoikorum.domains.contract import facade as contract
from zoikorum.domains.dispute import facade as dispute
from zoikorum.shared.auth import CurrentActor
from zoikorum.shared.capabilities import Cap
from zoikorum.shared.currencies import money_text
from zoikorum.shared.db import DbSession
from zoikorum.shared.http import enforce_budget, page_of, paginate
from zoikorum.shared.errors import NotFound, Conflict
from zoikorum.shared.idempotency import IdempotencyKey
from zoikorum.shared.events import record_audit

router = APIRouter(prefix="/v1/ai", tags=["AI assistance"])


class RequestIn(BaseModel):
    requestId: uuid.UUID


class ContractIn(BaseModel):
    contractId: uuid.UUID


class DisputeIn(BaseModel):
    disputeId: uuid.UUID


class ChatIn(BaseModel):
    message: str = Field(min_length=1, max_length=4000)


class ChatFeedbackIn(BaseModel):
    rating: Literal["HELPFUL", "NOT_HELPFUL"]
    reason: Literal["accurate", "clear", "missing_sources", "too_generic", "incorrect", "other"] | None = None
    note: str | None = Field(default=None, max_length=500)


class GoldenTest(BaseModel):
    input: str = Field(min_length=1, max_length=10000)
    mustContain: list[str] = Field(min_length=1, max_length=20)


class PromptIn(BaseModel):
    promptKey: Literal["proposal-draft", "contract-summary", "dispute-summary", "match-intent"]
    targetModel: str = Field(min_length=3, max_length=100)
    instructions: str = Field(min_length=30, max_length=10000)
    goldenTests: list[GoldenTest] = Field(min_length=1, max_length=20)


@router.post("/proposal-draft")
async def proposal_draft(body: RequestIn, actor: CurrentActor, session: DbSession):
    await enforce_budget("ai", str(actor.identity_id), 20, 20, "Too many AI requests. Please wait a minute.")
    r = await proposal.get_request(session, body.requestId)
    pro = await professional.get_professional(session, r.professional_id) if r else None
    if not pro or pro.identity_id != actor.identity_id:
        raise NotFound("Request not found")
    facts = await proposal.assistance_brief(session, r.id)
    if facts["ndaRequired"] and not facts["ndaAccepted"]:
        raise Conflict("Accept the NDA before using request details", code="NDA_REQUIRED")
    fallback = f"Proposal working draft for {facts['service']}\nObjective: {facts['objective']}\nScope: {facts['details']}\nDuration: {facts['duration']}\nConfirm deliverables, exclusions, fees and milestone dates before submitting."
    return await service.infer(session, actor.identity_id, "proposal-draft", r.id, facts, fallback)


@router.post("/contract-summary")
async def contract_summary(body: ContractIn, actor: CurrentActor, session: DbSession):
    await enforce_budget("ai", str(actor.identity_id), 20, 20, "Too many AI requests. Please wait a minute.")
    c = await contract.get_contract(session, body.contractId)
    pro = await professional.get_professional(session, c.professional_id) if c else None
    if not c or (not await buyer.get_member_roles(session, c.organization_id, actor.identity_id) and (not pro or pro.identity_id != actor.identity_id)):
        raise NotFound("Contract not found")
    facts = await contract.assistance_terms(session, c.id)
    fallback = f"{c.reference}, version {c.contract_version}\nValue: {money_text(c.total_minor, c.currency)}\n" + "\n".join(f"Milestone {m.sequence}: {m.title}; {money_text(m.amount_minor, m.currency)}; due {m.due_date or 'not specified'}" for m in c.milestones)
    return {**await service.infer(session, actor.identity_id, "contract-summary", c.id, facts, fallback), "documentHash": c.terms_hash}


@router.post("/dispute-summary")
async def dispute_summary(body: DisputeIn, actor: CurrentActor, session: DbSession):
    await enforce_budget("ai", str(actor.identity_id), 20, 20, "Too many AI requests. Please wait a minute.")
    actor.require_capability(Cap.DISPUTES_MEDIATE)
    facts = await dispute.assistance_evidence(session, body.disputeId, actor.identity_id)
    if not facts:
        raise NotFound("Assigned dispute not found")
    record_audit(session, "ai.dispute.evidence.read", object_type="DisputeCase", object_id=body.disputeId)
    fallback = f"{facts['reference']}: {facts['category']}\nReported issue: {facts['summary']}\n" + "\n".join(f"Evidence {e['id']} ({e['party']}): {e['description']}" for e in facts["evidence"]) + "\nNo outcome is recommended by this summary."
    return await service.infer(session, actor.identity_id, "dispute-summary", body.disputeId, facts, fallback)


@router.post("/chat")
async def chat(body: ChatIn, actor: CurrentActor, session: DbSession):
    """General help-desk chat. Advisory only: it cannot read account records or perform actions."""
    await enforce_budget("ai", str(actor.identity_id), 20, 20, "Too many AI requests. Please wait a minute.")
    return await service.chat(session, actor.identity_id, body.message)


@router.post("/chat/{answer_id}/feedback")
async def chat_feedback(answer_id: uuid.UUID, body: ChatFeedbackIn, actor: CurrentActor, session: DbSession):
    """Record one person's judgement of one answer. The answer and its log stay unchanged."""
    await enforce_budget("ai-feedback", str(actor.identity_id), 30, 30, "Too many feedback requests. Please wait a minute.")
    log = await session.get(InferenceLog, answer_id)
    if not log or log.purpose != "assistant-chat" or log.requested_by != actor.identity_id:
        raise NotFound("Assistant answer not found")
    values = {"inference_id": log.id, "requested_by": actor.identity_id, "rating": body.rating,
              "reason": body.reason, "note": " ".join((body.note or "").split())[:500] or None}
    await session.execute(
        pg_insert(ChatFeedback).values(**values).on_conflict_do_update(
            index_elements=[ChatFeedback.inference_id, ChatFeedback.requested_by],
            set_={"rating": values["rating"], "reason": values["reason"], "note": values["note"]},
        )
    )
    return {"recorded": True}


@router.get("/prompts")
async def prompts(actor: CurrentActor, session: DbSession):
    actor.require_capability(Cap.AI_READ)
    return [service.prompt_out(p) for p in (await session.scalars(select(PromptVersion).order_by(PromptVersion.prompt_key, PromptVersion.version.desc()))).all()]


@router.get("/prompts/built-in")
async def built_in_prompts(actor: CurrentActor):
    """The prompts that ship with the platform (search, verification, marketplace): changed only through code review
    with their golden tests, and switched off with ZK_AI_DISABLED_PROMPTS."""
    actor.require_capability(Cap.AI_READ)
    s = get_settings()
    return [{"promptKey": p.key, "version": p.version, "purpose": p.purpose, "owner": p.owner, "targetModel": s.ai_model,
             "goldenTests": p.golden_tests, "fallback": p.fallback,
             "status": "OFF" if p.key in s.ai_disabled_prompts else ("ACTIVE" if claude.available(p) else "NOT_CONFIGURED")}
            for p in claude.BUILT_IN.values()]


@router.post("/prompts", status_code=201)
async def create_prompt(body: PromptIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.create_prompt(session, actor, body), status_code=201)


@router.post("/prompts/{prompt_id}/approve")
async def approve_prompt(prompt_id: uuid.UUID, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.approve_prompt(session, actor, prompt_id))


@router.post("/prompts/{prompt_id}/retire")
async def retire_prompt(prompt_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    actor.require_capability(Cap.AI_PROMPTS_MANAGE); actor.require_step_up()
    p = await session.get(PromptVersion, prompt_id, with_for_update=True)
    if not p:
        raise NotFound("Prompt not found")
    p.status = "RETIRED"
    record_audit(session, "ai.prompt.retired", object_type="PromptVersion", object_id=p.id)
    return service.prompt_out(p)


@router.get("/inferences")
async def inferences(actor: CurrentActor, session: DbSession, cursor: str | None = None, limit: int | None = Query(default=None, ge=1, le=100)):
    """Newest first, one page at a time (follow nextCursor)."""
    actor.require_capability(Cap.AI_READ)
    stmt, lim = paginate(select(InferenceLog), InferenceLog, cursor, limit)
    # Outputs remain within the subject's access scope; governance sees metadata only.
    return page_of((await session.scalars(stmt)).all(), lim, lambda r: {
        "id": r.id, "purpose": r.purpose, "model": r.model, "promptVersion": r.prompt_version, "inputHash": r.input_sha256,
        "fallbackUsed": r.fallback_used, "latencyMs": r.latency_ms, "createdAt": r.created_at})



class OutcomeIn(BaseModel):
    """What a person did with an AI suggestion: kept as-is, changed, or set aside (Regulator assurance s.7)."""
    purpose: Literal["proposal-draft", "contract-summary", "dispute-summary", "search-intent", "specialization-match"]
    subjectId: uuid.UUID | None = None
    outcome: Literal["USED", "EDITED", "DISCARDED"]
    note: str | None = Field(default=None, max_length=500)


@router.post("/outcomes", status_code=204)
async def record_outcome(body: OutcomeIn, actor: CurrentActor, session: DbSession) -> None:
    """The human decision on an AI suggestion, recorded in the audit trail (AI never decides; this shows who did)."""
    record_audit(session, "ai.suggestion." + body.outcome.lower(), object_type="AISuggestion",
                 object_id=body.subjectId or actor.identity_id, details={"purpose": body.purpose, "note": body.note})
