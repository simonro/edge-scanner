"""US stock market holidays and early closes, computed from the exchange rules.

No download and no data file: the rules have been stable for years, and a
one-off closure (a day of mourning) goes in _EXTRA_HOLIDAYS. Charts ask this
module where the regular session ends. The setups, HOD/LOD and the clock do
not yet: they end every day at 16:00, half days included.
"""
from __future__ import annotations

from datetime import date, timedelta
from functools import lru_cache
from typing import Union

RTH_OPEN_MIN = 9 * 60 + 30
RTH_CLOSE_MIN = 16 * 60
EARLY_CLOSE_MIN = 13 * 60
POST_CLOSE_MIN = 20 * 60
EARLY_POST_CLOSE_MIN = 17 * 60

_EXTRA_HOLIDAYS = frozenset({date(2018, 12, 5), date(2025, 1, 9)})      # national days of mourning


def _easter(year: int) -> date:
    """Gregorian Easter Sunday (anonymous algorithm)."""
    a, b, c = year % 19, year // 100, year % 100
    d, e = b // 4, b % 4
    g = (8 * b + 13) // 25
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    m = (32 + 2 * e + 2 * i - h - k) % 7
    n = (a + 11 * h + 22 * m) // 451
    month, day = divmod(h + m - 7 * n + 114, 31)
    return date(year, month, day + 1)


def _nth(year: int, month: int, weekday: int, n: int) -> date:
    first = date(year, month, 1)
    return first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (n - 1))


def _observed(d: date) -> date:
    """A Saturday holiday is kept on Friday, a Sunday one on Monday."""
    return d - timedelta(days=1) if d.weekday() == 5 else d + timedelta(days=1) if d.weekday() == 6 else d


@lru_cache(maxsize=64)
def holidays(year: int) -> frozenset[date]:
    """Weekdays of `year` on which the exchanges do not open."""
    last_may = date(year, 5, 31)
    out = {
        _nth(year, 1, 0, 3),                                    # Martin Luther King Jr. Day
        _nth(year, 2, 0, 3),                                    # Presidents Day
        _easter(year) - timedelta(days=2),                      # Good Friday
        last_may - timedelta(days=last_may.weekday()),          # Memorial Day
        _observed(date(year, 7, 4)),
        _nth(year, 9, 0, 1),                                    # Labor Day
        _nth(year, 11, 3, 4),                                   # Thanksgiving
        _observed(date(year, 12, 25)),
    }
    if date(year, 1, 1).weekday() != 5:                         # a Saturday New Year is not made up
        out.add(_observed(date(year, 1, 1)))
    if year >= 2022:
        out.add(_observed(date(year, 6, 19)))                   # Juneteenth
    return frozenset(out | {d for d in _EXTRA_HOLIDAYS if d.year == year})


def _as_date(day: Union[date, str]) -> date:
    return date.fromisoformat(day) if isinstance(day, str) else day


def is_trading_day(day: Union[date, str]) -> bool:
    d = _as_date(day)
    return d.weekday() < 5 and d not in holidays(d.year)


@lru_cache(maxsize=4096)
def is_early_close(day: Union[date, str]) -> bool:
    """13:00 ET close: July 3, the day after Thanksgiving and December 24."""
    d = _as_date(day)
    if not is_trading_day(d):
        return False
    return ((d.month, d.day) in ((7, 3), (12, 24)) and d.weekday() < (4 if d.month == 7 else 5)
            or d == _nth(d.year, 11, 3, 4) + timedelta(days=1))


def rth_close_min(day: Union[date, str]) -> int:
    """Minutes after midnight ET when the regular session of `day` ends."""
    return EARLY_CLOSE_MIN if is_early_close(day) else RTH_CLOSE_MIN


def post_close_min(day: Union[date, str]) -> int:
    return EARLY_POST_CLOSE_MIN if is_early_close(day) else POST_CLOSE_MIN


def previous_trading_day(day: date) -> date:
    """`day` itself when it is a trading day, else the last one before it."""
    while not is_trading_day(day):
        day -= timedelta(days=1)
    return day


def next_trading_day(day: date) -> date:
    """The first trading day AFTER `day`."""
    day += timedelta(days=1)
    while not is_trading_day(day):
        day += timedelta(days=1)
    return day
