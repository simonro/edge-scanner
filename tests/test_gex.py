from __future__ import annotations

from datetime import datetime, timedelta, timezone
from threading import Event, Thread

import pytest

from scanner.gex import calculate, GexCache, _crossings, _modeled_flip, volume_arrows


def chain(now=None):
    now = now or datetime.now(timezone.utc)
    expiry = (now + timedelta(days=7)).date().isoformat()
    def contract(side, strike, gamma, oi=10, **extra):
        return dict(symbol=f"{side}{strike}", putCall=side.upper(), strikePrice=strike,
                    gamma=gamma, openInterest=oi, volatility=25., multiplier=100,
                    nonStandard=False, expirationDate=expiry + "T21:00:00+00:00", **extra)
    return {
        "symbol": "XYZ", "status": "SUCCESS", "isDelayed": False, "underlyingPrice": 100.,
        "assetMainType": "EQUITY", "interestRate": 4., "dividendYield": 1.,
        "callExpDateMap": {expiry + ":7": {"105": [contract("call", 105, .04, 20)],
                                         "100": [contract("call", 100, .01)]}},
        "putExpDateMap": {expiry + ":7": {"95": [contract("put", 95, .04, 30)]}}
    }


def test_signed_exposure_walls_and_expiration_heatmap():
    now = datetime(2026, 12, 29, 17, tzinfo=timezone.utc)
    data = calculate(chain(now), "XYZ", now)
    assert data["available"]
    assert [r["strike"] for r in data["rows"]] == [105, 100, 95]
    assert data["call_wall"] == 105
    assert data["put_wall"] == 95
    assert data["king_node"] == 95
    assert data["net"] == pytest.approx(-3000.)
    for row in data["rows"]:
        assert sum(row["by_expiry"].values()) == pytest.approx(row["net"])
        assert row["net"] == row["call"] + row["put"]
        assert sum(cell["call"] for cell in row["oi_by_expiry"].values()) == row["call_oi"]
        assert sum(cell["put"] for cell in row["oi_by_expiry"].values()) == row["put_oi"]
        assert sum(cell["call"] for cell in row["sides_by_expiry"].values()) == pytest.approx(row["call"])
        assert row["iv_pct"] == pytest.approx(25.)


def test_model_crossing_and_zero_touch():
    assert _crossings([1,2,3], [-1,0,1]) == [2]
    assert _crossings([1,2,3], [1,0,1]) == []
    assert _crossings([1,2,3,4], [-1,0,0,1]) == [2.5]
    assert _crossings([1,2], [1,-1]) == [1.5]
    assert _crossings([1,2], [0,-1]) == []
    # Equal OI put and call at separate strikes have a crossing between them.
    roots = _modeled_flip(100, [(95,.03,.25,-1000),(105,.03,.25,1000)], .04, .01)
    assert len(roots) == 1 and 95 < roots[0] < 105
    assert _modeled_flip(100, [(95,.03,.25,1000)], .04, .01) == []


def test_rejects_delayed_wrong_symbol_empty_and_missing_data():
    for fields in ({"isDelayed": True}, {"symbol": "OTHER"}, {"underlyingPrice": None},
                   {"putExpDateMap": None}, {"assetMainType": "INDEX"},
                   {"callExpDateMap": {}, "putExpDateMap": {}}):
        result = calculate({**chain(), **fields}, "XYZ")
        assert not result["available"] and result["reason"]


def test_missing_iv_preserves_map_but_withholds_flip_and_no_duplicate_count():
    payload = chain()
    values = next(iter(payload["callExpDateMap"].values()))["105"]
    values[0]["volatility"] = -999
    values.append(dict(values[0]))
    data = calculate(payload, "XYZ")
    assert data["available"] and data["contracts"] == 3
    assert data["flip"] is None and data["flip_status"] == "Unavailable"
    assert data["model_missing"] == 1


def test_partial_invalid_contract_remains_visible():
    payload = chain()
    next(iter(payload["putExpDateMap"].values()))["95"][0]["gamma"] = -999
    result = calculate(payload, "XYZ")
    assert result["available"]
    assert result["excluded"] == 1 and result["put_wall"] is None
    assert result["flip_status"] == "Unavailable"


