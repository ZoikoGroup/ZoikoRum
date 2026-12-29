"""Time limits counted in days (closure addendum T3).

One rule: the limit ends with the last second of the last calendar day in the time zone the contract names. It is worked out
once and stored as a UTC instant, so both sides, the timers and every check use the same moment, also when the clocks change.
Without a time zone (contracts made before the rule, buyers who have not set one) a day stays 24 hours from the start."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from zoikorum.shared import clock


def known_zone(name: str | None) -> str | None:
    """The name if it is a real IANA time zone, otherwise None."""
    try:
        return ZoneInfo(name).key if name else None
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return None


def _zone(name: str | None) -> ZoneInfo | timezone:
    return ZoneInfo(name) if name else timezone.utc


def start_of_day(day: date, zone: str | None) -> datetime:
    return datetime.combine(day, time.min, _zone(zone)).astimezone(timezone.utc)


def local_date(at: datetime, zone: str | None) -> date:
    return at.astimezone(_zone(zone)).date()


def days_after(start: datetime, days: int, zone: str | None) -> datetime:
    """When a limit of ``days`` days that starts at ``start`` ends."""
    if not zone:
        return start + timedelta(days=days)
    return start_of_day(local_date(start, zone) + timedelta(days=days + 1), zone) - timedelta(seconds=1)


def business_days_after(start: datetime, days: int, zone: str | None) -> datetime:
    """The same for working days (Monday to Friday, by the local calendar)."""
    if not zone:
        return clock.add_business_days(start, days)
    first = local_date(start, zone)
    last = clock.add_business_days(datetime.combine(first, time.min), days).date()
    return days_after(start, (last - first).days, zone)


def local_text(at: datetime, zone: str | None) -> str:
    """For records and documents: "2027-03-15 23:59 America/New_York"."""
    return f"{at.astimezone(_zone(zone)):%Y-%m-%d %H:%M} {zone or 'UTC'}"
