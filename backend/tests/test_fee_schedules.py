"""Closure addendum R3 / T4: one published fee, charged once, to the side the schedule names. A buyer-paid fee is charged on top
and the professional gets the full price; it goes back with refunded work; a later schedule never reprices agreed work."""

from __future__ import annotations

from datetime import timedelta

import pytest
from sqlalchemy import text

from approvalhelp import A, approved
from test_contract import C, signed_contract
from test_dispute import D, dispute_body
from test_escrow import E as ESC, balanced, escrow_of
from test_payments_ops import charge_ref, post_event
from test_proposal import P, R, buyer_org, proposal_body, request_body, tier_b
from zoikorum.config import get_settings
from zoikorum.domains.escrow.fees import fee_on
from zoikorum.shared import clock

F = "/v1/admin/fee-schedules"
PAY = {"paymentMethodToken": "tok_visa"}


async def finance(make_user):
    users = [await make_user(n, platform_roles=("FINANCIAL_OPS",)) for n in ("fay", "fin")]
    for u in users:
        await u.step_up()
    return users


async def publish(client, asker, checker, **over):
    await asker.step_up()
    body = {"payer": "BUYER", "rateBps": 500, "authority": "Finance decision FD-7, signed 29 December 2026",
            "reason": "New price list from Finance", **over}
    return await approved(client, await client.post(F, headers=asker.h, json=body), checker)


async def sent_proposal(client, make_user, drain, **over):
    pro_user, pro = await tier_b(client, make_user, drain, "ann")
    buyer, org = await buyer_org(client, make_user, drain)
    req = (await client.post(R, headers=buyer.idem(), json=request_body(org, pro))).json()[0]
    p = (await client.post(f"{R}/{req['id']}/proposals", headers=pro_user.h, json=proposal_body(**over))).json()
    return pro_user, buyer, p, await client.post(f"{P}/{p['id']}/submit", headers=pro_user.idem())


async def fund(client, buyer, esc, drain, *milestones):
    r = await client.post(f"{ESC}/{esc['id']}/fund", headers=buyer.idem(), json={"milestoneIds": [m["id"] for m in milestones], **PAY})
    assert r.status_code == 200, r.text
    await drain()


async def deliver(client, pro_user, buyer, m, drain):
    assert (await client.post(f"/v1/milestones/{m['id']}/submit", headers=pro_user.h, json={"note": "done"})).status_code == 200
    r = await client.post(f"/v1/milestones/{m['id']}/accept", headers=buyer.idem())
    assert r.status_code == 200, r.text
    await drain()


async def ledger(sf) -> dict[str, int]:
    """Credits minus debits per ledger account."""
    async with sf() as s:
        return {a: int(v) for a, v in (await s.execute(text(
            "SELECT ledger_account, sum(credit_minor - debit_minor) FROM escrow.ledger_entries GROUP BY 1"))).all() if v}


async def money_agrees(client, sf, ops, esc):
    """Every group balances, the snapshot matches the account and the provider's records match the ledger."""
    await balanced(sf)
    await ops.step_up()
    snap = await client.post(f"/v1/admin/escrow/{esc['id']}/ledger-snapshot", headers=ops.h)
    assert snap.status_code in (200, 201) and snap.json()["status"] == "OK", snap.text
    r = await client.post("/v1/payments/reconciliations", headers=ops.h, json={"day": clock.now().date().isoformat()})
    assert r.json()["status"] == "MATCHED", r.json()


async def agreement(client, who, c) -> str:
    return (await client.get(f"{C}/{c['id']}/document", headers=who.h)).text


def minor(x) -> int:
    return x["amountMinor"]


