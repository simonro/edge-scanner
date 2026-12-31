"""The chart's hourly bars: counted from the 09:30 open without extended hours, on the clock with them."""
from __future__ import annotations

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from scanner.api import AppState, _clock_hours, _hours_from_open, create_app
from tests.test_api_v2 import FakeScanner


def _half_hours(day: str, first: str = "04:00", last: str = "19:30") -> pd.DataFrame:
    """30-minute bars, each with its own numbers: bar i opens at i and closes at i + 0.5. The even
    ones (09:00, 10:00) trade the lowest, the odd ones (09:30, 10:30) the highest."""
    ix = pd.date_range(f"{day} {first}", f"{day} {last}", freq="30min", tz="America/New_York").tz_convert("UTC")
    n = pd.Series(range(len(ix)), index=ix, dtype=float)
    return pd.DataFrame({"open": n, "high": n + 1 + n % 2 * 9, "low": n - 1 - (1 - n % 2) * 9, "close": n + 0.5, "volume": 100.0, "vwap": float("nan")})


def _starts(df: pd.DataFrame) -> list[str]:
    return [t.strftime("%H:%M") for t in df.index.tz_convert("America/New_York")]


CLOCK_PRE = ["04:00", "05:00", "06:00", "07:00", "08:00", "09:00"]


@pytest.mark.parametrize("day", ["2026-12-30", "2026-07-15"])        # winter and summer time
def test_regular_hours_count_from_the_open(day):
    half = _half_hours(day)
    out = _hours_from_open(half)
    assert _starts(out) == CLOCK_PRE + ["09:30", "10:30", "11:30", "12:30", "13:30", "14:30", "15:30",
                                        "16:00", "17:00", "18:00", "19:00"]
    i = _starts(half).index("09:30")
    first = out.iloc[len(CLOCK_PRE)]
    assert (first.open, first.high, first.low, first.close, first.volume) == (i, i + 10, i + 1 - 10, i + 1.5, 200)
    assert out.iloc[len(CLOCK_PRE) - 1].volume == 100          # 09:00 ends at the open
    assert out.iloc[len(CLOCK_PRE) + 6].volume == 100          # 15:30 ends at the close
    assert out.volume.sum() == half.volume.sum()


def test_a_half_day_ends_at_13():
    out = _hours_from_open(_half_hours("2026-12-24", last="16:30"))
    assert _starts(out) == CLOCK_PRE + ["09:30", "10:30", "11:30", "12:30", "13:00", "14:00", "15:00", "16:00"]


def test_missing_bars_do_not_move_the_others():
    half = _half_hours("2026-12-30")
    at = _starts(half)
    out = _hours_from_open(half[[t in ("08:30", "10:00", "13:00", "15:30") for t in at]])
    assert _starts(out) == ["08:00", "09:30", "12:30", "15:30"]


def test_nothing_in_nothing_out():
    empty = _half_hours("2026-12-30").iloc[:0]
    assert _hours_from_open(empty).empty
    assert _hours_from_open(None) is None
    assert _clock_hours(empty) == _clock_hours(None) == []


@pytest.mark.parametrize("day", ["2026-12-30", "2026-07-15"])
def test_clock_hours_and_the_halves_of_the_09_bar(day):
    half = _half_hours(day)
    out = _clock_hours(half)
    assert [b["t"][11:16] for b in out] == [f"{h:02d}:00" for h in range(4, 20)]
    assert [b["t"][11:16] for b in out if "parts" in b] == ["09:00"]
    i, bar = _starts(half).index("09:00"), out[5]
    assert [bar[k] for k in "ohlcv"] == [i, i + 11, i - 10, i + 1.5, 200]
    pre, regular = bar["parts"]
    assert (pre["t"][11:16], regular["t"][11:16]) == ("09:00", "09:30")
    assert [pre[k] for k in "ohlcv"] == [i, i + 1, i - 10, i + 0.5, 100]
    assert [regular[k] for k in "ohlcv"] == [i + 1, i + 11, i, i + 1.5, 100]
    # the bars themselves are what the feeds make of an hour
    hour = half.resample("1h").agg({"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"})
    assert [[b[k] for k in "ohlcv"] for b in out] == hour.values.tolist()


@pytest.mark.parametrize("have", [["09:00"], ["09:30"]])
def test_half_a_09_bar_says_which_half(have):
    half = _half_hours("2026-12-30")
    out = _clock_hours(half[[t in have + ["08:30", "11:00"] for t in _starts(half)]])
    assert [b["t"][11:16] for b in out] == ["08:00", "09:00", "11:00"]
    assert [p["t"][11:16] for p in out[1]["parts"]] == have


def test_every_day_has_its_own_halves():
    out = _clock_hours(pd.concat([_half_hours("2026-12-29"), _half_hours("2026-12-30") + 1000]))
    assert [(b["t"][:10], b["parts"][1]["o"]) for b in out if "parts" in b] == [("2026-12-29", 11), ("2026-12-30", 1011)]


def test_the_route(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    asked = []

    class Feed:
        def get_bars_range(self, symbol, timeframe, start, end):
            asked.append((timeframe, (end - start).days))
            return _half_hours("2026-12-30")

    api = TestClient(create_app(AppState(scanner=FakeScanner({}), feed=Feed())), base_url="http://127.0.0.1")
    hours = lambda q="": [b["t"][11:16] for b in api.get(f"/api/bars/aaa/1hour{q}").json()["bars"]]
    clock, aligned = hours(), hours("?align=session")
    assert "10:00" in clock and "09:30" not in clock
    assert "09:30" in aligned and "10:00" not in aligned
    assert (hours(), hours("?align=session")) == (clock, aligned)          # each from its own place in the cache
    assert asked == [("30Min", 90), ("30Min", 90)]
    parts = lambda q="": [b["t"][11:16] for b in api.get(f"/api/bars/aaa/1hour{q}").json()["bars"] if "parts" in b]
    assert (parts(), parts("?align=session")) == (["09:00"], [])
    assert len(api.get("/api/bars/aaa/30min?align=session").json()["bars"]) == 32      # other frames ignore it
