"""Bank payout messages that arrive late or out of order (Closure addendum R4): each one counts only for the attempt it
is about, and a payout the bank returned never turns into a paid one."""

from __future__ import annotations

import uuid

import pytest

from test_production_adapters import stripe_settings
from zoikorum.domains.payments import webhooks
from zoikorum.domains.payments.models import Payout, PayoutAccount
from zoikorum.domains.payments.stripe_provider import StripeProvider


async def _payout(sf, **state) -> uuid.UUID:
    pro = uuid.uuid4()
    async with sf() as s, s.begin():
        s.add(PayoutAccount(professional_id=pro, created_by=pro, holder_name="Ravi", country="GB", currency="GBP", last4="4321",
                            provider="stripe", provider_account_ref="acct_1", status="ACTIVE"))
        p = Payout(release_id=uuid.uuid4(), professional_id=pro, contract_id=uuid.uuid4(), gross_minor=1000, fee_minor=100,
                   amount_minor=900, currency="GBP", transfer_ref="tr_1", **state)
        s.add(p)
        await s.flush()
        return p.id


async def _message(sf, payout_id, kind: str, ref: str, attempt: int | None) -> tuple[str, Payout]:
    """What Stripe sends for one bank payout, applied the way the webhook does."""
    async with sf() as s, s.begin():
        p = await s.get(Payout, payout_id)
        metadata = {"payoutReference": str(p.release_id)} | ({"payoutAttempt": str(attempt)} if attempt else {})
        event = StripeProvider(stripe_settings()).normalize_event({"id": f"evt_{uuid.uuid4().hex}", "type": kind, "account": "acct_1",
            "data": {"object": {"id": ref, "failure_message": "Account closed", "metadata": metadata}}})
        outcome = await webhooks._apply(s, event["type"], event["data"])
        await s.flush()
        return outcome, p


@pytest.mark.parametrize("attempt", [1, None])  # None: payouts sent before the attempt number was recorded
@pytest.mark.parametrize("status", ["INITIATED", "SETTLED"])
async def test_a_late_failure_of_an_earlier_attempt_leaves_the_newer_one_alone(client, sf, status, attempt):
    pid = await _payout(sf, status=status, provider_ref="po_2", provider_attempt=2)
    outcome, p = await _message(sf, pid, "payout.failed", "po_1", attempt)
    assert (p.status, p.provider_ref, p.provider_attempt) == (status, "po_2", 2), outcome
    outcome, p = await _message(sf, pid, "payout.paid", "po_2", 2)  # its own message still counts
    assert p.status == "SETTLED", outcome


async def test_paid_arriving_after_failed_for_the_same_attempt_does_not_undo_the_failure(client, sf):
    pid = await _payout(sf, status="INITIATED", provider_ref="po_1", provider_attempt=1)
    assert (await _message(sf, pid, "payout.failed", "po_1", 1))[1].status == "FAILED"
    outcome, p = await _message(sf, pid, "payout.paid", "po_1", 1)
    assert p.status == "FAILED" and p.settled_at is None, outcome


@pytest.mark.parametrize("before", [
    {"status": "INITIATED", "provider_ref": "tr_1", "provider_attempt": 0},  # first bank payout sent, its reference not saved
    {"status": "FAILED", "provider_ref": "po_1", "provider_attempt": 1}])  # same for a retry after a failure
async def test_an_attempt_whose_reference_was_lost_is_recovered_from_its_message(client, sf, before):
    pid = await _payout(sf, **before)
    n = before["provider_attempt"] + 1
    outcome, p = await _message(sf, pid, "payout.paid", f"po_{n}", n)
    assert (p.status, p.provider_ref, p.provider_attempt) == ("SETTLED", f"po_{n}", n), outcome
