"""Proposal facade - CONTRACT. Signatures and DTOs are fixed."""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from zoikorum.domains.proposal.models import Proposal, ProposalRequest


@dataclass(frozen=True)
class RequestSummary:
    id: uuid.UUID
    organization_id: uuid.UUID
    buyer_identity_id: uuid.UUID
    professional_id: uuid.UUID
    offering_id: uuid.UUID | None
    engagement_type: str
    status: str
    nda_required: bool


@dataclass(frozen=True)
class ProposalSummary:
    id: uuid.UUID
    request_id: uuid.UUID
    organization_id: uuid.UUID
    buyer_identity_id: uuid.UUID
    professional_id: uuid.UUID
    status: str
    total_minor: int
    currency: str
    policy_version_id: uuid.UUID | None


async def get_request(session: AsyncSession, request_id: uuid.UUID) -> RequestSummary | None:
    r = await session.get(ProposalRequest, request_id)
    if r is None:
        return None
    return RequestSummary(id=r.id, organization_id=r.organization_id, buyer_identity_id=r.buyer_identity_id,
                          professional_id=r.professional_id, offering_id=r.offering_id, engagement_type=r.engagement_type,
                          status=r.status, nda_required=r.nda_required)


async def market_facts(session: AsyncSession, request_id: uuid.UUID) -> dict:
    """Policy attributes for the market check: what the engagement is about and where the work is done."""
    from zoikorum.domains.proposal.service import market_facts as facts

    r = await session.get(ProposalRequest, request_id)
    return facts(r) if r else {}


async def assistance_brief(session: AsyncSession, request_id: uuid.UUID) -> dict | None:
    r = await session.get(ProposalRequest, request_id)
    if not r:
        return None
    return {"service": r.service, "objective": r.objective, "details": r.details,
            "engagementType": r.engagement_type, "duration": r.estimated_duration,
            "ndaRequired": r.nda_required, "ndaAccepted": r.nda_accepted_at is not None}


async def get_proposal(session: AsyncSession, proposal_id: uuid.UUID) -> ProposalSummary | None:
    p = await session.get(Proposal, proposal_id)
    if p is None:
        return None
    return ProposalSummary(id=p.id, request_id=p.request_id, organization_id=p.organization_id,
                           buyer_identity_id=p.buyer_identity_id, professional_id=p.professional_id, status=p.status,
                           total_minor=p.total_minor, currency=p.currency, policy_version_id=p.policy_version_id)


async def messaging_access(session: AsyncSession, request_id: uuid.UUID) -> tuple[str, bool, bool] | None:
    """Read-only messaging metadata; keep the existing request DTO contract unchanged."""
    r = await session.get(ProposalRequest, request_id)
    if r is None:
        return None
    accepted = await session.scalar(
        select(Proposal.id).where(Proposal.request_id == request_id, Proposal.status == "ACCEPTED")
    )
    can_send = r.status in {"OPEN", "PROPOSAL_RECEIVED"} or accepted is not None
    return r.service, not r.nda_required or r.nda_accepted_at is not None, can_send
async def response_stats(session: AsyncSession, professional_id: uuid.UUID) -> dict[str, float | int | None]:
    """How quickly a professional answers requests (first proposal sent, or a decline), for the public profile."""
    from statistics import median

    from sqlalchemy import select

    reqs = (await session.scalars(select(ProposalRequest).where(
        ProposalRequest.professional_id == professional_id, ProposalRequest.sent_at.is_not(None)))).all()
    if not reqs:
        return {"requests": 0, "responded": 0, "medianHours": None}
    sent = {r.id: r.sent_at for r in reqs}
    first = {p.request_id: p.submitted_at for p in (await session.scalars(select(Proposal).where(
        Proposal.request_id.in_(list(sent)), Proposal.submitted_at.is_not(None)))).all()}
    hours = []
    for r in reqs:
        answered = first.get(r.id) or (r.closed_at if r.status == "DECLINED" else None)
        if answered:
            hours.append(max(0.0, (answered - r.sent_at).total_seconds() / 3600))
    return {"requests": len(reqs), "responded": len(hours), "medianHours": round(median(hours), 1) if hours else None}


