"""Closure addendum T2 (rule R1): someone is replaced while they still have a session open, and at the same time accepts an
invitation from another organisation. Rights follow the membership of each organisation, never the person or the link."""

from __future__ import annotations

from sqlalchemy import text

from filehelp import upload
from test_contract import C
from test_dispute import funded_contract
from test_organizations import enterprise_admin, token_of
from test_review_fixes import member


async def test_a_replaced_member_loses_every_file_at_once_and_the_new_one_gets_only_their_own_matter(client, make_user, drain, sf):
    pro_user, _, buyer, c = await funded_contract(client, make_user, drain)
    r = await client.post(f"/v1/milestones/{c['milestones'][0]['id']}/submit", headers=pro_user.idem(), json={
        "note": "Delivered as agreed.", "files": [upload("work.pdf", b"%PDF-1.4 delivered work")]})
    assert r.status_code == 200, r.text
    await drain()
    files = (await client.get(f"{C}/{c['id']}", headers=buyer.h)).json()["milestones"][0]["submissions"][0]["files"]
    links = [f"{C}/{c['id']}", f"{C}/{c['id']}/files/{files[0]['sha256']}", f"{C}/{c['id']}/all-files",
             f"{C}/{c['id']}/evidence-pack?format=json", f"{C}/{c['id']}/document"]

    async def opened(user) -> list[int]:
        return [(await client.get(link, headers=user.h)).status_code for link in links]

    alice = await member(sf, c["organizationId"], make_user, "alice", ["LEGAL_REVIEWER"])
    assert await opened(alice) == [200] * len(links)

    # A second organisation invites Alice; she is removed from the first one just before she accepts.
    admin, other = await enterprise_admin(make_user, drain, client)
    invited = (await client.post(f"/v1/organizations/{other['id']}/invitations", headers=admin.h,
                                 json={"email": alice.email, "roles": ["ORG_ADMIN"]})).json()
    async with sf() as s, s.begin():
        await s.execute(text("UPDATE buyer.members SET status = 'REMOVED' WHERE identity_id = :i"), {"i": alice.id})
    r = await client.post("/v1/organizations/invitations/accept", headers=alice.h, json={"token": token_of(invited)})
    assert r.status_code == 200, r.text
    await drain()

    assert await opened(alice) == [404] * len(links)  # same session, same links as before
    await alice.refresh()
    assert await opened(alice) == [404] * len(links)  # an administrator elsewhere is still nobody here
    assert await opened(admin) == [404] * len(links)
    assert (await client.get(f"/v1/organizations/{other['id']}/members", headers=alice.h)).status_code == 200

    # Her replacement sees this organisation's matter and nothing of the other organisation.
    bob = await member(sf, c["organizationId"], make_user, "bob", ["LEGAL_REVIEWER"])
    assert await opened(bob) == [200] * len(links)
    assert (await client.get(f"/v1/organizations/{other['id']}/members", headers=bob.h)).status_code in (403, 404)

    # The invitation cannot be used again, by her or by her replacement.
    for user in (alice, bob):
        again = await client.post("/v1/organizations/invitations/accept", headers=user.h, json={"token": token_of(invited)})
        assert again.status_code in (403, 409), again.text
    k = (await client.get(f"{C}/{c['id']}", headers=pro_user.h)).json()
    assert k["milestones"][0]["submissions"][0]["files"][0]["sha256"] == files[0]["sha256"]  # earlier work stays on record


async def test_joining_the_same_firm_gives_no_access_to_a_colleagues_engagement(client, make_user, drain, sf):
    """A firm that puts another expert forward needs a new agreement: membership of the firm opens nothing."""
    from test_firm_side import firm_admin, join

    pro_user, _, _, c = await funded_contract(client, make_user, drain)
    admin, firm = await firm_admin(make_user, drain, client)
    await join(client, drain, admin, firm, pro_user)
    substitute = await make_user("expertb")
    await join(client, drain, admin, firm, substitute)
    for user in (substitute, admin):
        assert (await client.get(f"{C}/{c['id']}", headers=user.h)).status_code == 404
        assert (await client.get(f"{C}/{c['id']}/evidence-pack?format=json", headers=user.h)).status_code == 404
    assert (await client.get(f"{C}/{c['id']}", headers=pro_user.h)).status_code == 200
