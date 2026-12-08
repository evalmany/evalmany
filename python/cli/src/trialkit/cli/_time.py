"""Times as the TypeScript command line writes them: `toISOString`, and `2026-10-31 14:05`.

A time is the number of milliseconds since the epoch, as in JavaScript. `parse_time` of
`trialkit.core.internal` reads event times.
"""

from __future__ import annotations

from trialkit.core.internal import parse_time

_DAY_MS = 86_400_000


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
