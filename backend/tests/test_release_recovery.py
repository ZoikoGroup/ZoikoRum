"""Closure addendum T5: the answer to a money movement is lost and the retry comes after a restart, days later. Stripe
forgets an Idempotency-Key after 24 hours, so the retry must first ask whether the payment was already made."""

from __future__ import annotations

import uuid
from datetime import timedelta
from urllib.parse import parse_qs

import httpx
import pytest
from sqlalchemy import func, select

from test_production_adapters import stripe_settings
from zoikorum.domains.payments import service, webhooks
from zoikorum.domains.payments.models import Invoice, PaymentIntent, Payout, PayoutAccount, Refund
from zoikorum.domains.payments.stripe_provider import StripeProvider
from zoikorum.shared import clock
from zoikorum.shared.errors import ServiceUnavailable


class Stripe:
    """Keeps what was really paid, and forgets request keys on demand, as Stripe does after a day."""

    def __init__(self):
        self.made: dict[str, list[dict]] = {"transfers": [], "payouts": [], "refunds": []}
        self.keys: dict[str, dict] = {}
        self.lose_answer_to: str | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        kind = request.url.path.removeprefix("/v1/")
        if request.method == "GET":
            if kind.startswith("checkout/sessions/"):
                return httpx.Response(200, json={"payment_intent": "pi_1"})
            q = request.url.params
            rows = [r for r in self.made[kind] if all(r.get(k) == q[k] for k in ("transfer_group", "payment_intent") if k in q)
                    and r["account"] == request.headers.get("Stripe-Account")]
            return httpx.Response(200, json={"data": rows[::-1], "has_more": False})
        key = f"{request.headers.get('Stripe-Account')} {request.headers['Idempotency-Key']}"
        if key not in self.keys:
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            row = {"id": f"{dict(transfers='tr', payouts='po', refunds='re')[kind]}_{len(self.made[kind]) + 1}", "status": "pending", "account": request.headers.get("Stripe-Account"),
                   "amount": int(form["amount"]), "metadata": {k[9:-1]: v for k, v in form.items() if k.startswith("metadata[")}}
            self.keys[key] = row | {k: form[k] for k in ("transfer_group", "payment_intent", "destination") if k in form}
            self.made[kind].append(self.keys[key])
        if self.lose_answer_to == kind:
            self.lose_answer_to = None
            raise httpx.ReadTimeout("no answer", request=request)
        return httpx.Response(200, json=self.keys[key])


@pytest.fixture
def stripe(monkeypatch):
    bank = Stripe()
    provider = StripeProvider(stripe_settings(), transport=httpx.MockTransport(bank))
    for module in (service, webhooks):
        monkeypatch.setattr(module, "get_provider", lambda: provider)
    yield bank
    clock.set_now(None)


async def _in_new_process(sf, work, *args):
    async with sf() as s, s.begin():
        return await work(s, *args)


def _event(kind: str, obj: dict, account: str | None = None) -> dict:
    return StripeProvider(stripe_settings()).normalize_event({"id": f"evt_{uuid.uuid4().hex}", "type": kind, "account": account, "data": {"object": obj}})


async def _apply(sf, event: dict) -> str:
    return await _in_new_process(sf, webhooks._apply, event["type"], event["data"])


async def _payout(sf) -> Payout:
    async with sf() as s:
        return (await s.scalars(select(Payout))).one()


