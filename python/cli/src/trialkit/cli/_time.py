"""Times as the TypeScript command line reads and writes them: `Date.parse` for ISO 8601 text, and
`toISOString`.

A time is the number of milliseconds since the epoch, as in JavaScript. The rules are in
`spec/cli.md`: a date has no time of day and means midnight UTC; a date-time with `Z` or an offset
has that zone; a date-time with no zone is local time.
"""

from __future__ import annotations

import calendar
import functools
import re
from datetime import UTC, datetime, timedelta

# `YYYY-MM-DD`, then optionally `T` or a space, `HH:MM`, `:SS`, `.fraction` and a zone. The
# digits are ASCII digits.
_ISO = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})"
    r"(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?",
    re.ASCII,
)
_DAY_MS = 86_400_000


def _is_leap(year: int) -> bool:
    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        return 29 if _is_leap(year) else 28
    return 30 if month in (4, 6, 9, 11) else 31


def _days_from_civil(year: int, month: int, day: int) -> int:
    """The number of days from 1970-01-01 to the date, in the proleptic Gregorian calendar."""
    year -= month <= 2
    era = year // 400
    year_of_era = year - era * 400
    day_of_year = (153 * (month + (-3 if month > 2 else 9)) + 2) // 5 + day - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    return era * 146_097 + day_of_era - 719_468


def _civil_from_days(days: int) -> tuple[int, int, int]:
    """The year, month and day of the day that is `days` after 1970-01-01."""
    days += 719_468
    era = days // 146_097
    day_of_era = days - era * 146_097
    year_of_era = (
        day_of_era - day_of_era // 1_460 + day_of_era // 36_524 - day_of_era // 146_096
    ) // 365
    day_of_year = day_of_era - (365 * year_of_era + year_of_era // 4 - year_of_era // 100)
    month_index = (5 * day_of_year + 2) // 153
    day = day_of_year - (153 * month_index + 2) // 5 + 1
    month = month_index + (3 if month_index < 10 else -9)
    return year_of_era + era * 400 + (month <= 2), month, day


@functools.lru_cache(maxsize=4096)
def parse_time(text: str) -> int | None:
    """The time of an ISO 8601 text in milliseconds since the epoch, or `None` when it is not one.

    It refuses what `Date.parse` refuses for these forms: a month or a day that does not exist
    (`2026-02-30`), an hour above 24 (24 is only `24:00:00`), minutes or seconds above 59 and a zone
    of 24 hours or more. A fraction keeps its first three digits.
    """
    match = _ISO.fullmatch(text)
    if match is None:
        return None
    year, month, day = int(match[1]), int(match[2]), int(match[3])
    if not (1 <= month <= 12 and 1 <= day <= _days_in_month(year, month)):
        return None
    if match[4] is None:
        return _days_from_civil(year, month, day) * _DAY_MS
    return _parse_datetime(match, (year, month, day))


def _parse_datetime(match: re.Match[str], date: tuple[int, int, int]) -> int | None:
    year, month, day = date
    hour, minute, second = int(match[4]), int(match[5]), int(match[6] or 0)
    fraction = match[7] or ""
    millisecond = int((fraction + "000")[:3])
    if minute > 59 or second > 59:
        return None
    extra = 0
    if hour == 24:
        if minute or second or fraction.strip("0"):
            return None
        hour, extra = 0, _DAY_MS
    elif hour > 23:
        return None
    zone = match[8]
    if zone is None:
        local = _local_time(date, (hour, minute, second), next_day=bool(extra))
        return None if local is None else local * 1000 + millisecond
    seconds_utc = _days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second
    offset = _zone_seconds(zone)
    if offset is None:
        return None
    return (seconds_utc - offset) * 1000 + millisecond + extra


def _zone_seconds(zone: str) -> int | None:
    """The seconds that a zone (`Z`, `+01:00`, `-0530`) is ahead of UTC."""
    if zone == "Z":
        return 0
    digits = zone[1:].replace(":", "")
    hours, minutes = int(digits[:2]), int(digits[2:])
    if hours > 23 or minutes > 59:
        return None
    return (-1 if zone[0] == "-" else 1) * (hours * 3_600 + minutes * 60)


def _local_time(
    date: tuple[int, int, int], clock: tuple[int, int, int], *, next_day: bool
) -> int | None:
    """The epoch second of a local clock time, or `None` beyond the supported range."""
    try:
        moment = datetime(*date, *clock)
        if next_day:
            moment += timedelta(days=1)
        return calendar.timegm(moment.astimezone(UTC).timetuple())
    except (ValueError, OverflowError, OSError):
        return None


def iso_string(milliseconds: int) -> str:
    """`toISOString`: `2026-11-01T10:00:00.000Z`, for a year from 0000 to 9999."""
    days, rest = divmod(milliseconds, _DAY_MS)
    year, month, day = _civil_from_days(days)
    if not 0 <= year <= 9999:
        raise ValueError(f"iso_string: the year {year} has no four digits")
    hour, rest = divmod(rest, 3_600_000)
    minute, rest = divmod(rest, 60_000)
    second, millisecond = divmod(rest, 1000)
    return (
        f"{year:04d}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}.{millisecond:03d}Z"
    )


def time_text(iso: str) -> str:
    """`2026-10-31 14:05`: a time in UTC, to the minute."""
    milliseconds = parse_time(iso)
    assert milliseconds is not None
    return iso_string(milliseconds)[:16].replace("T", " ")
