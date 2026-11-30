"""Watch relay (scanner/watch.py): leases, subscription planning, ticks. No network."""
from __future__ import annotations

import sys
import threading
import types

from fastapi.testclient import TestClient

from scanner.watch import (ANSWER_SECONDS, FIRST_REQUEST_ID, GAP_SECONDS, MAX_SYMBOLS, STALE_SECONDS, TICKS_KEPT,
                           WatchRelay)


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def relay():
    c = Clock()
    r = WatchRelay(clock=c, mono=c)
    r.attached = True
    return r, c


def quote(sym, **f):
    return {"data": [{"service": "LEVELONE_EQUITIES", "content": [{"key": sym, **f}]}]}


def answer(rid, code=0, msg="command succeeded", command="ADD"):
    return {"response": [{"service": "LEVELONE_EQUITIES", "requestid": str(rid), "command": command,
                          "content": {"code": code, "msg": msg}}]}


LOGIN = {"response": [{"service": "ADMIN", "command": "LOGIN", "requestid": "0", "content": {"code": 0}}]}


def live(r, sym):
    """Lease, plan and acknowledge one symbol; returns the ADD's request id."""
    r.lease([sym])
    (command, rid, syms), = r.plan(set())
    assert (command, syms) == ("ADD", [sym])
    r.on_message(answer(rid))
    return rid


def status(r, sym):
    return r.ticks([sym])["symbols"][sym]["status"]


def test_lease_validates_caps_and_expires():
    r, c = relay()
    out = r.lease(["mu", "MU", "BRK.B", "bad symbol", "/ESZ26", "SPY  261120C00500000"])
    assert set(out["watching"]) == {"MU", "BRK.B"}
    assert len(out["refused"]) == 3
    out = r.lease([f"S{chr(65 + i)}" for i in range(MAX_SYMBOLS)])
    assert len(out["watching"]) == MAX_SYMBOLS and len(out["refused"]) == 2
    c.t += 61
    assert r.lease([])["watching"] == {}


def test_ttl_is_bounded():
    r, c = relay()
    r.lease(["MU"], ttl=10_000)
    c.t += 181
    assert status(r, "MU") == "not_watched"
    assert r.lease(["MU"], ttl="x")["lease_seconds"] == 60


def test_pending_until_schwab_acknowledges_and_no_ticks_before():
    r, _ = relay()
    r.lease(["MU"])
    (command, rid, syms), = r.plan(set())
    assert (command, syms) == ("ADD", ["MU"]) and rid >= FIRST_REQUEST_ID
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000, "9": 100}))     # the first quote beats the answer
    got = r.ticks(["MU"])["symbols"]["MU"]
    assert got["status"] == "pending" and got["ticks"] == [] and got["last"] is None
    assert r.plan(set()) == []                              # not asked twice
    r.on_message(answer(rid))
    r.on_message(quote("MU", **{"8": 5200}))                # only the volume moved: the kept price is used
    got = r.ticks(["MU"])["symbols"]["MU"]
    assert got["status"] == "live" and got["last"] == 100.0
    assert [(t["p"], t["v"], t.get("snap")) for t in got["ticks"]] == [(100.0, 5200.0, True)]


def test_rejected_add_is_reported_shows_nothing_and_is_not_retried():
    r, c = relay()
    r.lease(["MU"])
    (_, rid, _), = r.plan(set())
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000}))
    r.on_message(answer(rid, 19, "You have reached the maximum number of symbols allowed."))
    got = r.ticks(["MU"])["symbols"]["MU"]
    assert got["status"] == "rejected" and "maximum" in got["reason"] and got["ticks"] == []
    assert r.plan(set()) == [] and "MU" not in r.relay_only
    c.t += 61                                               # the lease runs out: nothing to unsubscribe
    assert r.plan(set()) == []
    r.lease(["MU"])                                         # a new lease tries again
    assert [x[0] for x in r.plan(set())] == ["ADD"]


def test_an_answer_for_another_request_changes_nothing():
    r, _ = relay()
    r.lease(["MU"])
    (_, rid, _), = r.plan(set())
    r.on_message(answer(rid + 50))
    r.on_message(answer("x"))
    r.on_message({"response": [{"service": "CHART_EQUITY", "requestid": str(rid), "content": {"code": 0}}]})
    assert status(r, "MU") == "pending"