async def test_the_buyer_pays_five_percent_on_top_and_the_professional_gets_the_full_price(client, make_user, drain, sf):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin)
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    m1, m2 = c["milestones"]
    assert c["terms"]["fee"]["payer"] == "BUYER" and c["terms"]["fee"]["rateBps"] == 500 and c["terms"]["fee"]["version"] == 1
    assert "the buyer pays Zoikorum 5% (fee schedule version 1) on top" in await agreement(client, buyer, c)
    esc = await escrow_of(client, buyer, c)
    assert esc["feePayer"] == "BUYER" and minor(esc["allocations"][0]["buyerFee"]) == 50_000
    await fund(client, buyer, esc, drain, m1)
    charge = (await client.get("/v1/payments/charges", headers=buyer.h, params={"organizationId": c["organizationId"]})).json()["items"][0]
    assert minor(charge["amount"]) == 1_050_000  # 10,000 of work + 500
    # One reference follows the fee from the quote to the payment, the invoice and the payout.
    ref = f"ZK-FEE-{c['terms']['fee']['quoteId'][:8].upper()}"
    assert charge["feeReference"] == ref
    esc = await escrow_of(client, buyer, c)
    assert minor(esc["held"]) == 1_000_000 and minor(esc["fees"]) == 0  # the fee is not earned before the work is accepted
    assert (await ledger(sf))["BUYER_FEE_HELD"] == 50_000

    await deliver(client, pro_user, buyer, m1, drain)
    esc = await escrow_of(client, buyer, c)
    assert minor(esc["released"]) == 1_000_000 and minor(esc["fees"]) == 50_000
    assert await ledger(sf) == {"BUYER_CLEARING": -1_050_000, "PRO_PAYABLE": 1_000_000, "PLATFORM_REVENUE": 50_000}
    (inv,) = (await client.get("/v1/payments/invoices", headers=buyer.h, params={"organizationId": c["organizationId"]})).json()["items"]
    assert minor(inv["total"]) == 1_050_000 and [x["amountMinor"] for x in inv["lines"]] == [1_000_000, 50_000]
    assert inv["feeReference"] == ref
    (pay,) = (await client.get("/v1/payments/earnings/me", headers=pro_user.h)).json()["payouts"]
    assert (minor(pay["gross"]), minor(pay["fee"]), minor(pay["net"])) == (1_000_000, 0, 1_000_000)
    st = (await client.get(f"/v1/payments/payouts/{pay['id']}", headers=pro_user.h)).json()
    assert st["feePayer"] == "BUYER" and minor(st["fee"]) == 0 and st["feeReference"] == ref
    assert (await client.get(f"/v1/payments/payouts/{pay['id']}/pdf", headers=pro_user.h)).content[:4] == b"%PDF"
    for path, who in ((f"{ESC}/releases/{esc['allocations'][0]['releaseId']}/receipt", buyer), (f"/v1/payments/invoices/{inv['id']}/pdf", buyer)):
        assert (await client.get(path, headers=who.h)).content[:4] == b"%PDF", path
    await money_agrees(client, sf, fin, esc)

    # The database itself refuses a second fee on the same release.
    with pytest.raises(Exception, match="fee_charged_once"):
        async with sf() as s, s.begin():
            await s.execute(text("UPDATE escrow.releases SET fee_minor = 100000, net_minor = gross_minor - 100000"))


@pytest.mark.parametrize("amount,ccy,bps,fee", [(100_000, "USD", 500, 5_000), (100_000, "USD", 300, 3_000), (1_470_000, "GBP", 1000, 147_000),
                                                (10_000, "JPY", 500, 500), (1_010, "JPY", 500, 51), (0, "USD", 500, 0)])
def test_the_fee_is_rounded_half_up_in_the_smallest_unit(amount, ccy, bps, fee):
    assert fee_on(amount, ccy, bps) == fee


async def test_a_later_schedule_changes_new_proposals_only(client, make_user, drain, sf):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin)
    pro_user, buyer, p, r = await sent_proposal(client, make_user, drain)
    q = r.json()["feeQuote"]
    assert (q["version"], q["payer"], minor(q["fee"]), minor(q["buyerTotal"]), minor(q["professionalNet"])) == (1, "BUYER", 75_000, 1_575_000, 1_500_000)
    assert q["reference"].startswith("ZK-FEE-")

    await publish(client, fay, fin, payer="PROFESSIONAL", rateBps=300)
    accepted = (await client.post(f"{P}/{p['id']}/accept", headers=buyer.idem())).json()
    assert accepted["feeQuote"] == q
    await drain()
    c = (await client.get(C, headers=buyer.h)).json()["items"][0]
    c = (await client.get(f"{C}/{c['id']}", headers=buyer.h)).json()
    assert c["terms"]["fee"]["version"] == 1 and c["terms"]["fee"]["rateBps"] == 500
    for u in (buyer, pro_user):
        await u.step_up()
        assert (await client.post(f"{C}/{c['id']}/sign", headers=u.idem(), json={"termsHash": c["termsHash"]})).status_code == 200
    await drain()
    esc = await escrow_of(client, buyer, c)
    assert esc["feePayer"] == "BUYER" and esc["feeBps"] == 500
    listed = (await client.get(F, headers=fin.h)).json()
    assert listed["currentVersion"] == 2 and [s["version"] for s in listed["items"]] == [2, 1]


