"""Watch relay: live ticks for a few symbols another local app is holding.

Schwab allows one streamer per user and the scanner owns it. A local client
(Edge Trader) leases up to MAX_SYMBOLS symbols here; the feed adds them to its
Level 1 quote stream and this module keeps their recent ticks for the client to
read from `GET /api/v2/watch/ticks`. Nothing here talks to Schwab: the feed asks
`plan()` what to send and reports back what it sent; Schwab's answers arrive
through `on_message()`.

A tick is one quote update for a watched symbol: receive time, last price, last
trade size, the day's cumulative volume. Schwab bundles trades, so this is not
time and sales; trade volume between two ticks is the difference in `v`.

Two things are kept apart on purpose:
  - a LEASE is what the client wants (it runs out unless renewed);
  - a SUBSCRIPTION is what this relay itself added at Schwab. The feed sends the
    relay's requests WITHOUT recording them in the stream library, so a reconnect
    does not replay them: the relay sees the new login and asks again. Symbols the
    scanner already streams ("tapped") are only listened to and are never
    subscribed or unsubscribed here.

Honesty rules for the client:
  - `status` is "live" only while Schwab has acknowledged the subscription (or the
    scanner streams the symbol itself) AND the stream has spoken in the last
    STALE_SECONDS. "pending", "rejected" and "stale" answers carry no ticks.
  - `epoch` changes on a new connection and after a silence of GAP_SECONDS; ticks
    from two epochs must not be joined into one bar.
  - a tick with `snap` true is a baseline: use its price, never its volume
    difference to the tick before it.
  - `dropped` true means ticks the client never read fell out of the buffer.
"""
from __future__ import annotations

import re
import threading
import time
from collections import deque
from typing import Callable, Iterable, Optional

MAX_SYMBOLS = 10          # leases at one time
LEASE_SECONDS = 60.0      # default lease; the client renews well inside it
LEASE_MAX = 180.0
TICKS_KEPT = 3000         # per symbol
TICKS_PER_READ = 2000
GAP_SECONDS = 5.0         # a silence this long on the whole stream starts a new epoch
STALE_SECONDS = 30.0      # no message of any kind for this long: nothing is "live"
ANSWER_SECONDS = 10.0     # an ADD / UNSUBS with no answer after this long is asked again
FIRST_REQUEST_ID = 900_000   # the relay's own ids, far from the stream library's counter
_SYMBOL = re.compile(r"^[A-Z]{1,5}(?:[./-][A-Z]{1,2})?$")


class _Lease:
    __slots__ = ("expires", "last", "size", "volume", "ticks", "epoch", "has_base", "shown_epoch", "dropped_seq")

    def __init__(self, expires: float) -> None:
        self.expires = expires
        self.last: Optional[float] = None
        self.size: Optional[float] = None
        self.volume: Optional[float] = None
        self.ticks: deque = deque(maxlen=TICKS_KEPT)
        self.epoch = -1                   # the epoch the fields above belong to
        self.has_base = False             # a volume baseline exists in this epoch
        self.shown_epoch = -1             # the epoch of the last tick handed out
        self.dropped_seq = 0              # highest seq that fell out of the buffer

    def forget(self) -> None:
        self.last = self.size = self.volume = None
        self.has_base = False


class _Sub:
    __slots__ = ("state", "request", "at", "reason")

    def __init__(self, state: str, request: Optional[int], at: float) -> None:
        self.state = state                # adding | on | removing | failed
        self.request = request
        self.at = at                      # when the state was entered
        self.reason = ""


