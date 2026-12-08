"""The event `time`: one parser, as in `parseTime` of `@trialkit/core`.

The grammar is in `spec/run-files.md#event-times`. `datetime` is not used: it has no year 0000.
"""

from __future__ import annotations

import functools
import re

_TIME = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?"
    r"(?:[Zz]|([+-])(\d{2}):(\d{2}))",
    re.ASCII,
)
_MS_PER_MINUTE = 60_000
_MS_PER_DAY = 86_400_000
# 0000-01-01T00:00:00Z and 9999-12-31T23:59:59.999Z: the instants that a four-digit year writes.
_MIN_MS = -62_167_219_200_000
_MAX_MS = 253_402_300_799_999


@functools.lru_cache(maxsize=4096)
def parse_time(text: str) -> int | None:
    """The instant of an event `time` in milliseconds since the epoch, or `None` for other text."""
    match = _TIME.fullmatch(text)
    if match is None:
        return None
    year, month, day, hour, minute, second = (int(match[index]) for index in range(1, 7))
    zone_hour, zone_minute = int(match[9] or 0), int(match[10] or 0)
    if (
        not 1 <= month <= 12
        or not 1 <= day <= _days_in_month(year, month)
        or hour > 23
        or minute > 59
        or second > 59
        or zone_hour > 23
        or zone_minute > 59
    ):
        return None
    millisecond = int(((match[7] or "") + "000")[:3])
    zone = (zone_hour * 60 + zone_minute) * _MS_PER_MINUTE * (-1 if match[8] == "-" else 1)
    clock = ((hour * 60 + minute) * 60 + second) * 1000 + millisecond
    instant = _days_from_civil(year, month, day) * _MS_PER_DAY + clock - zone
    return instant if _MIN_MS <= instant <= _MAX_MS else None


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        return 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28
    return 30 if month in (4, 6, 9, 11) else 31


def _days_from_civil(year: int, month: int, day: int) -> int:
    """The days from 1970-01-01 to the date, in the proleptic Gregorian calendar."""
    year -= month <= 2
    era = year // 400
    year_of_era = year - era * 400
    day_of_year = (153 * (month - 3 if month > 2 else month + 9) + 2) // 5 + day - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    return era * 146_097 + day_of_era - 719_468
