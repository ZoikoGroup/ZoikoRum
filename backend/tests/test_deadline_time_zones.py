"""Closure addendum T3: a time limit ends at the same moment for both sides, at the end of a calendar day in the time zone
the agreement names, also when the clocks change; the record says which rule and zone were used."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import pytest
from sqlalchemy import text

import test_contract
from filehelp import upload
from test_contract import C, accepted_contract, fund, signed_contract
from test_proposal import buyer_org
from zoikorum.shared import clock, deadlines

NEW_YORK, LONDON, KOLKATA = "America/New_York", "Europe/London", "Asia/Kolkata"


def utc(*parts: int) -> datetime:
    return datetime(*parts, tzinfo=timezone.utc)


def at(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


@pytest.mark.parametrize(("start", "days", "zone", "end"), [
    (utc(2027, 3, 12, 15), 7, NEW_YORK, utc(2027, 3, 20, 3, 59, 59)),   # clocks go forward on 14 March: ends in summer time (UTC-4)
    (utc(2027, 11, 5, 15), 7, NEW_YORK, utc(2027, 11, 13, 4, 59, 59)),  # clocks go back on 7 November: ends in winter time (UTC-5)
    (utc(2027, 3, 26, 12), 7, LONDON, utc(2027, 4, 2, 22, 59, 59)),     # clocks go forward on 28 March
    (utc(2027, 6, 1, 3, 30), 1, NEW_YORK, utc(2027, 6, 2, 3, 59, 59)),  # still 31 May in New York
    (utc(2027, 6, 1, 4, 30), 1, NEW_YORK, utc(2027, 6, 3, 3, 59, 59)),  # already 1 June in New York
    (utc(2027, 6, 1, 20), 1, KOLKATA, utc(2027, 6, 3, 18, 29, 59)),     # already 2 June in India
    (utc(2027, 3, 12, 15), 7, None, utc(2027, 3, 19, 15)),              # no zone: the old rule, 24-hour days
])
def test_a_limit_ends_with_the_last_local_day(start, days, zone, end):
    assert deadlines.days_after(start, days, zone) == end


def test_unknown_zones_are_not_used():
    assert deadlines.known_zone(NEW_YORK) == NEW_YORK
    assert [deadlines.known_zone(x) for x in (None, "", "Mars/Base", "../etc/passwd")] == [None] * 4


@pytest.fixture(autouse=True)
def tokens_follow_the_test_clock(monkeypatch):
    """The JWT library reads the computer's own clock, so it would refuse sign-ins made on the dates used here."""
    from zoikorum.shared import signing_keys

    real = signing_keys.decode

    def decode(token, **kw):
        return real(token, **{**kw, "options": {**kw.get("options", {}), "verify_exp": False, "verify_iat": False, "verify_nbf": False}})
    monkeypatch.setattr(signing_keys, "decode", decode)


@pytest.fixture
def buyer_in(monkeypatch, sf):
    """The buyer's organisation is in this time zone before the proposal is accepted."""
    def use(zone: str | None):
        async def org_with_zone(client, make_user, drain, name="bea"):
            b, org = await buyer_org(client, make_user, drain, name)
            await set_zone(sf, org["id"], zone)
            return b, org
        monkeypatch.setattr(test_contract, "buyer_org", org_with_zone)
    return use


async def set_zone(sf, org_id: str, zone: str | None) -> None:
    async with sf() as s, s.begin():
        await s.execute(text("UPDATE buyer.organizations SET time_zone = :z WHERE id = :o"), {"z": zone, "o": org_id})


async def deadline_records(sf, contract_id: str) -> dict[str, dict]:
    async with sf() as s:
        rows = await s.scalars(text("SELECT envelope->'payload' FROM platform.outbox WHERE aggregate_id = :c "
                                    "AND envelope->'payload'->>'action' = 'contract.deadline.set' ORDER BY seq"), {"c": contract_id})
        return {x["details"]["deadline"]: x["details"] for x in rows}


async def test_both_sides_get_the_same_deadline_across_a_clock_change(client, make_user, drain, sf, buyer_in):
    buyer_in(NEW_YORK)
    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, _, buyer, org, _, c = await accepted_contract(client, make_user, drain)
    assert c["terms"]["timeZone"] == NEW_YORK
    days = 7
    end = deadlines.days_after(utc(2027, 3, 12, 15), days, NEW_YORK)
    seen = [(await client.get(f"{C}/{c['id']}", headers=u.h)).json()["signatureDeadline"] for u in (buyer, pro_user)]
    assert at(seen[0]) == at(seen[1]) == end == utc(2027, 3, 20, 3, 59, 59)
    record = (await deadline_records(sf, c["id"]))["SIGNATURE"]
    assert record["rule"] == "END_OF_LOCAL_DAY" and record["timeZone"] == NEW_YORK and record["days"] == days
    assert record["dueLocal"] == f"2027-03-19 23:59 {NEW_YORK}" and at(record["dueAt"]) == end

    # Moving the organisation later does not move a deadline that was already agreed.
    await set_zone(sf, org["id"], KOLKATA)
    again = (await client.get(f"{C}/{c['id']}", headers=pro_user.h)).json()
    assert again["terms"]["timeZone"] == NEW_YORK and at(again["signatureDeadline"]) == end


