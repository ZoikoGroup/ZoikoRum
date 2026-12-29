// ISO 4217 currency codes. Keep in step with backend/src/zoikorum/shared/currencies.py.
export const ISO_4217: ReadonlySet<string> = new Set(
  `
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
`.split(/\s+/).filter(Boolean),
)

export const ISO_CURRENCIES: readonly string[] = [...ISO_4217].sort()

// Decimals in one unit of the currency, as the payment provider takes amounts; every other currency has two.
// ISK and UGX are sent with two decimals ("5 ISK" is 500), so they are not listed.
const DIGITS: Readonly<Record<string, number>> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, JPY: 0, KMF: 0, KRW: 0, MGA: 0, PYG: 0, RWF: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, JOD: 3, KWD: 3, OMR: 3, TND: 3,
}

/** How many decimals an amount in this currency has: JPY 0, USD 2, KWD 3. */
export const minorDigits = (currency: string) => DIGITS[currency.toUpperCase()] ?? 2

/** A typed amount as the whole number we save: ('50', 'USD') -> 5000, ('50000', 'JPY') -> 50000. */
export const toMinor = (major: string | number, currency: string) => Math.round(Number(major) * 10 ** minorDigits(currency))

/** A saved amount as people write it: (5000, 'USD') -> 50. */
export const fromMinor = (minor: number, currency: string) => minor / 10 ** minorDigits(currency)

/** A saved amount as text for a form field. */
export const toMajor = (minor: number, currency: string) => String(fromMinor(minor, currency))

export const isIsoCurrency = (code: string) => ISO_4217.has(code)

/** Letters only, upper case, 3 characters: use in onChange. */
export const keepCurrency = (v: string) => v.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 3)

/** Error message for a currency code, or '' when fine. */
export const currencyError = (code: string) => isIsoCurrency(code) ? '' : 'Use a valid currency code, such as USD.'