async def test_a_professional_paid_schedule_takes_the_fee_from_the_release_only(client, make_user, drain, sf):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin, payer="PROFESSIONAL", rateBps=300)
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    assert "keeps 3% (fee schedule version 1) of each amount released" in await agreement(client, buyer, c)
    esc = await escrow_of(client, buyer, c)
    await fund(client, buyer, esc, drain, c["milestones"][0])
    await deliver(client, pro_user, buyer, c["milestones"][0], drain)
    assert await ledger(sf) == {"BUYER_CLEARING": -1_000_000, "PRO_PAYABLE": 970_000, "PLATFORM_REVENUE": 30_000}
    await money_agrees(client, sf, fin, esc)


async def test_a_split_dispute_returns_the_fee_on_the_refunded_part(client, make_user, drain, sf):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin)
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    m1 = c["milestones"][0]
    esc = await escrow_of(client, buyer, c)
    await fund(client, buyer, esc, drain, m1)
    d = (await client.post(D, headers=buyer.idem(), json=dispute_body(c))).json()
    await drain()
    for u in (pro_user, buyer):
        await client.post(f"{D}/{d['id']}/evidence/complete", headers=u.h)
    d = (await client.post(f"{D}/{d['id']}/resolution-proposals", headers=buyer.h, json={
        "outcome": "PARTIAL_REFUND", "allocations": [{"milestoneId": m1["id"], "releaseMinor": 600_000, "refundMinor": 400_000}]})).json()
    r = await client.post(f"/v1/resolution-proposals/{d['proposals'][0]['id']}/accept", headers=pro_user.idem())
    assert r.status_code == 200, r.text
    await drain()
    # 6,000 released with a fee of 300; 4,000 refunded with its fee of 200.
    assert await ledger(sf) == {"BUYER_CLEARING": -1_050_000, "PRO_PAYABLE": 600_000, "PLATFORM_REVENUE": 30_000, "BUYER_REFUND_PAYABLE": 420_000}
    refunds = (await client.get("/v1/payments/refunds", headers=buyer.h, params={"organizationId": c["organizationId"]})).json()["items"]
    assert [(minor(x["amount"]), x["status"]) for x in refunds] == [(420_000, "SETTLED")]
    await money_agrees(client, sf, fin, esc)


async def test_ending_the_engagement_returns_the_work_and_the_whole_fee(client, make_user, drain, sf):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin)
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    esc = await escrow_of(client, buyer, c)
    await fund(client, buyer, esc, drain, *c["milestones"])
    d = (await client.post(D, headers=buyer.idem(), json=dispute_body(c, outcome="TERMINATION"))).json()
    await drain()
    for u in (pro_user, buyer):
        await client.post(f"{D}/{d['id']}/evidence/complete", headers=u.h)
    d = (await client.post(f"{D}/{d['id']}/resolution-proposals", headers=buyer.h, json={"outcome": "TERMINATION"})).json()
    await client.post(f"/v1/resolution-proposals/{d['proposals'][0]['id']}/accept", headers=pro_user.idem())
    await drain()
    assert await ledger(sf) == {"BUYER_CLEARING": -1_575_000, "BUYER_REFUND_PAYABLE": 1_575_000}
    assert minor((await escrow_of(client, buyer, c))["fees"]) == 0
    await money_agrees(client, sf, fin, esc)


@pytest.mark.parametrize("taken,back", [(1_050_000, 0), (400_000, 650_000), (1_020_000, 30_000)])
async def test_a_chargeback_on_held_money_leaves_no_fee_behind(client, make_user, drain, sf, taken, back):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin)
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    esc = await escrow_of(client, buyer, c)
    await fund(client, buyer, esc, drain, c["milestones"][0])
    await post_event(client, {"id": "evt_fee_cb", "type": "charge.dispute.created",
                              "data": {"ref": await charge_ref(sf, c["id"]), "amountMinor": taken}})
    await drain()
    want = {"BUYER_CLEARING": -1_050_000, "CHARGEBACK_REVERSAL": taken, "BUYER_REFUND_PAYABLE": back}
    assert await ledger(sf) == {k: v for k, v in want.items() if v}
    await money_agrees(client, sf, fin, esc)
    await fund(client, buyer, esc, drain, c["milestones"][0])  # the milestone can be funded again, with its fee
    assert (await ledger(sf))["BUYER_FEE_HELD"] == 50_000