async def test_one_release_is_paid_once_when_answers_are_lost_and_events_repeat_or_contradict(client, sf, stripe):
    pro = uuid.uuid4()
    async with sf() as s, s.begin():
        s.add(PayoutAccount(professional_id=pro, created_by=pro, holder_name="Ravi", country="GB", currency="GBP", last4="4321",
                            provider="stripe", provider_account_ref="acct_1", status="ACTIVE"))
    release = {"releaseId": str(uuid.uuid4()), "currency": "GBP", "grossMinor": 1000, "feeMinor": 100, "netMinor": 900,
               "contractId": str(uuid.uuid4()), "organizationId": str(uuid.uuid4()), "professionalId": str(pro)}

    stripe.lose_answer_to = "transfers"
    with pytest.raises(ServiceUnavailable):  # the unknown result is neither paid nor failed: the release is tried again
        await _in_new_process(sf, service.on_released, release)
    async with sf() as s:
        assert await s.scalar(select(func.count()).select_from(Payout)) == 0
    stripe.keys.clear()  # two days later
    await _in_new_process(sf, service.on_released, release)
    await _in_new_process(sf, service.on_released, release)  # delivered twice
    assert [t["amount"] for t in stripe.made["transfers"]] == [900]

    arrived = _event("transfer.created", stripe.made["transfers"][0])
    stripe.lose_answer_to = "payouts"
    with pytest.raises(ServiceUnavailable):
        await _apply(sf, arrived)
    stripe.keys.clear()
    await _apply(sf, arrived)
    await _apply(sf, arrived)
    assert [p["amount"] for p in stripe.made["payouts"]] == [900]

    sent = stripe.made["payouts"][0]
    assert await _apply(sf, _event("payout.paid", sent, "acct_1")) == "payout settled"
    assert await _apply(sf, _event("payout.paid", sent, "acct_1")) == "payout already settled"
    assert await _apply(sf, _event("payout.failed", sent, "acct_1")) == "payout failed"  # the bank sent it back
    assert await _apply(sf, _event("payout.paid", sent, "acct_1")) == "payout already failed"  # late and contradictory

    # The books agree with the provider: one invoice, one payout, one transfer of the same amount and reference.
    p = await _payout(sf)
    assert (p.amount_minor, p.transfer_ref, p.provider_ref) == (900, stripe.made["transfers"][0]["id"], sent["id"])
    assert stripe.made["transfers"][0]["metadata"]["payoutReference"] == str(p.release_id) == release["releaseId"]
    async with sf() as s:
        assert await s.scalar(select(func.count()).select_from(Invoice)) == 1


async def test_a_new_attempt_after_the_bank_returned_the_money_is_really_sent(client, sf, stripe):
    """The check must not mistake a deliberate second attempt for the first one."""
    provider = service.get_provider()
    first = provider.bank_payout("acct_1", 900, "GBP", idempotency_key="release:1")
    assert provider.bank_payout("acct_1", 900, "GBP", idempotency_key="release:2").provider_ref != first.provider_ref
    assert provider.bank_payout("acct_2", 900, "GBP", idempotency_key="release:1").provider_ref != first.provider_ref
    assert len(stripe.made["payouts"]) == 3


async def _failed_refund(sf) -> None:
    async with sf() as s, s.begin():
        org, contract = uuid.uuid4(), uuid.uuid4()
        pi = PaymentIntent(escrow_account_id=uuid.uuid4(), funding_id=uuid.uuid4(), organization_id=org, contract_id=contract,
                           amount_minor=1000, currency="GBP", status="CAPTURED", provider="stripe", provider_ref="cs_1")
        s.add(pi)
        await s.flush()
        s.add(Refund(escrow_refund_id=uuid.uuid4(), payment_intent_id=pi.id, organization_id=org, contract_id=contract,
                     amount_minor=300, currency="GBP", status="FAILED"))


async def test_a_refund_whose_answer_was_lost_is_not_refunded_again_the_next_day(client, sf, stripe):
    await _failed_refund(sf)
    stripe.lose_answer_to = "refunds"
    assert await _in_new_process(sf, service.retry_failed_refunds) == 0
    clock.advance(timedelta(days=1))
    assert await _in_new_process(sf, service.retry_failed_refunds) == 1
    assert [r["amount"] for r in stripe.made["refunds"]] == [300]


async def test_a_refund_the_card_issuer_failed_is_sent_again(client, sf, stripe):
    await _failed_refund(sf)
    stripe.lose_answer_to = "refunds"
    await _in_new_process(sf, service.retry_failed_refunds)
    stripe.made["refunds"][0]["status"] = "failed"
    clock.advance(timedelta(days=1))
    assert await _in_new_process(sf, service.retry_failed_refunds) == 1
    assert len(stripe.made["refunds"]) == 2