async def open_request_counts(session: AsyncSession, professional_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    """Requests sent to each professional and still open (awaiting or holding a proposal)."""
    from sqlalchemy import func

    if not professional_ids:
        return {}
    rows = (await session.execute(select(ProposalRequest.professional_id, func.count()).where(
        ProposalRequest.professional_id.in_(professional_ids), ProposalRequest.status.in_(("OPEN", "PROPOSAL_RECEIVED")))
        .group_by(ProposalRequest.professional_id))).all()
    return dict(rows)


async def buyer_relationships(session: AsyncSession, professional_id: uuid.UUID) -> dict[uuid.UUID, dict]:
    """Organisations that have sent this professional a request: how many, and when last (saved buyers)."""
    from sqlalchemy import func

    rows = (await session.execute(select(ProposalRequest.organization_id, func.count(), func.max(ProposalRequest.sent_at))
                                  .where(ProposalRequest.professional_id == professional_id, ProposalRequest.sent_at.is_not(None))
                                  .group_by(ProposalRequest.organization_id))).all()
    return {org: {"requests": n, "lastRequestAt": last} for org, n, last in rows}


async def files_for(session: AsyncSession, request_id: uuid.UUID, proposal_id: uuid.UUID | None):
    """The request's attachments and the accepted proposal's attachments."""
    from zoikorum.domains.proposal.models import Proposal, ProposalRequest
    from zoikorum.shared.uploads import FileRef

    out = []
    r = await session.get(ProposalRequest, request_id)
    for f in (r.attachments if r else []):
        out.append(FileRef("Request", f["name"], f["sha256"], int(f.get("size", 0)), r.sent_at or r.created_at,
                           f"/v1/proposal-requests/{request_id}/attachments/{f['sha256']}"))
    p = await session.get(Proposal, proposal_id) if proposal_id else None
    for f in (p.attachments if p else []):
        out.append(FileRef("Proposal", f["name"], f["sha256"], int(f.get("size", 0)), p.submitted_at or p.created_at,
                           f"/v1/proposals/{proposal_id}/attachments/{f['sha256']}"))
    return out


async def win_stats(session: AsyncSession, professional_id: uuid.UUID, since=None) -> dict[str, int]:
    """Proposals the professional sent, and how many buyers accepted (own performance insights)."""
    from sqlalchemy import func, select

    q = select(Proposal.status, func.count()).where(Proposal.professional_id == professional_id, Proposal.submitted_at.is_not(None))
    if since is not None:
        q = q.where(Proposal.submitted_at >= since)
    rows = dict((await session.execute(q.group_by(Proposal.status))).all())
    return {"submitted": sum(rows.values()), "accepted": rows.get("ACCEPTED", 0),
            "declinedByBuyer": rows.get("REJECTED", 0), "open": sum(rows.get(s, 0) for s in ("SUBMITTED", "UNDER_REVIEW", "REVISION_REQUESTED", "PENDING_APPROVAL"))}


async def committed_for_cost_center(session: AsyncSession, cost_center_id: uuid.UUID, since, currency: str) -> int:
    """Value of proposals accepted against a cost centre since a date, in one currency (quarterly budget check)."""
    from sqlalchemy import func, select

    return await session.scalar(select(func.coalesce(func.sum(Proposal.total_minor), 0)).join(
        ProposalRequest, ProposalRequest.id == Proposal.request_id).where(
        ProposalRequest.cost_center_id == cost_center_id, Proposal.status == "ACCEPTED", Proposal.currency == currency,
        Proposal.decided_at >= since)) or 0


async def accepted_values(session: AsyncSession, specializations: list[str], currency: str, engagement_type: str | None = None) -> list[int]:
    """Totals of accepted proposals for these specializations in one currency (pricing guidance; amounts only)."""
    from sqlalchemy import select

    q = select(Proposal.total_minor).join(ProposalRequest, ProposalRequest.id == Proposal.request_id).where(
        Proposal.status == "ACCEPTED", Proposal.currency == currency, ProposalRequest.specialization.in_(specializations))
    if engagement_type:
        q = q.where(ProposalRequest.engagement_type == engagement_type)
    return [int(v) for v in (await session.scalars(q)).all()]


async def milestone_terms(session: AsyncSession, proposal_id: uuid.UUID) -> dict | None:
    """The proposal's milestone plan and deliverables (policy checks milestone shape before submission and acceptance):
    {"totalMinor", "milestones": [{title, amountMinor, deliverableKeys}], "deliverables": [{key, title, acceptanceCriteria}]}."""
    p = await session.get(Proposal, proposal_id)
    if p is None:
        return None
    return {"totalMinor": p.total_minor,
            "milestones": [{"title": m.get("title"), "amountMinor": m.get("amountMinor"), "deliverableKeys": list(m.get("deliverableKeys") or [])}
                           for m in p.milestones],
            "deliverables": [{"key": d.get("key"), "title": d.get("title"), "acceptanceCriteria": d.get("acceptanceCriteria") or ""}
                             for d in p.deliverables if isinstance(d, dict)]}


async def request_specialization(session: AsyncSession, request_id: uuid.UUID) -> str | None:
    """The specialization slug the buyer asked for (None when the request named none)."""
    return await session.scalar(select(ProposalRequest.specialization).where(ProposalRequest.id == request_id))