async def test_a_payment_that_arrives_after_the_funding_was_given_up_goes_back_in_full(client, make_user, drain, sf):
    fay, fin = await finance(make_user)
    await publish(client, fay, fin)
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    esc = await escrow_of(client, buyer, c)
    r = await client.post(f"{ESC}/{esc['id']}/fund", headers=buyer.idem(), json={"milestoneIds": [c["milestones"][0]["id"]], **PAY})
    from zoikorum.domains.escrow import service
    async with sf() as s, s.begin():
        await service.payment_failed(s, {"fundingId": r.json()["fundings"][0]["id"]})
    async with sf() as s, s.begin():
        await service.payment_captured(s, {"fundingId": r.json()["fundings"][0]["id"], "amountMinor": 1_050_000, "currency": "USD"})
    assert await ledger(sf) == {"BUYER_CLEARING": -1_050_000, "BUYER_REFUND_PAYABLE": 1_050_000}


async def test_no_published_fee_blocks_new_proposals_when_one_is_required(client, make_user, drain, monkeypatch):
    fay, fin = await finance(make_user)
    pro_user, buyer, p, r = await sent_proposal(client, make_user, drain)
    assert r.status_code == 200 and r.json()["feeQuote"] is None  # today's rule until Finance publishes one
    monkeypatch.setattr(get_settings(), "fee_schedule_required", True)
    r = await client.post(f"{P}/{p['id']}/accept", headers=buyer.idem())
    assert r.status_code == 409 and r.json()["code"] == "FEE_SCHEDULE_MISSING", r.text
    r = await client.post(f"{P}/{p['id']}/request-revision", headers=buyer.h, json={"changes": [{"field": "price", "requested": "Show the fee"}]})
    assert r.status_code == 200, r.text
    r = await client.post(f"{P}/{p['id']}/submit", headers=pro_user.idem())
    assert r.status_code == 409 and r.json()["code"] == "FEE_SCHEDULE_MISSING", r.text  # no fallback rate
    # A schedule that starts tomorrow is not in force yet.
    await publish(client, fay, fin, effectiveFrom=(clock.now() + timedelta(days=1)).isoformat())
    assert (await client.post(f"{P}/{p['id']}/submit", headers=pro_user.idem())).json()["code"] == "FEE_SCHEDULE_MISSING"
    await publish(client, fay, fin)
    r = await client.post(f"{P}/{p['id']}/submit", headers=pro_user.idem())
    assert r.status_code == 200 and minor(r.json()["feeQuote"]["buyerTotal"]) == 1_575_000, r.text
    assert (await client.post(f"{P}/{p['id']}/accept", headers=buyer.idem())).status_code == 200


async def test_without_a_schedule_nothing_changes(client, make_user, drain, sf):
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    assert "fee" not in c["terms"] and "Platform fee:" not in await agreement(client, buyer, c)
    esc = await escrow_of(client, buyer, c)
    assert esc["feePayer"] == "PROFESSIONAL" and esc["feeBps"] == 1000 and minor(esc["allocations"][0]["buyerFee"]) == 0
    await fund(client, buyer, esc, drain, c["milestones"][0])
    [charge] = (await client.get("/v1/payments/charges", headers=buyer.h, params={"organizationId": c["organizationId"]})).json()["items"]
    assert charge["feeReference"] is None


async def test_publishing_needs_two_people_in_the_right_roles_and_is_final(client, make_user, sf):
    fay, fin = await finance(make_user)
    legal = await make_user("lena", platform_roles=("LEGAL",))
    await legal.step_up()
    body = {"payer": "BUYER", "rateBps": 500, "authority": "Finance decision FD-7", "reason": "New price list from Finance"}
    assert (await client.post(F, headers=legal.h, json=body)).status_code == 403
    assert (await client.post(F, headers=fay.h, json={**body, "rateBps": 3001})).status_code == 422
    req = await client.post(F, headers=fay.h, json=body)
    assert req.status_code == 202 and "5% paid by the buyer" in req.json()["summary"], req.text
    r = await client.post(f"{A}/{req.json()['id']}/decision", headers=fay.h, json={"approve": True})
    assert r.status_code == 403 and r.json()["code"] == "FOUR_EYES"
    assert (await client.get(F, headers=legal.h)).json()["items"] == []
    await approved(client, req, fin)
    (s1,) = (await client.get(F, headers=legal.h)).json()["items"]
    assert s1["requestedBy"] == str(fay.id) and s1["approvedBy"] == str(fin.id)
    with pytest.raises(Exception, match="append-only"):
        async with sf() as s, s.begin():
            await s.execute(text("UPDATE escrow.fee_schedules SET rate_bps = 100"))
