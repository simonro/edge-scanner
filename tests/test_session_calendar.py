"""Holidays and early closes, checked against the published calendars."""
from __future__ import annotations

from datetime import date

import pandas as pd

from scanner import session_calendar as cal


def test_holidays_and_early_closes_match_the_published_calendar():
    # NYSE / Nasdaq published calendars
    assert cal.holidays(2026) == {date(2026, *d) for d in (
        (1, 1), (1, 19), (2, 16), (4, 3), (5, 25), (6, 19), (7, 3), (9, 7), (11, 26), (12, 25))}
    assert cal.holidays(2027) == {date(2027, *d) for d in (
        (1, 1), (1, 18), (2, 15), (3, 26), (5, 31), (6, 18), (7, 5), (9, 6), (11, 25), (12, 24))}

    def early(y):
        return [d.date() for d in pd.date_range(f"{y}-01-01", f"{y}-12-31") if cal.is_early_close(d.date())]

    assert early(2025) == [date(2025, 7, 3), date(2025, 11, 28), date(2025, 12, 24)]
    assert early(2026) == [date(2026, 11, 27), date(2026, 12, 24)]     # July 3 is the holiday itself
    assert early(2027) == [date(2027, 11, 26)]                         # December 24 is the holiday itself
    assert not cal.is_trading_day(date(2025, 1, 9)) and cal.is_trading_day(date(2021, 12, 31))