class WatchRelay:
    def __init__(self, clock: Callable[[], float] = time.time,
                 mono: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._mono = mono
        self._lock = threading.Lock()
        self._leases: dict[str, _Lease] = {}
        self._subs: dict[str, _Sub] = {}
        self._requests: dict[int, tuple[str, list[str]]] = {}
        self._crossed: dict[int, tuple[str, list[str]]] = {}   # planned before a login, maybe sent after it
        self._tapped: frozenset = frozenset()
        self._next_request = FIRST_REQUEST_ID
        self._seq = 0
        self._epoch = 0
        self._last_msg: Optional[float] = None
        self.attached = False                 # a stream loop is feeding this relay
        # Symbols subscribed at Schwab only because of this relay (for logs and tests;
        # the feed builds bars from its own quote symbols only). Replaced, never mutated.
        self.relay_only: frozenset = frozenset()

    # ── client side ───────────────────────────────────────────────────────────

    def lease(self, symbols: Iterable, ttl: float = LEASE_SECONDS) -> dict:
        """Watch these symbols for `ttl` seconds (renew by calling again). A symbol
        left out of a later call simply runs out. Returns what is watched and what
        was refused, with the reason."""
        try:
            ttl = float(ttl)
        except (TypeError, ValueError):
            ttl = LEASE_SECONDS
        if not (ttl == ttl) or ttl <= 0:
            ttl = LEASE_SECONDS
        ttl = min(ttl, LEASE_MAX)
        refused: dict[str, str] = {}
        wanted: list[str] = []
        for raw in list(symbols or [])[:50]:
            sym = str(raw or "").strip().upper()
            if not _SYMBOL.match(sym):
                refused[str(raw)[:20]] = "not a stock symbol"
            elif sym not in wanted:
                wanted.append(sym)
        now = self._mono()
        with self._lock:
            self._expire(now)
            for sym in wanted:
                w = self._leases.get(sym)
                if w is not None:
                    w.expires = now + ttl
                elif len(self._leases) >= MAX_SYMBOLS:
                    refused[sym] = f"at most {MAX_SYMBOLS} symbols"
                else:
                    self._leases[sym] = _Lease(now + ttl)
            return {"watching": {s: self._status(s, now) for s in self._leases}, "refused": refused,
                    "lease_seconds": ttl, "available": self.attached}

    def ticks(self, symbols: Iterable, after: int = 0) -> dict:
        """Ticks with seq above `after` for the leased symbols asked for."""
        try:
            after = max(0, int(after))
        except (TypeError, ValueError):
            after = 0
        now = self._mono()
        out: dict[str, dict] = {}
        with self._lock:
            self._expire(now)
            for raw in list(symbols or [])[:50]:
                sym = str(raw or "").strip().upper()
                w = self._leases.get(sym)
                if w is None:
                    out[sym] = {"status": "not_watched"}
                    continue
                status = self._status(sym, now)
                sub = self._subs.get(sym)
                row: dict = {"status": status, "reason": (sub.reason or None) if sub else None}
                if status == "live":
                    new = [t for t in w.ticks if t["seq"] > after]
                    row.update(last=w.last, size=w.size, volume=w.volume,
                               dropped=w.dropped_seq > after or len(new) > TICKS_PER_READ,
                               ticks=new[-TICKS_PER_READ:])
                else:
                    row.update(last=None, size=None, volume=None, dropped=False, ticks=[])
                out[sym] = row
            return {"available": self.attached, "seq": self._seq, "epoch": self._epoch,
                    "stream_age_s": None if self._last_msg is None else round(max(0.0, now - self._last_msg), 2),
                    "now_ms": int(self._clock() * 1000), "symbols": out}

    # ── feed side ─────────────────────────────────────────────────────────────

    def plan(self, tapped: Iterable[str]) -> list[tuple[str, int, list[str]]]:
        """What the feed should send now: a list of (command, request id, symbols),
        already noted here as sent. `tapped` are symbols the scanner has on its own
        quote stream: they are never added and NEVER unsubscribed (that would stop
        the scanner's own bars for them)."""
        tapped = frozenset(tapped)
        now = self._mono()
        with self._lock:
            self._tapped = tapped
            self._expire(now)
            # An answer that never came proves nothing either way. An unanswered ADD may
            # have gone through, so it is taken back with an UNSUBS (and added again
            # after that if still wanted); an unanswered or refused UNSUBS is sent
            # again. "on" only ever comes from Schwab's own yes to an ADD.
            drop: list[str] = []
            for sym, sub in list(self._subs.items()):
                wanted = sym in self._leases and sym not in tapped
                if sub.state in ("adding", "removing"):
                    if now - sub.at >= ANSWER_SECONDS:
                        self._requests.pop(sub.request, None)
                        drop.append(sym)
                elif sub.state == "failed":
                    if not wanted:
                        del self._subs[sym]               # nothing is subscribed: just forget it
                elif not wanted:                          # on, and no longer wanted
                    drop.append(sym)
            add = [sym for sym in self._leases if sym not in tapped and sym not in self._subs]
            out: list[tuple[str, int, list[str]]] = []
            for command, syms in (("UNSUBS", sorted(drop)), ("ADD", add)):
                if not syms:
                    continue
                rid = self._next_request
                self._next_request += 1
                self._requests[rid] = (command, syms)
                for sym in syms:
                    if command == "ADD":
                        self._subs[sym] = _Sub("adding", rid, now)
                        self._reset(self._leases[sym])    # a new subscription: a new baseline
                    else:
                        sub = self._subs[sym]
                        sub.state, sub.request, sub.at = "removing", rid, now
                out.append((command, rid, syms))
            self._publish()
            return out

    def on_message(self, msg) -> None:
        """One decoded stream message. Called on the stream's thread: keep it short."""
        if not isinstance(msg, dict):
            return
        now = self._mono()
        with self._lock:
            if self._last_msg is not None and now - self._last_msg > GAP_SECONDS:
                self._new_epoch()
            self._last_msg = now
            for r in msg.get("response") or []:
                if r.get("service") == "ADMIN" and r.get("command") == "LOGIN":
                    self._new_connection()
                elif r.get("service") == "LEVELONE_EQUITIES":
                    self._answer(r, now)
            if not self._leases:
                return
            for block in msg.get("data") or []:
                if block.get("service") != "LEVELONE_EQUITIES":
                    continue
                for c in block.get("content") or []:
                    sym = c.get("key")
                    w = self._leases.get(sym)
                    if w is None:
                        continue
                    sub = self._subs.get(sym)
                    if sym in self._tapped or (sub is not None and sub.state == "on"):
                        self._tick(w, c, emit=True)
                    elif sub is not None and sub.state == "adding":
                        # The first full quote can arrive before the answer: keep its
                        # fields, show nothing until Schwab says yes.
                        self._tick(w, c, emit=False)

    def detach(self) -> None:
        """The stream loop ended: nothing is subscribed or live any more."""
        with self._lock:
            self.attached = False
            self._new_connection()

    # ── internals (lock held) ─────────────────────────────────────────────────

    def _publish(self) -> None:
        self.relay_only = frozenset(s for s, sub in self._subs.items() if sub.state != "failed")

    def _new_connection(self) -> None:
        """A fresh login: Schwab holds none of the relay's subscriptions now (they are
        never replayed by the stream library), and every remembered field is old."""
        # A request planned just before this login may still be sent after it, on the
        # new connection. Its answer is then the only sign the symbol is subscribed.
        self._crossed = dict(list(self._requests.items())[-20:])
        self._subs.clear()
        self._requests.clear()
        self._new_epoch()
        self._publish()

    def _new_epoch(self) -> None:
        """Nothing from before a gap or a reconnect is handed out or carried over."""
        self._epoch += 1
        for w in self._leases.values():
            self._reset(w)

    @staticmethod
    def _reset(w: _Lease) -> None:
        if w.ticks:
            w.dropped_seq = max(w.dropped_seq, w.ticks[-1]["seq"])    # unread ones are gone: say so
            w.ticks.clear()
        w.forget()
        w.shown_epoch = -1

    def _status(self, sym: str, now: float) -> str:
        if not self.attached:
            return "pending"
        sub = self._subs.get(sym)
        if sub is not None and sub.state == "failed":
            return "rejected"
        tapped = sym in self._tapped
        if tapped or (sub is not None and sub.state == "on"):
            if self._last_msg is None or now - self._last_msg > STALE_SECONDS:
                return "stale"
            # The scanner's own subscription is not acknowledged to the relay: a tapped
            # symbol is live only once a quote for it arrived on this connection.
            if tapped and self._leases[sym].epoch != self._epoch:
                return "pending"
            return "live"
        return "pending"

    def _expire(self, now: float) -> None:
        for sym in [s for s, w in self._leases.items() if w.expires <= now]:
            del self._leases[sym]

    def _answer(self, r: dict, now: float) -> None:
        try:
            rid = int(r.get("requestid"))
        except (TypeError, ValueError):
            return
        content = r.get("content") or {}
        ok = content.get("code") == 0
        req = self._requests.pop(rid, None)
        if req is None:
            crossed = self._crossed.pop(rid, None)
            if crossed is not None and crossed[0] == "ADD" and ok and r.get("command") in (None, "ADD"):
                # Sent after the login that made the relay forget it, and Schwab said
                # yes: the symbols ARE subscribed on this connection. Own them, so they
                # are used if still wanted and unsubscribed if not.
                for sym in crossed[1]:
                    sub = self._subs.get(sym)
                    if sub is None or sub.state in ("adding", "failed"):
                        self._subs[sym] = _Sub("on", None, now)
                self._publish()
            return
        command, syms = req
        if r.get("command") not in (None, command):
            self._requests[rid] = req                 # not the answer to this request
            return
        for sym in syms:
            sub = self._subs.get(sym)
            if sub is None or sub.request != rid:
                continue
            sub.request, sub.at = None, now
            if command == "ADD":
                if ok:
                    sub.state = "on"
                else:
                    sub.state = "failed"
                    sub.reason = str(content.get("msg") or f"code {content.get('code')}")[:200]
                    w = self._leases.get(sym)
                    if w is not None:
                        w.forget()
                        w.ticks.clear()
            elif ok:
                del self._subs[sym]
            else:
                sub.state = "removing"                    # refused: sent again after ANSWER_SECONDS
        self._publish()

    def _tick(self, w: _Lease, c: dict, emit: bool) -> None:
        last, size, volume = _num(c.get("3")), _num(c.get("9")), _num(c.get("8"))
        if last is None and size is None and volume is None:
            return                                   # only the day high / low moved
        w.epoch = self._epoch
        if last is not None and last > 0:
            w.last = last
        if size is not None and size >= 0:
            w.size = size
        had_base = w.has_base
        if volume is not None and volume >= 0:
            w.volume = volume
            w.has_base = True
        if not emit or w.last is None:
            return
        self._seq += 1
        tick = {"seq": self._seq, "t": int(self._clock() * 1000), "p": w.last, "s": w.size, "v": w.volume}
        if not had_base or w.shown_epoch != self._epoch:
            tick["snap"] = True                      # a baseline: its volume difference means nothing
        w.shown_epoch = self._epoch
        if len(w.ticks) == w.ticks.maxlen:
            w.dropped_seq = w.ticks[0]["seq"]
        w.ticks.append(tick)


def _num(v) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None