@pytest.mark.parametrize("zone", [None, "Mars/Base"])
async def test_without_a_usable_zone_days_stay_24_hours(client, make_user, drain, sf, buyer_in, zone):
    buyer_in(zone)
    clock.set_now(utc(2027, 3, 12, 15))
    *_, c = await accepted_contract(client, make_user, drain)
    assert "timeZone" not in c["terms"]
    assert at(c["signatureDeadline"]) - utc(2027, 3, 12, 15) == timedelta(days=7)
    assert (await deadline_records(sf, c["id"]))["SIGNATURE"]["rule"] == "24_HOUR_DAYS"


async def test_review_and_late_delivery_follow_the_agreed_zone(client, make_user, drain, sf, buyer_in):
    buyer_in(NEW_YORK)
    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, _, buyer, c = await signed_contract(client, make_user, drain)
    m = c["milestones"][0]
    await fund(sf, drain, c, [m["id"]])
    async with sf() as s, s.begin():
        await s.execute(text("UPDATE contract.milestones SET due_date = :d WHERE id = :m"), {"d": date(2027, 3, 12), "m": m["id"]})

    clock.set_now(utc(2027, 3, 13, 3, 30))  # 22:30 on the due date in New York, already the next day in UTC: not late
    await pro_user.refresh()
    await buyer.refresh()
    r = await client.post(f"/v1/milestones/{m['id']}/submit", headers=pro_user.h, json={"note": "v1", "files": [upload("v1.pdf", b"v1")]})
    assert r.status_code == 200, r.text
    review_days = (await deadline_records(sf, c["id"]))["REVIEW"]["days"]
    due = at(r.json()["milestones"][0]["acceptanceDueAt"])
    assert due == deadlines.days_after(utc(2027, 3, 13, 3, 30), review_days, NEW_YORK)
    assert deadlines.local_text(due, NEW_YORK).endswith(f"23:59 {NEW_YORK}")

    r = await client.post(f"/v1/milestones/{m['id']}/accept", headers=buyer.idem())
    assert r.status_code == 200, r.text
    await drain()
    async with sf() as s:
        on_time = await s.scalar(text("SELECT envelope->'payload'->'onTime' FROM platform.outbox WHERE event_type LIKE '%milestone.accepted%'"))
    assert on_time is True


async def test_the_check_period_after_acceptance_ends_when_the_payment_is_released(client, make_user, drain, sf, buyer_in, monkeypatch):
    from zoikorum.config import get_settings
    from zoikorum.domains.escrow import service as escrow_service
    from test_dispute import funded_contract

    monkeypatch.setattr(get_settings(), "dispute_challenge_window_days", 7)
    buyer_in(NEW_YORK)
    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, _, buyer, c = await funded_contract(client, make_user, drain)
    m = c["milestones"][0]
    r = await client.post(f"/v1/milestones/{m['id']}/submit", headers=pro_user.h, json={"note": "v1", "files": [upload("v1.pdf", b"v1")]})
    assert r.status_code == 200, r.text
    r = await client.post(f"/v1/milestones/{m['id']}/accept", headers=buyer.idem())
    assert r.status_code == 200, r.text
    shown = at(r.json()["milestones"][0]["challengeEndsAt"])
    assert shown == utc(2027, 3, 20, 3, 59, 59)
    await drain()

    async def state() -> str:
        async with sf() as s:
            return await s.scalar(text("SELECT state FROM escrow.allocations WHERE milestone_id = :m"), {"m": m["id"]})
    async with sf() as s:
        fire = await s.scalar(text("SELECT fire_at FROM platform.timers WHERE kind = :k AND key = :m"),
                              {"k": escrow_service.TIMER_RELEASE_AFTER_WINDOW, "m": m["id"]})
    assert fire == shown and await state() == "HELD"
    clock.set_now(shown - timedelta(minutes=1))
    await drain()
    assert await state() == "HELD"
    clock.set_now(shown + timedelta(minutes=1))
    await drain()
    assert await state() == "RELEASED"