def test_an_unanswered_add_is_taken_back_then_asked_again():
    r, c = relay()
    r.lease(["MU"], ttl=180)
    (_, rid1, _), = r.plan(set())
    c.t += ANSWER_SECONDS - 1
    assert r.plan(set()) == []
    c.t += 2
    (command, rid2, _), = r.plan(set())                     # it may have gone through: take it back first
    assert command == "UNSUBS" and "MU" in r.relay_only
    r.on_message(answer(rid1))                              # the late yes to the old ADD proves nothing now
    assert status(r, "MU") == "pending"
    r.on_message(answer(rid2, command="UNSUBS"))
    (command, rid3, _), = r.plan(set())
    assert command == "ADD"
    r.on_message(answer(rid3))
    r.on_message(quote("MU", **{"3": 1.0, "8": 1}))
    assert status(r, "MU") == "live"


def test_an_unanswered_add_whose_lease_ran_out_is_still_unsubscribed():
    r, c = relay()
    r.lease(["MU"], ttl=5)
    r.plan(set())
    c.t += ANSWER_SECONDS + 1                               # no answer, and the lease is gone
    (command, rid, syms), = r.plan(set())
    assert (command, syms) == ("UNSUBS", ["MU"]) and r.relay_only == {"MU"}
    r.on_message(answer(rid, command="UNSUBS"))
    assert r.relay_only == frozenset() and r.plan(set()) == []


def test_renewing_during_an_unanswered_unsubscribe_never_reads_live():
    r, c = relay()
    live(r, "MU")
    c.t += 61
    (_, rid1, _), = r.plan(set())                           # UNSUBS; Schwab does it but the answer is lost
    r.lease(["MU"], ttl=180)
    c.t += ANSWER_SECONDS + 1
    r.on_message({"notify": [{"heartbeat": "1"}]})
    (command, rid2, _), = r.plan(set())
    assert command == "UNSUBS" and status(r, "MU") == "pending"
    r.on_message(answer(rid2, command="UNSUBS"))
    (command, rid3, _), = r.plan(set())
    assert command == "ADD" and status(r, "MU") == "pending"
    r.on_message(answer(rid3))
    assert status(r, "MU") == "live"


def test_a_tapped_symbol_that_moves_to_polling_gets_a_fresh_baseline():
    r, _ = relay()
    r.lease(["MU"])
    r.plan({"MU"})
    r.on_message(quote("MU", **{"3": 50.0, "8": 1000}))
    seen = r.ticks(["MU"])["seq"]
    (command, rid, _), = r.plan(set())                      # the scanner stopped streaming it
    assert command == "ADD" and status(r, "MU") == "pending"
    r.on_message(answer(rid))
    r.on_message(quote("MU", **{"8": 9000}))                # no price yet in this subscription: nothing shown
    r.on_message(quote("MU", **{"3": 51.0}))
    t = r.ticks(["MU"], after=seen)["symbols"]["MU"]["ticks"]
    assert [(x["p"], x["v"], x.get("snap")) for x in t] == [(51.0, 9000.0, True)]


def test_a_symbol_the_scanner_already_streams_is_tapped_never_unsubscribed():
    r, c = relay()
    r.lease(["MU"])
    assert r.plan({"MU"}) == []
    r.on_message({"notify": [{"heartbeat": "1"}]})
    assert status(r, "MU") == "pending"                     # no quote for it yet on this connection
    r.on_message(quote("MU", **{"3": 50.0, "8": 10}))
    assert status(r, "MU") == "live" and "MU" not in r.relay_only
    r.on_message(LOGIN)                                     # a reconnect: not live until it quotes again
    assert status(r, "MU") == "pending"
    r.on_message(quote("MU", **{"3": 50.5, "8": 20}))
    assert status(r, "MU") == "live"
    c.t += 61
    assert r.plan({"MU"}) == []                             # expired: still no UNSUBS


def test_an_expired_lease_unsubscribes_only_what_the_relay_added():
    r, c = relay()
    live(r, "MU")
    assert r.relay_only == {"MU"}
    c.t += 61
    (command, rid, syms), = r.plan(set())
    assert (command, syms) == ("UNSUBS", ["MU"])
    assert r.plan(set()) == [] and r.relay_only == {"MU"}  # still streaming until Schwab confirms
    r.on_message(answer(rid, command="UNSUBS"))
    assert r.relay_only == frozenset() and r.plan(set()) == []


def test_a_failed_or_unanswered_unsubscribe_is_asked_again():
    r, c = relay()
    live(r, "MU")
    c.t += 61
    (_, rid, _), = r.plan(set())
    r.on_message(answer(rid, 3, "failed", command="UNSUBS"))
    assert r.plan(set()) == []                              # not hammered
    c.t += ANSWER_SECONDS + 1
    (command, rid2, _), = r.plan(set())
    assert command == "UNSUBS" and r.relay_only == {"MU"}
    c.t += ANSWER_SECONDS + 1                               # no answer at all this time
    assert [x[0] for x in r.plan(set())] == ["UNSUBS"]


