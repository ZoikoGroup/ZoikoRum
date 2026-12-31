"""A voluntary refund and a chargeback on the same payment (Closure addendum R4 and its numerical test): together they never
return more than the buyer paid. What the card issuer took cannot be refused, so the refund is what waits for a person."""

from __future__ import annotations

import uuid

import pytest

from test_dispute import staff
from zoikorum.domains.payments import service
from zoikorum.domains.payments.models import PaymentIntent, Refund

PAID = 100_000  # $1,000.00


async def _payment(sf, *, chargeback: int = 0, refunds: tuple[tuple[int, str], ...] = ()) -> PaymentIntent:
    async with sf() as s, s.begin():
        pi = PaymentIntent(funding_id=uuid.uuid4(), escrow_account_id=uuid.uuid4(), contract_id=uuid.uuid4(), organization_id=uuid.uuid4(),
                           amount_minor=PAID, currency="USD", status="CHARGED_BACK" if chargeback else "CAPTURED", provider="fake",
                           provider_ref=f"ch_{uuid.uuid4().hex[:8]}", chargeback_minor=chargeback or None)
        s.add(pi)
        await s.flush()
        for amount, status in refunds:
            s.add(Refund(escrow_refund_id=uuid.uuid4(), payment_intent_id=pi.id, organization_id=pi.organization_id,
                         contract_id=pi.contract_id, amount_minor=amount, currency="USD", status=status))
    return pi


async def _refund(sf, pi: PaymentIntent, amount: int) -> Refund:
    refund_id = uuid.uuid4()
    async with sf() as s, s.begin():
        await service.on_refunded(s, {"refundId": str(refund_id), "fundingIds": [str(pi.funding_id)], "contractId": str(pi.contract_id),
                                      "organizationId": str(pi.organization_id), "amountMinor": amount, "currency": "USD"})
    async with sf() as s:
        return await s.scalar(service.select(Refund).where(Refund.escrow_refund_id == refund_id))


@pytest.mark.parametrize("amount,status", [(30_000, "SETTLED"), (30_001, "FAILED")])
async def test_300_refunded_and_400_charged_back_leave_at_most_300(client, sf, amount, status):
    pi = await _payment(sf, chargeback=40_000, refunds=((30_000, "SETTLED"),))
    r = await _refund(sf, pi, amount)
    assert r.status == status
    assert (r.failure_message is None) if status == "SETTLED" else r.failure_message.startswith("Not sent:")


async def test_a_refund_on_its_way_counts_and_a_failed_one_does_not(client, sf):
    pi = await _payment(sf, refunds=((60_000, "INITIATED"), (90_000, "FAILED")))
    assert (await _refund(sf, pi, 40_001)).status == "FAILED"
    assert (await _refund(sf, pi, 40_000)).status == "SETTLED"


async def test_a_failed_refund_is_not_retried_once_the_card_issuer_returned_the_money(client, make_user, sf):
    pi = await _payment(sf, chargeback=PAID, refunds=((PAID, "FAILED"),))
    async with sf() as s, s.begin():
        assert await service.retry_failed_refunds(s) == 0
    ops = await staff(make_user, "fin", "FINANCIAL_OPS")
    (item,) = (await client.get("/v1/payments/ops/worklist", headers=ops.h)).json()["items"]
    work = (await client.post(f"/v1/payments/ops/REFUND/{item['id']}/retry", headers=ops.h)).json()
    assert work["open"] == 1 and work["items"][0]["problem"].startswith("Not sent:")  # a person closes it with what happened
    async with sf() as s:
        assert await s.scalar(service.select(Refund.status).where(Refund.payment_intent_id == pi.id)) == "FAILED"
