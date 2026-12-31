from __future__ import annotations

import uuid
from typing import Literal

from fastapi import APIRouter, Query, Request, Response
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

from zoikorum.domains.contract import service, tasks
from zoikorum.domains.contract.schemas import (
    AcceptIn, AdminContractOut, AdminContractSummaryOut,
    PartialOfferIn, ChangeOrderDecisionIn, ChangeOrderIn, ContractOut, ContractSummaryOut, DraftTextIn, EvidenceIn, ReviewIn,
    RevisionIn, SignIn, SubmissionDraftOut, SubmitIn, TerminateIn, TerminationDecisionIn,
)
from zoikorum.shared.auth import CurrentActor
from zoikorum.shared.db import DbSession
from zoikorum.shared.http import Page
from zoikorum.shared.idempotency import IdempotencyKey
from zoikorum.shared.uploads import file_response

router = APIRouter(tags=["contracts"])


# ---- Tasks (tasks.py) --------------------------------------------------------------------
@router.get("/v1/contracts/{contract_id}/tasks", response_model=list[tasks.TaskOut])
async def list_tasks(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    """The engagement's shared checklist: who does what by when (not part of the signed terms)."""
    return await tasks.list_tasks(session, actor, contract_id)


@router.post("/v1/contracts/{contract_id}/tasks", response_model=tasks.TaskOut, status_code=201)
async def add_task(contract_id: uuid.UUID, body: tasks.TaskIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: tasks.add(session, actor, contract_id, body), status_code=201)


@router.patch("/v1/contract-tasks/{task_id}", response_model=tasks.TaskOut)
async def update_task(task_id: uuid.UUID, body: tasks.TaskPatch, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: tasks.update(session, actor, task_id, body))


@router.delete("/v1/contract-tasks/{task_id}", status_code=204)
async def remove_task(task_id: uuid.UUID, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    await idem.run(session, actor, lambda: tasks.remove(session, actor, task_id), status_code=204)
    return Response(status_code=204)
Role = Literal["buyer", "professional"]


@router.get("/v1/contracts", response_model=Page[ContractOut])
async def list_contracts(actor: CurrentActor, session: DbSession, role: Role = "buyer", status_: str | None = Query(default=None, alias="status"),
                         cursor: str | None = None, limit: int | None = Query(default=None, ge=1, le=100)):
    return await service.list_contracts(session, actor, role, status_, cursor, limit)


@router.get("/v1/contracts/summary", response_model=ContractSummaryOut)
async def summary(actor: CurrentActor, session: DbSession, role: Role = "buyer"):
    return await service.summary(session, actor, role)


@router.get("/v1/contracts/{contract_id}", response_model=ContractOut)
async def get_contract(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    return await service.get_contract(session, actor, contract_id)


@router.get("/v1/contracts/{contract_id}/document", response_class=PlainTextResponse)
async def document(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    """The full agreement text. Every read is recorded in the audit log."""
    text, sha = await service.get_document(session, actor, contract_id)
    return PlainTextResponse(text, headers={"X-Document-SHA256": sha})


@router.get("/v1/contracts/{contract_id}/versions/{version}/document", response_class=PlainTextResponse)
async def version_document(contract_id: uuid.UUID, version: int, actor: CurrentActor, session: DbSession):
    text, sha = await service.get_document(session, actor, contract_id, version)
    return PlainTextResponse(text, headers={"X-Document-SHA256": sha})
@router.get("/v1/contracts/{contract_id}/document.pdf")
async def document_pdf(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession) -> Response:
    """The agreement as a PDF (current version), with its SHA-256 on every page. Audited."""
    return _pdf(*await service.document_pdf(session, actor, contract_id))


@router.get("/v1/contracts/{contract_id}/versions/{version}/document.pdf")
async def version_document_pdf(contract_id: uuid.UUID, version: int, actor: CurrentActor, session: DbSession) -> Response:
    return _pdf(*await service.document_pdf(session, actor, contract_id, version))


def _pdf(data: bytes, name: str) -> Response:
    return Response(data, media_type="application/pdf", headers={
        "Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})


@router.get("/v1/contracts/{contract_id}/files/{sha256}")
async def delivered_file(contract_id: uuid.UUID, sha256: str, actor: CurrentActor, session: DbSession) -> Response:
    """Opens a file the professional delivered with a milestone. Audited."""
    return file_response(*await service.submission_file(session, actor, contract_id, sha256))


@router.post("/v1/contracts/{contract_id}/sign", response_model=ContractOut)
async def sign(contract_id: uuid.UUID, body: SignIn, request: Request, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    """Buyer signs first, then the professional countersigns. Needs a fresh two-step confirmation."""
    ip = request.client.host if request.client else None
    return await idem.run(session, actor, lambda: service.sign(session, actor, contract_id, body, ip))


@router.post("/v1/contracts/{contract_id}/change-orders", response_model=ContractOut)
async def propose_change_order(
    contract_id: uuid.UUID, body: ChangeOrderIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey
):
    return await idem.run(session, actor, lambda: service.propose_change_order(session, actor, contract_id, body))


@router.post("/v1/change-orders/{change_order_id}/approve", response_model=ContractOut)
async def approve_change_order(
    change_order_id: uuid.UUID, actor: CurrentActor, session: DbSession, idem: IdempotencyKey
):
    return await idem.run(session, actor, lambda: service.decide_change_order(session, actor, change_order_id, True, None))


@router.post("/v1/change-orders/{change_order_id}/reject", response_model=ContractOut)
async def reject_change_order(
    change_order_id: uuid.UUID, body: ChangeOrderDecisionIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey
):
    return await idem.run(
        session, actor, lambda: service.decide_change_order(session, actor, change_order_id, False, body.reason)
    )


@router.get("/v1/milestones/{milestone_id}/submission-draft", response_model=SubmissionDraftOut)
async def submission_draft(milestone_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    """Professional: the delivery being prepared, one item per deliverable, with what still blocks sending it."""
    return await service.get_submission_draft(session, actor, milestone_id)


@router.patch("/v1/milestones/{milestone_id}/submission-draft", response_model=SubmissionDraftOut)
async def save_submission_draft(milestone_id: uuid.UUID, body: DraftTextIn, actor: CurrentActor, session: DbSession):
    """Autosave of the message to the buyer and the note on each deliverable."""
    return await service.save_draft_text(session, actor, milestone_id, body)


@router.delete("/v1/milestones/{milestone_id}/submission-draft", response_model=SubmissionDraftOut)
async def discard_submission_draft(milestone_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    return await service.discard_draft(session, actor, milestone_id)


@router.post("/v1/milestones/{milestone_id}/submission-draft/items/{key}/evidence", response_model=SubmissionDraftOut)
async def add_evidence(milestone_id: uuid.UUID, key: str, body: EvidenceIn, actor: CurrentActor, session: DbSession):
    """Adds a file or a link (website, shared document, code repository) to one deliverable."""
    return await service.add_evidence(session, actor, milestone_id, key, body)


@router.delete("/v1/milestones/{milestone_id}/submission-draft/items/{key}/evidence/{evidence_id}", response_model=SubmissionDraftOut)
async def remove_evidence(milestone_id: uuid.UUID, key: str, evidence_id: str, actor: CurrentActor, session: DbSession):
    return await service.remove_evidence(session, actor, milestone_id, key, evidence_id)


@router.get("/v1/milestones/{milestone_id}/submission-draft/files/{sha256}")
async def draft_file(milestone_id: uuid.UUID, sha256: str, actor: CurrentActor, session: DbSession) -> Response:
    """Professional: opens a file in their own draft."""
    return file_response(*await service.draft_file(session, actor, milestone_id, sha256))


@router.post("/v1/milestones/{milestone_id}/submit", response_model=ContractOut)
async def submit(milestone_id: uuid.UUID, body: SubmitIn, request: Request, actor: CurrentActor, session: DbSession):
    """Sends the draft for review (or, without a draft, a note and files in one step). Starts the buyer's review window."""
    ip = request.client.host if request.client else None
    return await service.submit_milestone(session, actor, milestone_id, body, ip)


@router.post("/v1/milestones/{milestone_id}/review", response_model=ContractOut)
async def review(milestone_id: uuid.UUID, body: ReviewIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    """Buyer: a verdict per deliverable. All met accepts the milestone (releasing escrow); otherwise it goes back for changes."""
    return await idem.run(session, actor, lambda: service.review_submission(session, actor, milestone_id, body))


@router.post("/v1/milestones/{milestone_id}/accept", response_model=ContractOut)
async def accept(milestone_id: uuid.UUID, actor: CurrentActor, session: DbSession, idem: IdempotencyKey, body: AcceptIn | None = None):
    return await idem.run(session, actor, lambda: service.accept_milestone(session, actor, milestone_id, body.submissionId if body else None))


class CancelCyclesIn(BaseModel):
    reason: str = Field(min_length=5, max_length=500)


@router.post("/v1/contracts/{contract_id}/cancel-remaining-cycles", response_model=ContractOut)
async def cancel_remaining_cycles(contract_id: uuid.UUID, body: CancelCyclesIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    """Retainers: the buyer cancels the cycles that have not been funded yet. Funded cycles are unaffected."""
    return await idem.run(session, actor, lambda: service.cancel_remaining_cycles(session, actor, contract_id, body.reason))


@router.get("/v1/contracts/{contract_id}/activity")
async def activity(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    """The engagement's history from the tamper-evident audit trail."""
    return await service.activity(session, actor, contract_id)


@router.get("/v1/contracts/{contract_id}/all-files")
async def all_files(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    """Every file of the engagement: request, proposal, delivered work, messages, dispute evidence."""
    return await service.files(session, actor, contract_id)


@router.get("/v1/contracts/{contract_id}/evidence-pack")
async def evidence_pack(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession,
                        format: Literal["pdf", "json", "csv"] = "pdf") -> Response:
    """The engagement record with its fingerprint (PDF, JSON or CSV), for an auditor, a regulator or a court. Audited."""
    data, name, media = await service.evidence_pack(session, actor, contract_id, format)
    return Response(data, media_type=media, headers={"Content-Disposition": f'attachment; filename="{name}"',
                                                     "Cache-Control": "no-store"})


@router.post("/v1/contracts/{contract_id}/terminate", response_model=ContractOut)
async def terminate(contract_id: uuid.UUID, body: TerminateIn, actor: CurrentActor, session: DbSession, idem: IdempotencyKey):
    """End the engagement now (nothing in escrow, no open dispute) or, with ``mutual``, ask the other side to agree.
    Needs a fresh two-step confirmation."""
    return await idem.run(session, actor, lambda: service.terminate(session, actor, contract_id, body))


@router.post("/v1/contracts/{contract_id}/termination/decision", response_model=ContractOut)
async def decide_termination(contract_id: uuid.UUID, body: TerminationDecisionIn, actor: CurrentActor, session: DbSession,
                             idem: IdempotencyKey):
    """The other side agrees to end the engagement (held money for work not accepted goes back to the buyer) or declines."""
    return await idem.run(session, actor, lambda: service.decide_termination(session, actor, contract_id, body))


@router.post("/v1/contracts/{contract_id}/termination/withdraw", response_model=ContractOut)
async def withdraw_termination(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    return await service.withdraw_termination(session, actor, contract_id)


@router.post("/v1/milestones/{milestone_id}/partial-acceptance", response_model=ContractOut)
async def offer_partial(milestone_id: uuid.UUID, body: PartialOfferIn, actor: CurrentActor, session: DbSession):
    """Buyer: offer to accept submitted work for less (with a reason). Released only if the professional agrees."""
    return await service.offer_partial_acceptance(session, actor, milestone_id, body)


@router.post("/v1/milestones/{milestone_id}/partial-acceptance/{answer}", response_model=ContractOut)
async def answer_partial(milestone_id: uuid.UUID, answer: Literal["agree", "decline"], actor: CurrentActor, session: DbSession,
                         idem: IdempotencyKey):
    return await idem.run(session, actor, lambda: service.answer_partial_acceptance(session, actor, milestone_id, answer == "agree"))


@router.post("/v1/milestones/{milestone_id}/request-revision", response_model=ContractOut)
async def request_revision(milestone_id: uuid.UUID, body: RevisionIn, actor: CurrentActor, session: DbSession):
    return await service.request_revision(session, actor, milestone_id, body)



class PauseIn(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


@router.post("/v1/contracts/{contract_id}/pause", response_model=ContractOut)
async def pause_retainer(contract_id: uuid.UUID, body: PauseIn, actor: CurrentActor, session: DbSession):
    """Buyer: pause a retainer (no new cycles until resumed)."""
    return await service.set_retainer_pause(session, actor, contract_id, True, body.reason)


@router.post("/v1/contracts/{contract_id}/resume", response_model=ContractOut)
async def resume_retainer(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession):
    return await service.set_retainer_pause(session, actor, contract_id, False, None)


@router.get("/v1/contracts/{contract_id}/policy-state")
async def policy_state(contract_id: uuid.UUID, actor: CurrentActor, session: DbSession) -> dict:
    """Buyer: what the agreed policy would decide for funding, acceptance and release, before they are tried."""
    return await service.policy_state(session, actor, contract_id)


# ---- Staff admin console -------------------------------------------------------------------------------------------
@router.get("/v1/admin/contracts", response_model=Page[AdminContractOut])
async def admin_contracts(actor: CurrentActor, session: DbSession, q: str | None = Query(default=None, max_length=200),
                          status_: str | None = Query(default=None, alias="status", max_length=30),
                          cursor: str | None = None, limit: int | None = Query(default=None, ge=1, le=100)):
    """Platform Admin / Compliance / Legal / Mediators / Financial Operations: every contract with its milestones, escrow
    money and open disputes. Reads are audited."""
    return await service.admin_contracts(session, actor, q, status_, cursor, limit)


@router.get("/v1/admin/contracts/summary", response_model=AdminContractSummaryOut)
async def admin_contract_summary(actor: CurrentActor, session: DbSession):
    return await service.admin_contract_summary(session, actor)