def test_renewing_right_after_expiry_reuses_the_subscription():
    r, c = relay()
    live(r, "MU")
    c.t += 61
    r.lease(["MU"])                                         # before the feed's next sync
    assert r.plan(set()) == []
    r.on_message({"notify": [{"heartbeat": "1"}]})          # the stream is alive
    assert status(r, "MU") == "live"
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000}))
    assert len(r.ticks(["MU"])["symbols"]["MU"]["ticks"]) == 1


def test_a_lease_renewed_while_unsubscribing_is_added_again_afterwards():
    r, c = relay()
    live(r, "MU")
    c.t += 61
    (_, rid, _), = r.plan(set())
    r.lease(["MU"])
    assert r.plan(set()) == [] and status(r, "MU") == "pending"
    r.on_message(answer(rid, command="UNSUBS"))
    assert [x[0] for x in r.plan(set())] == ["ADD"]


def test_ticks_merge_partial_updates_and_page_by_seq():
    r, c = relay()
    live(r, "MU")
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000, "9": 200}))
    c.t += 0.5
    r.on_message(quote("MU", **{"8": 5300}))                # only the volume moved
    r.on_message(quote("MU", **{"10": 101.0}))              # only the day high: no tick
    out = r.ticks(["MU"])
    t = out["symbols"]["MU"]["ticks"]
    assert [(x["p"], x["s"], x["v"]) for x in t] == [(100.0, 200.0, 5000.0), (100.0, 200.0, 5300.0)]
    assert t[0]["snap"] is True and "snap" not in t[1] and t[1]["t"] - t[0]["t"] == 500
    assert r.ticks(["MU"], after=t[0]["seq"])["symbols"]["MU"]["ticks"] == [t[1]]
    assert r.ticks(["MU"], after=out["seq"])["symbols"]["MU"]["ticks"] == []


def test_bad_numbers_never_become_ticks():
    r, _ = relay()
    live(r, "MU")
    r.on_message(quote("MU", **{"3": "NaN", "8": None, "9": "x"}))
    r.on_message(quote("MU", **{"8": 100}))                 # no price known yet
    r.on_message("not a dict")
    assert r.ticks(["MU"])["symbols"]["MU"]["ticks"] == []


def test_a_gap_forgets_old_fields_and_ticks_are_baselines_until_volume_is_known():
    r, c = relay()
    live(r, "MU")
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000}))
    e0 = r.ticks(["MU"])["epoch"]
    c.t += GAP_SECONDS + 1
    r.on_message(quote("MU", **{"3": 101.0}))               # price only: the old volume must not ride along
    r.on_message(quote("MU", **{"8": 9000}))                # the first volume after the gap
    r.on_message(quote("MU", **{"8": 9100}))
    out = r.ticks(["MU"])
    t = out["symbols"]["MU"]["ticks"]
    assert out["epoch"] == e0 + 1 and out["symbols"]["MU"]["dropped"] is True    # the unread pre-gap tick is gone
    assert [(x["p"], x["v"], x.get("snap", False)) for x in t] == [
        (101.0, None, True), (101.0, 9000.0, True), (101.0, 9100.0, False)]


def test_a_silent_stream_is_stale_not_live():
    r, c = relay()
    live(r, "MU")
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000}))
    c.t += STALE_SECONDS + 1
    r.lease(["MU"])
    got = r.ticks(["MU"])
    assert got["symbols"]["MU"]["status"] == "stale" and got["symbols"]["MU"]["ticks"] == []
    assert got["stream_age_s"] > STALE_SECONDS


def test_a_new_login_drops_the_relays_subscriptions_and_asks_again():
    r, _ = relay()
    live(r, "MU")
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000}))
    e0 = r.ticks(["MU"])["epoch"]
    r.on_message(LOGIN)                                     # a reconnect: Schwab forgot the relay's ADD
    assert status(r, "MU") == "pending" and r.relay_only == frozenset()
    assert r.ticks(["MU"])["epoch"] == e0 + 1
    (command, rid, _), = r.plan(set())
    assert command == "ADD"
    r.on_message(answer(rid))
    r.on_message(quote("MU", **{"8": 7000}))                # nothing from before the login is reused
    assert r.ticks(["MU"], after=0)["symbols"]["MU"]["ticks"] == []
    r.on_message(quote("MU", **{"3": 102.0}))
    t = r.ticks(["MU"])["symbols"]["MU"]["ticks"]
    assert [(x["p"], x["v"], x.get("snap")) for x in t] == [(102.0, 7000.0, True)]


