"""HOD/LOD tape (5-minute setups): the running tally, its rolling 30 minutes, restart seeding, the hub hook and /api/v2/tally."""
from __future__ import annotations

import json
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import FastAPI
from fastapi.testclient import TestClient

from scanner.api import AppState
from scanner.api_v2 import register_v2_routes
from scanner.feed_hub import FeedHub
from scanner.hodlod_tally import HodLodTally

ET = ZoneInfo("America/New_York")
DAY = "2026-10-16"


def _a(hhmm: str, kind: str = "hod", sym: str = "AAA") -> dict:
    return {"symbol": sym, "timestamp": f"{DAY}T{hhmm}:00-04:00", "trigger": "t", "score": 1,
            "setup": "cs_5min_hod" if kind == "hod" else "cs_lod_lows",
            "direction": "long" if kind == "hod" else "short"}


def _at(hhmm: str) -> datetime:
    h, m = hhmm.split(":")
    return datetime(2026, 10, 16, int(h), int(m), tzinfo=ET)


def test_counts_only_hod_lod_alerts_inside_rth():
    t = HodLodTally()
    assert t.add(_a("09:30")) and t.add(_a("10:00", "lod")) and t.add(_a("15:59"))
    assert not t.add(_a("09:29"))                                   # pre-market
    assert not t.add(_a("16:00"))                                   # after the bell
    assert not t.add({**_a("10:00"), "setup": "cs_vwap_sr"})        # some other setup
    assert not t.add({**_a("10:00"), "setup": "cs_new_hod"})        # the bare new-HOD setup does not count
    assert not t.add({**_a("10:00", "lod"), "setup": "cs_new_lod"})
    assert not t.add({**_a("10:00"), "direction": "short"})         # HOD setup, wrong side
    assert not t.add({"setup": "cs_5min_hod"})                       # junk never raises
    s = t.snapshot(_at("16:30"))
    assert s["day"] == {"hod": 2, "lod": 1, "net": 33.3}


def test_day_starts_at_0930_display_at_0935_and_holds_after_close():
    t = HodLodTally()
    t.add(_a("09:30"))
    assert t.snapshot(_at("09:34"))["phase"] == "pre"
    live = t.snapshot(_at("09:35"))
    assert live["phase"] == "live" and live["day"]["hod"] == 1       # counted from 09:30, not 09:35
    closed = t.snapshot(_at("17:00"))
    assert closed["phase"] == "closed" and closed["day"]["hod"] == 1


def test_window_is_a_true_rolling_30_minutes_not_a_clock_half_hour():
    t = HodLodTally()
    for hhmm in ("10:30", "10:40", "10:55"):
        t.add(_a(hhmm, "lod"))
    t.add(_a("11:05"))
    s = t.snapshot(_at("11:10"))
    assert s["window_min"] == 30
    # at 11:10 the window is (10:40, 11:10]: 10:40 has just dropped out, 10:55 and 11:05 are in
    w = s["window"]
    assert (w["hod"], w["lod"]) == (1, 1)
    # 16 minutes later 10:55 is gone too: it moves continuously, not on the half hour
    w = t.snapshot(_at("11:26"))["window"]
    assert (w["hod"], w["lod"]) == (1, 0)
    assert t.snapshot(_at("11:26"))["day"] == {"hod": 1, "lod": 3, "net": -50.0}


def test_series_is_rolling_window_net_every_five_minutes():
    t = HodLodTally()
    t.add(_a("09:31", "lod")); t.add(_a("09:32", "lod")); t.add(_a("09:33"))
    s = t.snapshot(_at("09:50"))["series"]
    assert [p["t"] for p in s] == ["09:35", "09:40", "09:45", "09:50"]
    assert s[0]["net"] == -33.3 and s[-1]["lod"] == 2


def test_empty_day_has_no_net():
    s = HodLodTally().snapshot(_at("12:00"))
    assert s["day"] == {"hod": 0, "lod": 0, "net": None} and s["window"]["net"] is None


def test_seed_ignores_the_bare_new_hod_lod_setups(tmp_path):
    lines = [_a("10:00"), {**_a("10:01"), "setup": "cs_new_hod"}, {**_a("10:02", "lod"), "setup": "cs_new_lod"}]
    (tmp_path / "y.jsonl").write_text("\n".join(json.dumps(a) for a in lines) + "\n", encoding="utf-8")
    t = HodLodTally()
    assert t.seed_from_file(tmp_path / "y.jsonl") == 1
    assert t.snapshot(_at("12:00"))["day"] == {"hod": 1, "lod": 0, "net": 100.0}


def test_hub_publishes_into_the_tally_and_a_restart_reseeds_from_the_archive(tmp_path):
    hub = FeedHub(store_dir=tmp_path)
    hub.publish(_a("10:00"), "custom"); hub.publish(_a("10:01", "lod"), "custom"); hub.publish(_a("10:02", "lod"), "custom")
    assert hub.tally.snapshot(_at("12:00"))["day"] == {"hod": 1, "lod": 2, "net": -33.3}
    # restart: a new hub has nothing in memory, but reads today's archive file
    t = HodLodTally()
    (tmp_path / "x.jsonl").write_text("\n".join(json.dumps(a) for a in (_a("10:00"), _a("10:01", "lod"))) + "\n", encoding="utf-8")
    assert t.seed_from_file(tmp_path / "x.jsonl") == 2
    assert t.snapshot(_at("12:00"))["day"]["hod"] == 1


def test_tally_endpoint(tmp_path):
    hub = FeedHub(store_dir=tmp_path)
    hub.publish(_a("10:10"), "custom"); hub.publish(_a("10:11", "lod"), "custom")
    hub.publish(_a("09:40"), "custom")                                   # in the day, outside the 30-minute window
    app_state = AppState(scanner=type("S", (), {"_states": {}, "_spy_state": None})(), feed=None, hub=hub)  # type: ignore[arg-type]
    app_state.replay = {"cursor": f"{DAY}T10:30:00-04:00", "date": DAY, "speed": 1}     # pin "now" via the replay cursor
    app = FastAPI()
    register_v2_routes(app, app_state, layouts_dir=tmp_path / "layouts", watchlists_path=tmp_path / "wl.json",
                       fundamentals_path=tmp_path / "fund.json", news_client=None,
                       universe_csv=tmp_path / "nope.csv", sector_csv=tmp_path / "nope2.csv")
    body = TestClient(app).get("/api/v2/tally").json()
    assert body["phase"] == "live" and body["day"] == {"hod": 2, "lod": 1, "net": 33.3}
    assert body["window"] == {"hod": 1, "lod": 1, "net": 0.0} and body["window_min"] == 30 and len(body["series"]) == 12
