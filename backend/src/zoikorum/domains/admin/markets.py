"""Market permissions (closure addendum R5, T6): where engagements may be offered.

A rule names a combination of buyer country and type, professional country, country where the work is done, profession, currency,
operating entity and payment partner ("*" = any). Legal records it with the
authority it rests on, a review date and the wording people are shown. Changes are maker-checker requests (admin/approvals.py)
that a second person in Legal or Compliance approves.

* A closed rule that matches always wins, however general it is.
* Combinations no rule mentions stay open, until ZK_MARKETS_REQUIRE_PERMISSION is on: then only combinations with an open
  rule whose review date has not passed may go ahead.
* Remote work is done in the professional's country, on-site work in the request's work country (the buyer's when it names none),
  hybrid work in both: each place must be allowed.
* A closed market stops new requests, proposals, acceptance, first signatures, scope changes and funding (policy/service.py).
  Work that is already funded can still be delivered, accepted, paid, refunded and disputed, and every record stays readable.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Literal

from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from zoikorum.config import get_settings
from zoikorum.domains.admin.models import MarketRule
from zoikorum.shared import clock
from zoikorum.shared import validation as text_rules
from zoikorum.shared.events import record_audit

ANY = "*"
DEFAULT_NOTICE = "New engagements are not available for this combination of countries, profession and currency."


class MarketPayload(BaseModel):
    buyerCountry: str = ANY
    professionalCountry: str = ANY
    profession: str = Field(default=ANY, min_length=1, max_length=100)  # taxonomy category
    currency: str = ANY
    buyerType: Literal["*", "INDIVIDUAL", "BUSINESS", "ENTERPRISE"] = ANY
    workCountry: str = ANY  # where the work is done
    operatingEntity: str = Field(default=ANY, max_length=200)
    paymentPartner: Literal["*", "stripe", "fake"] = ANY
    open: bool
    authority: str = Field(min_length=5, max_length=500)  # the legal decision this rests on
    reviewOn: date | None = None
    notice: str | None = Field(default=None, max_length=500)  # approved wording shown to people when it is closed

    @field_validator("buyerCountry", "professionalCountry", "currency", "workCountry")
    @classmethod
    def known_code(cls, value: str, info) -> str:
        value = value.strip().upper()
        return value if value == ANY else text_rules.iso_codes([value], "currency" if info.field_name == "currency" else "country")[0]

    @field_validator("operatingEntity")
    @classmethod
    def known_entity(cls, value: str) -> str:
        if value not in (ANY, get_settings().operating_entity):  # a misspelt name would make a rule that never applies
            raise ValueError(f"the operating entity is {get_settings().operating_entity}")
        return value

    @property
    def key(self) -> tuple[str, ...]:
        return (self.buyerCountry, self.professionalCountry, self.profession, self.currency, self.buyerType, self.workCountry,
                self.operatingEntity, self.paymentPartner)


COLUMNS = (MarketRule.buyer_country, MarketRule.professional_country, MarketRule.profession, MarketRule.currency, MarketRule.buyer_type,
           MarketRule.work_country, MarketRule.operating_entity, MarketRule.payment_partner)


def describe(buyer: str, professional: str, profession: str, currency: str, buyer_type: str, work: str, entity: str, partner: str) -> str:
    def name(value: str, any_: str) -> str:
        return any_ if value == ANY else value
    extra = "".join(f", {label} {value}" for label, value in (
        ("buyer type", buyer_type.lower()), ("work done in", work), ("operated by", entity), ("paid through", partner)) if value != ANY)
    return (f"buyers in {name(buyer, 'any country')}, professionals in {name(professional, 'any country')}, "
            f"{name(profession, 'any profession')}, {name(currency, 'any currency')}{extra}")


def _out(r: MarketRule) -> dict:
    return {"id": r.id, "buyerCountry": r.buyer_country, "professionalCountry": r.professional_country, "profession": r.profession,
            "currency": r.currency, "buyerType": r.buyer_type, "workCountry": r.work_country, "operatingEntity": r.operating_entity,
            "paymentPartner": r.payment_partner, "open": r.open, "authority": r.authority, "reviewOn": r.review_on, "notice": r.notice,
            "changedBy": r.changed_by, "changedAt": r.updated_at,
            "reviewDue": r.review_on is not None and r.review_on < clock.now().date()}


async def list_rules(session: AsyncSession) -> dict:
    rows = (await session.scalars(select(MarketRule).order_by(MarketRule.open, MarketRule.updated_at.desc()))).all()
    s = get_settings()
    return {"permissionRequired": s.markets_require_permission, "operatingEntity": s.operating_entity, "paymentPartner": s.payment_provider, "items": [_out(r) for r in rows]}


async def apply_rule(session: AsyncSession, p: MarketPayload, changed_by: uuid.UUID, approved_by: uuid.UUID) -> dict:
    r = await session.scalar(select(MarketRule).where(*(c == v for c, v in zip(COLUMNS, p.key, strict=True))).with_for_update())
    before = _out(r) if r else None
    if r is None:
        r = MarketRule(id=uuid.uuid4(), **{c.key: v for c, v in zip(COLUMNS, p.key, strict=True)})
        session.add(r)
    r.open, r.authority, r.review_on, r.notice = p.open, p.authority.strip(), p.reviewOn, (p.notice or "").strip() or None
    r.changed_by = changed_by
    await session.flush()
    record_audit(session, "admin.market." + ("opened" if p.open else "closed"), object_type="MarketRule", object_id=r.id,
                 details={**p.model_dump(mode="json"), "approvedBy": str(approved_by),
                          "before": {"open": before["open"], "authority": before["authority"]} if before else None})
    return {"id": str(r.id), "open": r.open}


async def closed_notice(session: AsyncSession, buyer_country: str | None, professional_country: str | None, profession: str | None,
                        currency: str | None, buyer_type: str | None = None,
                        work_countries: tuple[str | None, ...] = (None,)) -> tuple[str, str | None] | None:
    """(what to tell people, id of the rule) when new engagements for this combination may not go ahead, otherwise None."""
    s = get_settings()
    known = (buyer_country, professional_country, profession, currency, buyer_type, None, s.operating_entity, s.payment_provider)
    rows = (await session.scalars(select(MarketRule).where(
        *(c.in_((ANY, v or "")) for c, v in zip(COLUMNS, known, strict=True) if c is not MarketRule.work_country),
        MarketRule.work_country.in_((ANY, *(w for w in work_countries if w)))))).all()
    closed = next((r for r in rows if not r.open), None)
    if closed:
        return closed.notice or DEFAULT_NOTICE, str(closed.id)
    today = clock.now().date()
    current = {r.work_country for r in rows if r.review_on is None or r.review_on >= today}
    if s.markets_require_permission and ANY not in current and not all(w in current for w in work_countries):
        return DEFAULT_NOTICE, None
    return None
