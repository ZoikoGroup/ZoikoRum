"""Closure addendum R5/T6: Legal closes a market while a milestone is active. New activity is refused, also when an offline
client sends it again later; funded work, payment, disputes and records go on."""

from __future__ import annotations

from datetime import timedelta

import pytest
from sqlalchemy import text

from approvalhelp import approve, approved
from filehelp import upload
from test_contract import C, signed_contract
from test_dispute import D, dispute_body
from test_escrow import E as ESC, escrow_of
from test_proposal import R, request_body
from zoikorum.shared import clock

M = "/v1/admin/markets"
RULE = {"open": False, "authority": "Legal memo 14"}
NOTICE = "We cannot offer new engagements between these countries at the moment."


async def legal(make_user, name):
    u = await make_user(name, platform_roles=("LEGAL",))
    await u.step_up()
    return u


def rule(**over) -> dict:
    return {"open": False, "authority": "Legal memo 12, 29 December 2026", "notice": NOTICE, "reason": "Permission withdrawn by counsel", **over}


async def change(client, asker, checker, **over):
    await asker.step_up()
    return await approved(client, await client.put(M, headers=asker.h, json=rule(**over)), checker)


async def test_closing_a_market_stops_new_activity_but_not_funded_work(client, make_user, drain, sf):
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    m1, m2 = c["milestones"]
    esc = await escrow_of(client, buyer, c)
    pay = {"paymentMethodToken": "tok_visa"}
    first = buyer.idem()
    r = await client.post(f"{ESC}/{esc['id']}/fund", headers=first, json={"milestoneIds": [m1["id"]], **pay})
    assert r.status_code == 200, r.text
    await drain()
    lena, lou = await legal(make_user, "lena"), await legal(make_user, "lou")
    country = pro["country"]
    await change(client, lena, lou, professionalCountry=country)

    # New activity is refused with Legal's wording; an offline client sending the same request again gets the same answer.
    queued = buyer.idem()
    for _ in range(2):
        r = await client.post(f"{ESC}/{esc['id']}/fund", headers=queued, json={"milestoneIds": [m2["id"]], **pay})
        assert r.status_code == 403 and r.json()["code"] == "POLICY_BLOCKED_MARKET" and NOTICE in r.json()["detail"], r.text
    # The funding that succeeded before is only answered again, never repeated.
    again = await client.post(f"{ESC}/{esc['id']}/fund", headers=first, json={"milestoneIds": [m1["id"]], **pay})
    assert again.status_code == 200
    async with sf() as s:
        assert await s.scalar(text("SELECT count(*) FROM escrow.fundings")) == 1
    r = await client.post(R, headers=buyer.idem(), json=request_body({"id": c["organizationId"]}, pro))
    assert r.status_code == 403 and r.json()["code"] == "POLICY_BLOCKED_MARKET", r.text
    r = await client.post(f"{C}/{c['id']}/change-orders", headers=buyer.idem(),
                          json={"type": "EXTEND_TIMELINE", "delta": {"endDate": "2030-01-31"}, "impact": "Additional time for review"})
    assert r.status_code == 200, r.text
    await pro_user.step_up()
    r = await client.post(f"/v1/change-orders/{r.json()['changeOrders'][0]['id']}/approve", headers=pro_user.idem())
    assert r.status_code == 403 and r.json()["code"] == "POLICY_BLOCKED_MARKET", r.text

    # The terms stay readable and unchanged; the funded milestone is delivered, accepted and paid.
    now = (await client.get(f"{C}/{c['id']}", headers=pro_user.h)).json()
    assert now["termsHash"] == c["termsHash"] and now["terms"] == c["terms"]
    r = await client.post(f"/v1/milestones/{m1['id']}/submit", headers=pro_user.h, json={"note": "v1", "files": [upload("v1.pdf", b"v1")]})
    assert r.status_code == 200, r.text
    r = await client.post(f"/v1/milestones/{m1['id']}/accept", headers=buyer.idem())
    assert r.status_code == 200, r.text
    await drain()
    async with sf() as s:
        assert await s.scalar(text("SELECT state FROM escrow.allocations WHERE milestone_id = :m"), {"m": m1["id"]}) == "RELEASED"

    # Opening it again lets the same engagement continue.
    await change(client, lena, lou, professionalCountry=country, open=True)
    r = await client.post(f"{ESC}/{esc['id']}/fund", headers=buyer.idem(), json={"milestoneIds": [m2["id"]], **pay})
    assert r.status_code == 200, r.text


async def test_a_dispute_can_still_be_opened_in_a_closed_market(client, make_user, drain):
    from test_dispute import funded_contract
    pro_user, pro, buyer, c = await funded_contract(client, make_user, drain)
    await change(client, await legal(make_user, "lena"), await legal(make_user, "lou"))  # everywhere
    r = await client.post(D, headers=buyer.idem(), json=dispute_body(c))
    assert r.status_code in (200, 201), r.text


