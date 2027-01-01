import math
from datetime import datetime, timedelta
from types import SimpleNamespace as NS
from zoneinfo import ZoneInfo

import numpy as np
import pytest

from scanner import gex
from scanner.gex import Chain, GexService, compute, contract_gex, parse_chain

ET = ZoneInfo("America/New_York")
NOW = datetime(2026, 12, 28, 10, 30, tzinfo=ET)          # a Monday, market open


def chain_json(spot=100.0, calls=None, puts=None, iv=30.0, days=(4, 18, 32)):
    """Schwab-shaped payload. calls / puts: {strike: open interest per expiry}."""
    out = {"symbol": "X", "status": "SUCCESS", "underlyingPrice": spot, "callExpDateMap": {}, "putExpDateMap": {}}
    for key, side in (("callExpDateMap", calls or {}), ("putExpDateMap", puts or {})):
        for d in days:
            exp = f"{(NOW + timedelta(days=d)).date()}:{d}"
            out[key][exp] = {f"{k:.1f}": [{"strikePrice": k, "openInterest": oi, "volatility": iv,
                                           "gamma": 0.01, "multiplier": 100.0}] for k, oi in side.items()}
    return out


CALLS = {95.0: 2000, 100.0: 4000, 105.0: 9000, 110.0: 30000, 115.0: 3000}
PUTS = {85.0: 4000, 90.0: 32000, 95.0: 8000, 100.0: 3000, 105.0: 500}


def test_gamma_formula_against_a_hand_calculation():
    ch = Chain(100.0, np.array([105.0]), np.array([0.1]), np.array([0.4]), np.array([1000.0 * 100]))
    d1 = (math.log(100 / 105) + 0.5 * 0.4 ** 2 * 0.1) / (0.4 * math.sqrt(0.1))
    g = math.exp(-d1 * d1 / 2) / math.sqrt(2 * math.pi) / (100 * 0.4 * math.sqrt(0.1))
    assert contract_gex(ch, 100.0)[0] == pytest.approx(g * 1000 * 100 * 100 ** 2 * 0.01)
    # and against a finite difference of the call price's delta
    n = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))
    delta = lambda s: n((math.log(s / 105) + 0.5 * 0.16 * 0.1) / (0.4 * math.sqrt(0.1)))
    assert g == pytest.approx((delta(100.01) - delta(99.99)) / 0.02, rel=1e-4)


def test_levels():
    lv = compute("X", "X", parse_chain(chain_json(calls=CALLS, puts=PUTS), NOW), fetched=1.0)
    assert lv.ok and lv.call_wall == 110.0 and lv.put_wall == 90.0
    hi, lo = lv.view(108.0), lv.view(92.0)
    assert hi["regime"] == "pos" and hi["net"] > 0 and hi["flip"] < 108
    assert lo["regime"] == "neg" and lo["net"] < 0 and lo["flip"] > 92
    assert hi["flip"] == pytest.approx(lo["flip"])
    # total GEX really is zero there
    peak = np.abs(lv.total).max()
    assert abs(contract_gex(lv.chain, hi["flip"]).sum()) < 0.01 * peak
    # the bars add up to the total at the spot the chain was taken at
    assert sum(g for _, g in lv.strikes) == pytest.approx(contract_gex(lv.chain, 100.0).sum())


def test_all_calls_has_no_flip_and_no_put_wall():
    v = compute("X", "X", parse_chain(chain_json(calls={k: 9000 for k in range(90, 112, 2)}), NOW)).view(100.0)
    assert v["regime"] == "pos" and v["flip"] is None and v["put_wall"] is None


def test_missing_volatility_and_expired_contracts():
    j = chain_json(calls=CALLS, puts=PUTS)
    exp = next(iter(j["callExpDateMap"]))
    j["callExpDateMap"][exp]["110.0"][0]["volatility"] = -999.0
    full = parse_chain(chain_json(calls=CALLS, puts=PUTS), NOW)
    assert parse_chain(j, NOW).n == full.n                                 # borrowed, not dropped
    assert parse_chain(j, NOW + timedelta(days=5)).n < full.n              # first expiry is gone
    assert parse_chain(j, NOW + timedelta(days=400)) is None
    assert parse_chain({}, NOW) is None and parse_chain({"underlyingPrice": "NaN"}, NOW) is None


