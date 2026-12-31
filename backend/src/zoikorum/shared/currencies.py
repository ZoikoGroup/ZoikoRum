"""ISO 4217 currency codes. Keep in step with frontend/src/lib/currencies.ts."""
from __future__ import annotations

from decimal import Decimal

ISO_4217: frozenset[str] = frozenset(
    """
AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN
BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF
CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB
EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG
HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF
KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA
MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO
NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD
RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN
SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX
USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW
ZWL
""".split()
)


# Decimals in one unit of the currency, as the payment provider takes amounts; every other currency has two. ISK and UGX
# have no cents in ISO 4217, but Stripe still takes them with two decimals ("5 ISK" is sent as 500), so they are not here.
_DIGITS = {
    **dict.fromkeys("BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF".split(), 0),
    **dict.fromkeys("BHD JOD KWD OMR TND".split(), 3),
}


def is_iso_currency(code: str) -> bool:
    return code in ISO_4217


def minor_digits(currency: str) -> int:
    """How many decimals an amount in this currency has: JPY 0, USD 2, KWD 3."""
    return _DIGITS.get(currency.upper(), 2)


def major(amount_minor: int, currency: str) -> Decimal:
    """The amount as people write it, with the currency's decimals: 5000 USD minor units -> 50.00, 5000 JPY -> 5000."""
    return Decimal(amount_minor).scaleb(-minor_digits(currency))


def money_text(amount_minor: int, currency: str) -> str:
    """For documents and messages: "USD 1,234.50", "JPY 50,000"."""
    return f"{currency} {major(amount_minor, currency):,.{minor_digits(currency)}f}"