async def test_a_longer_timeline_keeps_the_agreed_zone(client, make_user, drain, buyer_in):
    buyer_in(NEW_YORK)
    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, _, buyer, c = await signed_contract(client, make_user, drain)
    r = await client.post(f"{C}/{c['id']}/change-orders", headers=buyer.idem(),
                          json={"type": "EXTEND_TIMELINE", "delta": {"endDate": "2027-11-30"}, "impact": "Additional time for review"})
    await pro_user.step_up()
    r = await client.post(f"/v1/change-orders/{r.json()['changeOrders'][0]['id']}/approve", headers=pro_user.idem())
    assert r.status_code == 200, r.text
    assert r.json()["terms"]["endDate"] == "2027-11-30" and r.json()["terms"]["timeZone"] == NEW_YORK


async def test_work_is_not_taken_against_a_scope_that_was_replaced(client, make_user, drain, sf, buyer_in):
    buyer_in(NEW_YORK)
    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, _, buyer, c = await signed_contract(client, make_user, drain)
    m = c["milestones"][0]
    await fund(sf, drain, c, [m["id"]])
    r = await client.post(f"{C}/{c['id']}/change-orders", headers=buyer.idem(), json={"type": "MODIFY_DELIVERABLE", "impact": "New criteria",
                          "delta": {"key": "local", "changes": {"acceptanceCriteria": "Includes a reviewed reconciliation."}}})
    assert r.status_code == 200, r.text
    await pro_user.step_up()
    r = await client.post(f"/v1/change-orders/{r.json()['changeOrders'][0]['id']}/approve", headers=pro_user.idem())
    assert r.status_code == 200 and r.json()["status"] == "PENDING_SIGNATURE", r.text
    assert at(r.json()["signatureDeadline"]) == utc(2027, 3, 20, 3, 59, 59)  # the new signing period follows the same rule
    late = await client.post(f"/v1/milestones/{m['id']}/submit", headers=pro_user.h, json={"note": "old scope", "files": [upload("v1.pdf", b"v1")]})
    assert late.status_code == 409, late.text
    await buyer.step_up()
    old = await client.post(f"{C}/{c['id']}/sign", headers=buyer.idem(), json={"termsHash": c["termsHash"]})
    assert old.status_code == 409, old.text


@pytest.mark.parametrize(("start", "days", "zone", "end"), [
    (utc(2027, 3, 12, 15), 5, NEW_YORK, utc(2027, 3, 20, 3, 59, 59)),   # Friday + 5 working days = Friday, over the clock change
    (utc(2027, 3, 13, 3), 1, NEW_YORK, utc(2027, 3, 16, 3, 59, 59)),    # still Friday in New York: ends Monday
    (utc(2027, 3, 12, 15), 5, None, utc(2027, 3, 19, 15)),
])
def test_working_days_use_the_local_calendar(start, days, zone, end):
    assert deadlines.business_days_after(start, days, zone) == end


async def test_dispute_evidence_ends_at_one_moment_for_both_sides(client, make_user, drain, sf, buyer_in):
    from test_dispute import D, dispute_body, funded_contract

    buyer_in(NEW_YORK)
    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, _, buyer, c = await funded_contract(client, make_user, drain)
    r = await client.post(D, headers=buyer.idem(), json=dispute_body(c))
    assert r.status_code in (200, 201), r.text
    ends = [at((await client.get(f"{D}/{r.json()['id']}", headers=u.h)).json()["evidenceDeadline"]) for u in (buyer, pro_user)]
    assert ends[0] == ends[1] and deadlines.local_text(ends[0], NEW_YORK).endswith(f"23:59 {NEW_YORK}")
    assert r.json()["timeZone"] == NEW_YORK and f"23:59 {NEW_YORK}" in r.json()["nextStep"]


async def test_a_proposal_stays_valid_until_the_buyers_day_ends(client, make_user, drain, sf):
    from test_proposal import P, R, proposal_body, request_body, tier_b

    clock.set_now(utc(2027, 3, 12, 15))
    pro_user, pro = await tier_b(client, make_user, drain, "ann")
    buyer, org = await buyer_org(client, make_user, drain)
    await set_zone(sf, org["id"], NEW_YORK)
    req = (await client.post(R, headers=buyer.idem(), json=request_body(org, pro))).json()[0]
    p = (await client.post(f"{R}/{req['id']}/proposals", headers=pro_user.h, json=proposal_body(validUntil="2027-03-14"))).json()
    assert (await client.post(f"{P}/{p['id']}/submit", headers=pro_user.idem())).status_code == 200

    async def expired() -> bool:
        await drain()
        await buyer.refresh()
        return (await client.get(f"{P}/{p['id']}", headers=buyer.h)).json()["expired"]
    clock.set_now(utc(2027, 3, 15, 3, 30))  # 23:30 on 14 March in New York, already 15 March in UTC
    assert await expired() is False
    clock.set_now(utc(2027, 3, 15, 4, 1))
    assert await expired() is True
    assert (await client.post(f"{P}/{p['id']}/accept", headers=buyer.idem())).status_code == 409