def test_cache_bounds_coalescing_and_failure_redaction():
    clock = [0.]
    cache = GexCache(lambda: clock[0])
    hits = []
    def fetch(s):
        hits.append(s)
        return chain()
    assert cache.get("XYZ", fetch)["available"]
    clock[0] = 10
    assert cache.get("XYZ", fetch)["available"]
    assert hits == ["XYZ"]
    clock[0] = 61
    assert cache.get("XYZ", fetch)["available"]
    assert hits == ["XYZ", "XYZ"]
    assert "busy" in cache.get("OTHER", fetch)["reason"]
    clock[0] = 100
    def failure(s):
        raise RuntimeError("sensitive provider details")
    assert "sensitive" not in cache.get("OTHER", failure)["reason"]
    assert not cache.get("OTHER", fetch)["available"]


def test_concurrent_requests_do_not_open_another_chain():
    cache = GexCache(lambda: 0)
    started, finish = Event(), Event()
    def fetch(s):
        started.set()
        assert finish.wait(2)
        return chain()
    worker = Thread(target=cache.get, args=("XYZ", fetch))
    worker.start()
    try:
        assert started.wait(2)
        assert "busy" in cache.get("XYZ", fetch)["reason"]
    finally:
        finish.set()
        worker.join(2)
    assert not worker.is_alive()
    assert cache.get("XYZ", fetch)["available"]


def test_schwab_adapter_reuses_client_and_limiter(tmp_path, monkeypatch):
    from scanner.data.schwab import SchwabFeed
    calls = []
    class Client:
        def option_chains(self, **kwargs):
            calls.append(kwargs)
            class Response:
                def json(self):
                    return chain()
            return Response()
    feed = SchwabFeed(cache_dir=tmp_path / "daily", intraday_cache_dir=tmp_path / "minute", client=Client())
    limiter = []
    def metered(call):
        limiter.append(True)
        return call()
    monkeypatch.setattr(feed, "_request", metered)
    assert feed.get_gex_chain("XYZ")["symbol"] == "XYZ"
    assert limiter == [True] and len(calls) == 1
    assert calls[0]["symbol"] == "XYZ"
    assert calls[0]["strikeCount"] == 80
    assert (calls[0]["toDate"] - calls[0]["fromDate"]).days == 30


@pytest.mark.parametrize("cv,pv,oi,expected", [
    (21, 10, 100, ["up"]), (10, 21, 100, ["down"]),
    (20, 10, 100, []), (10, 20, 100, []),
    (60, 10, 100, ["up", "up"]), (10, 60, 100, ["down", "down"]),
    (30, 25, 100, ["up"]), (25, 30, 100, ["down"]),
    (30, 20, 100, []), (30, 30, 100, []),
    (1, 0, 100, ["up"]), (0, 1, 100, ["down"]),
    (0, 0, 100, []), (None, 100, 100, []), (100, None, 100, []),
])
def test_volume_arrow_thresholds(cv, pv, oi, expected):
    assert volume_arrows(cv, pv, oi) == expected


def test_volume_arrows_use_same_expiry_and_include_zero_oi_contract():
    payload = chain()
    exp = next(iter(payload["callExpDateMap"]))
    c = payload["callExpDateMap"][exp]["100"][0]
    c["totalVolume"] = 40
    # A zero OI put can still trade today. Preserve its volume without
    # contaminating the signed gamma or OI calculations.
    p = dict(c, symbol="PUT100", putCall="PUT", openInterest=0, totalVolume=8, gamma=-999)
    payload["putExpDateMap"][exp]["100"] = [p]
    row = next(r for r in calculate(payload, "XYZ")["rows"] if r["strike"] == 100)
    cell = row["volume_by_expiry"][exp.split(":")[0]]
    assert cell == {"call": 40., "put": 8., "arrows": ["up", "up"]}
    assert row["call_oi"] == 10 and row["put_oi"] == 0 and row["put"] == 0
    del p["totalVolume"]
    row = next(r for r in calculate(payload, "XYZ")["rows"] if r["strike"] == 100)
    assert row["volume_by_expiry"][exp.split(":")[0]]["arrows"] == []


def test_volume_arrows_withheld_when_gamma_excluded_oi_differs():
    payload = chain()
    exp = next(iter(payload["callExpDateMap"]))
    c = payload["callExpDateMap"][exp]["100"][0]
    c["totalVolume"] = 10
    payload["putExpDateMap"][exp]["100"] = [
        dict(c, symbol="PUT100", putCall="PUT", openInterest=10, totalVolume=100, gamma=-999)]
    row = next(r for r in calculate(payload, "XYZ")["rows"] if r["strike"] == 100)
    assert row["volume_by_expiry"][exp.split(":")[0]]["arrows"] == []