def test_an_add_sent_just_after_a_login_is_owned_when_schwab_confirms_it():
    r, c = relay()
    r.lease(["MU"], ttl=5)
    (_, rid, _), = r.plan(set())                            # planned ...
    r.on_message(LOGIN)                                     # ... the stream reconnects before it is sent
    assert r.relay_only == frozenset()
    r.on_message(answer(rid))                               # sent on the new connection, and accepted
    assert r.relay_only == {"MU"}
    c.t += 6                                                # the lease is gone: it must be unsubscribed
    r.on_message({"notify": [{"heartbeat": "1"}]})
    assert [(x[0], x[2]) for x in r.plan(set())] == [("UNSUBS", ["MU"])]


def test_an_answer_with_the_wrong_command_is_not_taken():
    r, _ = relay()
    r.lease(["MU"])
    (_, rid, _), = r.plan(set())
    r.on_message(answer(rid, command="UNSUBS"))
    assert status(r, "MU") == "pending"
    r.on_message(answer(rid))
    assert status(r, "MU") == "live"


def test_overflow_is_reported_as_dropped():
    r, _ = relay()
    live(r, "MU")
    for i in range(TICKS_KEPT + 5):
        r.on_message(quote("MU", **{"3": 100.0 + i, "8": i}))
    got = r.ticks(["MU"], after=0)["symbols"]["MU"]
    assert got["dropped"] is True and len(got["ticks"]) == 2000
    newest = r.ticks(["MU"])["seq"]
    assert r.ticks(["MU"], after=newest - 3)["symbols"]["MU"]["dropped"] is False


def test_detach_makes_everything_pending_and_resubscribes_on_the_next_stream():
    r, _ = relay()
    live(r, "MU")
    r.detach()
    assert r.ticks(["MU"])["available"] is False and status(r, "MU") == "pending"
    r.attached = True
    assert [x[0] for x in r.plan(set())] == ["ADD"]


# ── the feed sends what the relay plans ───────────────────────────────────────

