"""Platform fee schedules (closure addendum R3): who pays the fee, how much, from when, on whose authority.

Finance publishes a schedule through a maker-checker request (admin/approvals.py). A published version is never edited; a newer
one replaces it from its start date. The version in force when a proposal is sent is fixed in its quote, then in the signed
agreement and the escrow account, so a later schedule never changes the price of agreed work.

* payer BUYER: the fee is added when a milestone is funded; the professional receives the full price. Work that is refunded gets
  its fee back too.
* payer PROFESSIONAL: the fee is taken from each release; the buyer pays nothing on top.

Without any schedule the earlier rule applies (ZK_PLATFORM_FEE_BPS, taken from the release), unless ZK_FEE_SCHEDULE_REQUIRED is on:
then no proposal can be sent or accepted until Finance has published one."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import AwareDatetime, BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from zoikorum.config import get_settings
from zoikorum.domains.escrow.models import FeeSchedule
from zoikorum.shared import clock
from zoikorum.shared.errors import Conflict
from zoikorum.shared.events import record_audit
from zoikorum.shared.money import Money

BUYER, PROFESSIONAL = "BUYER", "PROFESSIONAL"
CHARGE_CODE = "PLATFORM_FEE"


class FeeSchedulePayload(BaseModel):
    payer: Literal["BUYER", "PROFESSIONAL"]
    rateBps: int = Field(strict=True, ge=0, le=3000)  # 500 = 5%
    effectiveFrom: AwareDatetime | None = None  # empty, or already past when approved: from the approval
    authority: str = Field(min_length=5, max_length=500)  # the signed fee decision


def reference(quote_id: uuid.UUID | str | None) -> str | None:
    """How people see a fee quote: the same on the proposal, payment, invoice and payout statement."""
    return f"ZK-FEE-{uuid.UUID(str(quote_id)).hex[:8].upper()}" if quote_id else None


def percent(bps: int) -> str:
    return f"{bps / 100:g}%"


def describe(p: FeeSchedulePayload) -> str:
    start = f" from {p.effectiveFrom:%d %b %Y %H:%M %Z}" if p.effectiveFrom else ""
    return f"Platform fee: {percent(p.rateBps)} paid by the {p.payer.lower()}{start}"


def fee_on(amount_minor: int, currency: str, bps: int) -> int:
    return Money(amount_minor, currency).percentage_bps(bps).minor if amount_minor and bps else 0


async def current(session: AsyncSession, at: datetime | None = None) -> FeeSchedule | None:
    return await session.scalar(select(FeeSchedule).where(FeeSchedule.effective_from <= (at or clock.now()))
                                .order_by(FeeSchedule.effective_from.desc(), FeeSchedule.version.desc()).limit(1))


async def quote(session: AsyncSession, amounts: list[int], currency: str) -> dict | None:
    """The fee for work priced in these milestones, fixed for the proposal. None: no schedule, the earlier rule applies."""
    s = await current(session)
    if s is None:
        if get_settings().fee_schedule_required:
            raise Conflict("Proposals are paused: the platform fee has not been published yet.", code="FEE_SCHEDULE_MISSING")
        return None
    work, fee = sum(amounts), sum(fee_on(a, currency, s.rate_bps) for a in amounts)
    return {"quoteId": str(uuid.uuid4()), "scheduleId": str(s.id), "version": s.version, "chargeCode": CHARGE_CODE, "payer": s.payer,
            "rateBps": s.rate_bps, "rounding": "HALF_UP_PER_MILESTONE", "refundRule": "RETURNED_WITH_REFUNDED_WORK", "currency": currency,
            "workMinor": work, "feeMinor": fee, "buyerTotalMinor": work + fee if s.payer == BUYER else work,
            "professionalNetMinor": work if s.payer == BUYER else work - fee}


async def list_schedules(session: AsyncSession) -> dict:
    rows = (await session.scalars(select(FeeSchedule).order_by(FeeSchedule.version.desc()))).all()
    now = await current(session)
    return {"required": get_settings().fee_schedule_required, "fallback": {"payer": PROFESSIONAL, "rateBps": get_settings().platform_fee_bps},
            "currentVersion": now.version if now else None,
            "items": [{"id": s.id, "version": s.version, "payer": s.payer, "rateBps": s.rate_bps, "effectiveFrom": s.effective_from,
                       "authority": s.authority, "requestedBy": s.requested_by, "approvedBy": s.approved_by} for s in rows]}


async def publish(session: AsyncSession, p: FeeSchedulePayload, requested_by: uuid.UUID, approved_by: uuid.UUID) -> dict:
    version = (await session.scalar(select(func.max(FeeSchedule.version))) or 0) + 1  # unique: a parallel publish fails, never overwrites
    s = FeeSchedule(id=uuid.uuid4(), version=version, payer=p.payer, rate_bps=p.rateBps, authority=p.authority.strip(),
                    effective_from=max(p.effectiveFrom or clock.now(), clock.now()), requested_by=requested_by, approved_by=approved_by)
    session.add(s)
    await session.flush()
    record_audit(session, "escrow.fee_schedule.published", object_type="FeeSchedule", object_id=s.id,
                 details={**p.model_dump(mode="json"), "version": version, "effectiveFrom": s.effective_from.isoformat(),
                          "requestedBy": str(requested_by), "approvedBy": str(approved_by)})
    return {"id": str(s.id), "version": version}