def test_expiry_day_does_not_blow_up():
    j = chain_json(calls=CALLS, puts=PUTS, days=(0, 7))
    lv = compute("X", "X", parse_chain(j, NOW.replace(hour=15, minute=59)))
    assert lv.ok and np.isfinite(lv.total).all()


def test_thin_options_say_so():
    v = compute("X", "X", parse_chain(chain_json(calls={100.0: 3}, puts={95.0: 2}), NOW)).view(100.0)
    assert not v["ok"] and v["note"] == "too few options" and v["net"] is None


class Clock:
    def __init__(self, at=NOW):
        self.t = at.timestamp()

    def __call__(self):
        return self.t


def service(clock, fetch=None, prices=None, listed=()):
    prices = prices or {}
    calls = []

    def _fetch(sym, days):
        calls.append(sym)
        return (fetch or (lambda s: chain_json(calls=CALLS, puts=PUTS)))(sym)
    s = GexService(_fetch, prices.get, clock)
    s.want_list(listed)
    return s, calls


def drain(s):
    order = []
    while (x := s.next_symbol()) is not None:
        order.append(x)
        s.update(x)
    return order


def test_proxy_scales_levels():
    s, calls = service(Clock(), prices={"QQQM": 41.0})
    s.update("QQQM")
    v = s.summary("QQQM")
    assert calls == ["QQQ"] and v["source"] == "QQQ"
    assert v["call_wall"] == pytest.approx(110 * 0.41) and v["put_wall"] == pytest.approx(90 * 0.41)
    assert s.detail("QQQM")["strikes"][0]["k"] == pytest.approx(85 * 0.41)


def test_asks_for_nothing_without_a_window():
    s, calls = service(Clock())
    assert s.next_symbol() is None and calls == []


def test_priority_and_refresh():
    c = Clock()
    s, _ = service(c, listed=("W",))
    s.want_view("V")
    assert drain(s) == ["V", "W"]                 # the stock on screen first
    c.t += 61
    s.want_view("V"), s.want_list(["W"])
    assert drain(s) == ["V"]
    for _ in range(4):                            # V no longer on screen
        c.t += 60
        s.want_list(["W"])
    assert drain(s) == ["W"]
    c.t += 3600                                   # window closed
    assert drain(s) == []


def test_closed_market_fetches_once():
    c = Clock(datetime(2026, 12, 26, 12, 0, tzinfo=ET))       # Saturday
    s, calls = service(c)
    for _ in range(20):
        s.want_view("V"), s.want_list(["W"])
        drain(s)
        c.t += 60
    assert calls == ["V", "W"]


def test_failure_waits_before_retrying():
    c = Clock()

    def boom(sym):
        raise RuntimeError("502")
    s, calls = service(c, fetch=boom, listed=("W",))
    assert s.update(s.next_symbol()) is None
    assert s.next_symbol() is None and s.summary("W")["note"] == "unavailable"
    assert s.pause() == 2.0
    s._fails = 40
    assert s.pause() == 60.0
    c.t += gex.RETRY + 1
    s.want_list(["W"])
    assert s.next_symbol() == "W"


def test_schwab_retries_a_too_large_chain_smaller(monkeypatch):
    from scanner.data import schwab
    monkeypatch.setattr(schwab._LIMITER, "acquire", lambda: None)
    asked = []

    class Resp:
        def __init__(self, code):
            self.status_code = code

        def raise_for_status(self):
            if self.status_code >= 400:
                raise RuntimeError(self.status_code)

        def json(self):
            return {"ok": 1}

    def chains(symbol, **kw):
        asked.append(((kw["toDate"] - kw["fromDate"]).days, kw["strikeCount"]))
        return Resp(502 if len(asked) < 3 else 200)
    feed = schwab.SchwabFeed.__new__(schwab.SchwabFeed)
    feed._client = NS(option_chains=chains)
    assert feed.get_option_chain("SPY") == {"ok": 1}
    assert asked == [(45, 80), (21, 60), (8, 40)]
