"""SMA(200) on 15-min candles as a level, and the candle-close cross of it."""
from __future__ import annotations

import pandas as pd

from scanner.trigger_catalog import BY_ID, SymbolSeries, level_value, sma200_15_series
from tests.helpers import _bar, _state
from tests.test_custom_setups import _evaluator, _setup

DAY = pd.Timestamp("2024-01-02").date()


def _ring(series: SymbolSeries, closes, et_min=600, day=None) -> None:
    for i, c in enumerate(closes):
        series.candles[15].append({"key": (day or f"d{i // 26}", i), "et_min": et_min,
                                   "session": "rth", "open": c, "high": c, "low": c, "close": c,
                                   "volume": 1.0, "vwap": c})


def _alerts(tmp_path, trigger, opt_tf, prices, history):
    ev = _evaluator(tmp_path, _setup("x", [{"id": trigger, "options": ["sma200_15"], "params": {"tf": opt_tf}}]))
    st = _state()
    _ring(ev.series(st.symbol), history)
    out = []
    for i, p in enumerate(prices):
        t = pd.Timestamp("2024-01-02 10:00") + pd.Timedelta(minutes=i)
        b = _bar(p, et=t.strftime("%Y-%m-%d %H:%M"))
        st.on_bar(b)
        out += [(i, a["direction"]) for a in ev.on_bar(st, b, set())]
    return out


def test_no_value_before_200_regular_session_closes():
    s = SymbolSeries("AAA")
    _ring(s, [100.0] * 199)
    assert sma200_15_series(s) == [] and level_value(s, _state(), "sma200_15") is None
    _ring(s, [300.0], et_min=500)                       # premarket candle: not counted
    assert sma200_15_series(s) == []
    _ring(s, [300.0])
    assert level_value(s, _state(), "sma200_15") == 101.0


def test_ring_keeps_enough_15_min_candles():
    assert SymbolSeries("AAA").candles[15].maxlen >= 201


# 10:00-10:14 closes on one side, 10:15-10:29 on the other. The candle completes
# when the 10:30 bar arrives, so that bar (index 30) is the only one that may fire.
UP = [99.0] * 15 + [101.0] * 40
DOWN = [101.0] * 15 + [99.0] * 40


def test_cross_up_fires_once_on_the_candle_close(tmp_path):
    assert _alerts(tmp_path, "cross_above", 15, UP, [100.0] * 210) == [(30, "long")]


def test_cross_down_fires_once_on_the_candle_close(tmp_path):
    assert _alerts(tmp_path, "cross_below", 15, DOWN, [100.0] * 210) == [(30, "short")]


def test_must_not_fire(tmp_path):
    hist = [100.0] * 210
    # pokes above inside the candle, closes back under
    poke = [99.0] * 15 + [101.0] * 14 + [99.0] * 30
    assert _alerts(tmp_path / "a", "cross_above", 15, poke, hist) == []
    # already above on both candles
    assert _alerts(tmp_path / "b", "cross_above", 15, [101.0] * 55, hist) == []
    # not enough history
    assert _alerts(tmp_path / "c", "cross_above", 15, UP, [100.0] * 150) == []
    # wrong direction
    assert _alerts(tmp_path / "d", "cross_below", 15, UP, hist) == []


def test_trigger_offers_the_level():
    assert "sma200_15" in {o.key for o in BY_ID["cross_above"].options}