async def test_a_change_needs_legal_authority_and_a_second_person(client, make_user):
    lena, lou = await legal(make_user, "lena"), await legal(make_user, "lou")
    fin = await make_user("fin", platform_roles=("FINANCIAL_OPS",))
    await fin.step_up()
    assert (await client.put(M, headers=fin.h, json=rule())).status_code == 403
    for bad in ({"authority": ""}, {"buyerCountry": "ZZ"}, {"currency": "ABC"}):
        assert (await client.put(M, headers=lena.h, json=rule(**bad))).status_code == 422, bad
    r = await client.put(M, headers=lena.h, json=rule(buyerCountry="us", currency="usd"))
    assert r.status_code == 202 and r.json()["kind"] == "MARKET_CHANGE", r.text
    assert (await client.get(M, headers=lena.h)).json()["items"] == []  # not yet
    own = await client.post(f"/v1/admin/approval-requests/{r.json()['id']}/decision", headers=lena.h, json={"approve": True})
    assert own.status_code == 403 and own.json()["code"] == "FOUR_EYES"
    assert (await approve(client, lou, r.json()))["status"] == "APPLIED"
    [item] = (await client.get(M, headers=fin.h)).json()["items"]
    assert (item["buyerCountry"], item["professionalCountry"], item["currency"], item["open"]) == ("US", "*", "USD", False)
    assert item["authority"] == rule()["authority"]


@pytest.mark.parametrize(("review_in", "allowed"), [(None, False), (30, True), (-1, False)])
async def test_when_permission_is_required_only_reviewed_markets_are_open(sf, make_user, monkeypatch, review_in, allowed):
    from zoikorum.config import get_settings
    from zoikorum.domains.admin import markets

    monkeypatch.setattr(get_settings(), "markets_require_permission", True)
    who = await make_user("lena")
    async with sf() as s, s.begin():
        if review_in is not None:
            p = markets.MarketPayload(buyerCountry="US", open=True, authority="Legal memo 12",
                                      reviewOn=clock.now().date() + timedelta(days=review_in))
            await markets.apply_rule(s, p, who.id, who.id)
        assert (await markets.closed_notice(s, "US", "GB", "tax", "USD") is None) is allowed
        # A closed rule wins over a more specific open one.
        await markets.apply_rule(s, markets.MarketPayload(currency="USD", open=False, authority="Legal memo 13"), who.id, who.id)
        assert await markets.closed_notice(s, "US", "GB", "tax", "USD") is not None


@pytest.mark.parametrize(("where", "facts", "stopped"), [
    ({"buyerType": "INDIVIDUAL"}, {"buyer_type": "INDIVIDUAL"}, True),
    ({"buyerType": "INDIVIDUAL"}, {"buyer_type": "BUSINESS"}, False),
    ({"buyerType": "INDIVIDUAL"}, {}, False),
    ({"workCountry": "DE"}, {"work_countries": ("DE",)}, True),
    ({"workCountry": "DE"}, {"work_countries": ("GB", "DE")}, True),  # hybrid: one closed place is enough
    ({"workCountry": "DE"}, {"work_countries": ("GB",)}, False),
    ({"operatingEntity": "Zoiko Tech Inc."}, {}, True),
    ({"paymentPartner": "fake"}, {}, True),
    ({"paymentPartner": "stripe"}, {}, False),
])
async def test_a_rule_can_name_buyer_type_place_of_work_company_and_payment_partner(sf, make_user, where, facts, stopped):
    from zoikorum.domains.admin import markets

    who = await make_user("lena")
    async with sf() as s, s.begin():
        await markets.apply_rule(s, markets.MarketPayload(**where, **RULE), who.id, who.id)
        assert (await markets.closed_notice(s, "US", "GB", "tax", "USD", **facts) is not None) is stopped


async def test_when_permission_is_required_every_place_of_work_needs_it(sf, make_user, monkeypatch):
    from zoikorum.config import get_settings
    from zoikorum.domains.admin import markets

    monkeypatch.setattr(get_settings(), "markets_require_permission", True)
    who = await make_user("lena")

    async def stopped(*places):
        return await markets.closed_notice(s, "US", "GB", "tax", "USD", "BUSINESS", places) is not None

    async with sf() as s, s.begin():
        await markets.apply_rule(s, markets.MarketPayload(workCountry="GB", open=True, authority="Legal memo 15"), who.id, who.id)
        assert not await stopped("GB") and await stopped("GB", "US") and await stopped("US") and await stopped(None)
        await markets.apply_rule(s, markets.MarketPayload(workCountry="US", open=True, authority="Legal memo 15"), who.id, who.id)
        assert not await stopped("GB", "US")


async def test_on_site_work_is_checked_where_it_is_done(client, make_user, drain):
    pro_user, pro, buyer, c = await signed_contract(client, make_user, drain)
    await change(client, await legal(make_user, "lena"), await legal(make_user, "lou"), workCountry="DE")
    org = {"id": c["organizationId"]}

    async def send(**over):
        return await client.post(R, headers=buyer.idem(), json=request_body(org, pro, **over))

    r = await send(deliveryMode="ONSITE", location="Berlin", workCountry="de")
    assert r.status_code == 403 and r.json()["code"] == "POLICY_BLOCKED_MARKET" and NOTICE in r.json()["detail"], r.text
    assert (await send(deliveryMode="ONSITE", location="Atlantis", workCountry="ZZ")).status_code == 422
    r = await send(deliveryMode="ONSITE", location="Paris", workCountry="FR")
    assert r.status_code in (200, 201) and r.json()[0]["workCountry"] == "FR", r.text


async def test_only_the_real_operating_company_can_be_named(client, make_user):
    lena = await legal(make_user, "lena")
    for bad in ({"operatingEntity": "Zoiko Tehc"}, {"paymentPartner": "paypal"}, {"buyerType": "PERSON"}, {"workCountry": "ZZ"}):
        assert (await client.put(M, headers=lena.h, json=rule(**bad))).status_code == 422, bad
    seen = (await client.get(M, headers=lena.h)).json()
    assert (seen["operatingEntity"], seen["paymentPartner"]) == ("Zoiko Tech Inc.", "fake")