def test_feed_sends_unrecorded_requests_with_the_scanners_fields_and_shields_its_bars(monkeypatch):
    from scanner.data.schwab import SchwabFeed
    sent: list = []

    class FakeStream:
        receiver = None

        def __init__(self, client):
            pass

        def start(self, receiver, daemon=True):
            FakeStream.receiver = receiver

        def chart_equity(self, keys, fields):
            return {"service": "CHART_EQUITY", "keys": list(keys)}

        def level_one_equities(self, keys, fields, command="ADD"):
            return {"service": "LEVELONE_EQUITIES", "command": command, "requestid": 1,
                    "keys": list(keys), "fields": fields}

        def send(self, req, record=True):
            sent.append({**req, "record": record})

        def stop(self):
            pass

    monkeypatch.setitem(sys.modules, "schwabdev", types.SimpleNamespace(Stream=FakeStream))
    monkeypatch.setenv("SCHWAB_SYNTHETIC_BARS", "1")
    feed = SchwabFeed.__new__(SchwabFeed)
    feed._client = None
    feed._stream = None
    feed.streamed_symbols, feed.unstreamed_symbols = [], []
    feed.quote_streamed_symbols, feed.polled_symbols, feed.quote_bars = [], [], None
    c = Clock()
    feed.watch = WatchRelay(clock=c, mono=c)
    seen_by_builder: list = []

    class Stop:
        """Lets the watch loop run a fixed number of turns, with a hook before each."""
        def __init__(self, turns):
            self.turns, self.n = turns, 0

        def clear(self):
            pass

        def set(self):
            pass

        def is_set(self):
            return True                                    # the poll thread ends at once

        def wait(self, _t):
            if threading.current_thread() is not threading.main_thread():
                return True                                # the flush thread ends at once
            if self.n < len(self.turns):
                self.turns[self.n]()
            self.n += 1
            return self.n > len(self.turns)

    def lease():
        feed.watch.lease(["TSLA", "QZZB"])                 # QZZB is on the scanner's own quote stream
        orig = feed.quote_bars.on_quote
        feed.quote_bars.on_quote = lambda sym, **kw: (seen_by_builder.append(sym), orig(sym, **kw))[1]

    def ack():
        rid = [r for r in sent if r.get("keys") == ["TSLA"]][-1]["requestid"]
        FakeStream.receiver('{"response":[{"service":"LEVELONE_EQUITIES","requestid":"%d","content":{"code":0}}]}'
                            % rid)

    def tick():
        FakeStream.receiver('{"data":[{"service":"LEVELONE_EQUITIES","content":'
                            '[{"key":"TSLA","3":250.5,"8":1000,"9":100},{"key":"QZZB","3":10.0,"8":50}]}]}')
        got = feed.watch.ticks(["TSLA", "QZZB"])["symbols"]
        assert got["TSLA"]["status"] == "live" and len(got["TSLA"]["ticks"]) == 1
        assert got["QZZB"]["status"] == "live" and len(got["QZZB"]["ticks"]) == 1
        FakeStream.receiver("not json")                    # ignored, nothing raised

    def lapse():
        c.t += 61

    feed._stop_evt = Stop([lease, ack, tick, lapse])
    universe = [f"Q{a}{b}{d}" for a in "XYZ" for b in "ABCDEFGHIJKLMNOPQRSTUVWXYZ" for d in "ABCDEF"]
    assert universe.index("QZZB") >= 300                   # past the real-bar tier: on streamed quotes
    feed.subscribe_minute_bars(universe, lambda bar: None)

    watch_reqs = [r for r in sent if r.get("service") == "LEVELONE_EQUITIES" and r["keys"] == ["TSLA"]]
    assert [(r["command"], r["fields"], r["record"]) for r in watch_reqs] == [
        ("ADD", SchwabFeed.QUOTE_FIELDS, False), ("UNSUBS", SchwabFeed.QUOTE_FIELDS, False)]
    assert all(r["requestid"] >= FIRST_REQUEST_ID for r in watch_reqs)
    assert not any("QZZB" in r["keys"] and (r.get("command") == "UNSUBS" or not r["record"]) for r in sent)
    assert seen_by_builder == ["QZZB"]                     # TSLA's relay-only quotes never reach the bars
    # ... whatever the relay believes: only the scanner's own quote symbols build bars.
    got = []
    builder = types.SimpleNamespace(on_quote=lambda sym, **kw: got.append(sym))
    SchwabFeed.handle_quotes({"data": [{"service": "LEVELONE_EQUITIES", "content": [
        {"key": "TSLA", "3": 1.0}, {"key": "QZZB", "3": 1.0}]}]}, builder, frozenset({"QZZB"}))
    assert got == ["QZZB"]
    assert feed.watch.attached is False                    # the stream ended


def test_watch_reserve_can_be_given_back(monkeypatch):
    from tests.test_schwab_provider import _fake_feed
    monkeypatch.setenv("SCHWAB_WATCH_RESERVE", "0")
    sent: list = []
    feed, _ = _fake_feed(monkeypatch, sent)
    feed.subscribe_minute_bars([f"S{i}" for i in range(4000)], lambda bar: None)
    assert len(feed.quote_streamed_symbols) == 3000 and len(feed.polled_symbols) == 700


# ── routes ────────────────────────────────────────────────────────────────────

def _client(feed):
    from scanner.api import AppState, create_app
    from tests.test_api_v2 import FakeScanner, _states
    return TestClient(create_app(AppState(scanner=FakeScanner(_states()), feed=feed)))  # type: ignore[arg-type]


def test_routes_lease_and_read():
    r, _ = relay()
    c = _client(types.SimpleNamespace(watch=r))
    out = c.post("/api/v2/watch", json={"symbols": ["MU"], "ttl": 30}).json()
    assert out["watching"] == {"MU": "pending"} and out["available"] is True
    (_, rid, _), = r.plan(set())
    r.on_message(answer(rid))
    r.on_message(quote("MU", **{"3": 100.0, "8": 5000}))
    got = c.get("/api/v2/watch/ticks", params={"symbols": "MU,XX", "after": 0}).json()
    assert got["symbols"]["MU"]["status"] == "live" and len(got["symbols"]["MU"]["ticks"]) == 1
    assert got["symbols"]["XX"]["status"] == "not_watched"
    assert c.post("/api/v2/watch", json={"symbols": "MU"}).status_code == 400


def test_routes_without_a_quote_stream_say_unavailable():
    c = _client(types.SimpleNamespace())
    assert c.post("/api/v2/watch", json={"symbols": ["MU"]}).json()["available"] is False
    assert c.get("/api/v2/watch/ticks", params={"symbols": "MU"}).json() == {"available": False, "symbols": {}}
