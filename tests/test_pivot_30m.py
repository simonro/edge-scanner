"""30-min pivot: N candles with lower lows, then price takes out the lowest candle's high."""
from __future__ import annotations

import pandas as pd

from tests.helpers import _bar, _state
from tests.test_custom_setups import _evaluator, _setup


def _go(tmp_path, legs, start="09:30", reject=False, **params):
    """legs: (minutes, high, low) blocks of flat 1-min bars. Returns [(HH:MM, price level note)]."""
    p = {"lls": 3, "min_flush_pct": 1.0, **params}
    ev = _evaluator(tmp_path, _setup("pv", [{"id": "pivot_30m", "options": ["30"], "params": p}], direction="long"))
    st, out = _state(), []
    t = pd.Timestamp(f"2024-01-02 {start}")
    for n, hi, lo in legs:
        for _ in range(n):
            mid = (hi + lo) / 2
            b = _bar(mid, et=t.strftime("%Y-%m-%d %H:%M"), h=hi, l=lo)
            st.on_bar(b)
            for a in ev.on_bar(st, b, set()):
                out.append(t.strftime("%H:%M"))
                if reject:
                    assert ev.rearm_pivot(a)
            t += pd.Timedelta(minutes=1)
    return out


FLUSH = [(30, 101.0, 100.0), (30, 100.0, 99.0), (30, 99.0, 98.0)]      # pivot: high 99, low 98


def test_fires_once_when_price_takes_out_the_pivot_high(tmp_path):
    assert _go(tmp_path, FLUSH + [(10, 98.9, 98.2), (20, 99.2, 98.5)]) == ["11:10"]


def test_touching_the_high_is_not_a_break(tmp_path):
    assert _go(tmp_path, FLUSH + [(25, 99.0, 98.2)]) == []


def test_no_fire_without_a_full_stair_step(tmp_path):
    legs = [(30, 101.0, 100.0), (30, 100.0, 98.5), (30, 99.0, 98.6), (25, 99.5, 98.7)]
    assert _go(tmp_path, legs) == []


def test_no_fire_after_the_pivot_low_breaks(tmp_path):
    assert _go(tmp_path, FLUSH + [(1, 98.4, 97.9), (20, 99.5, 98.5)]) == []


def test_a_lower_stair_step_moves_the_pivot_down(tmp_path):
    # 11:00 candle makes a lower low: the new pivot high is 98.2, not 99
    assert _go(tmp_path, FLUSH + [(30, 98.2, 97.0), (10, 98.0, 97.2), (5, 98.3, 97.5)]) == ["11:40"]


def test_shallow_flush_is_ignored(tmp_path):
    legs = [(30, 100.3, 100.0), (30, 100.2, 99.9), (30, 100.1, 99.8), (20, 100.4, 100.0)]
    assert _go(tmp_path, legs) == []
    assert _go(tmp_path / "b", legs, min_flush_pct=0.2) == ["11:00"]


def test_no_entry_in_the_last_half_hour(tmp_path):
    assert _go(tmp_path, FLUSH + [(20, 99.5, 98.5)], start="14:00") == []


def test_a_break_rejected_by_the_setups_filters_stays_live(tmp_path):
    # without rearm_pivot the first rejected break would use up the day
    got = _go(tmp_path, FLUSH + [(3, 99.2, 98.5)], reject=True)
    assert got == ["11:00", "11:01", "11:02"]
