"""Money in currencies without cents (closure addendum T4): an amount is a whole number of the unit the payment
provider uses, so 50,000 yen is 50000, and every document and message shows it as 50,000."""

import pytest

from zoikorum.domains.contract import service as contract
from zoikorum.domains.dispute import service as dispute
from zoikorum.domains.proposal import service as proposal
from zoikorum.shared import fx, pdf
from zoikorum.shared.money import Money

FORMATTERS = [pdf.money, contract._money, dispute._money]


@pytest.mark.parametrize("show", FORMATTERS)
@pytest.mark.parametrize(("minor", "currency", "text"), [
    (50_000, "JPY", "JPY 50,000"),
    (5_000_050, "USD", "USD 50,000.50"),
    (1_500, "KWD", "KWD 1.500"),
    (500, "ISK", "ISK 5.00"),  # the provider still takes two decimals for ISK and UGX
    (-250, "USD", "USD -2.50"),
])
def test_documents_and_messages_use_the_currency_decimals(show, minor, currency, text):
    assert show(minor, currency) == text


@pytest.mark.parametrize(("minor", "currency", "text"), [
    (50_000, "JPY", "JPY 50,000"), (50_000, "USD", "USD 500"), (50_050, "USD", "USD 500.50"), (1_500, "KWD", "KWD 1.500")])
def test_proposal_messages_leave_out_empty_decimals(minor, currency, text):
    assert proposal._money(minor, currency) == text


def test_the_platform_fee_on_a_yen_amount_is_whole_yen():  # 5,000.5 rounds half up
    fee = Money(50_005, "JPY").percentage_bps(1000)
    assert fee == Money(5_001, "JPY")


@pytest.mark.parametrize("currency", ["ISK", "UGX"])
def test_conversion_uses_the_provider_unit(monkeypatch, currency):
    s = fx.get_settings()
    monkeypatch.setattr(s, "fx_rates", {"USD": 1, currency: 100})
    monkeypatch.setattr(s, "fx_margin_bps", 0)
    assert fx.convert(1_00, "USD", currency) == 100_00  # 100 of the currency, sent as 10000
