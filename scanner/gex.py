"""Dealer gamma exposure (GEX) from the broker's option chains.

What is measured: for every listed contract out to MAX_DAYS,

    gamma x open interest x 100 x spot^2 x 0.01      calls +, puts -

which is the dollar amount of stock dealers would have to trade for a 1% move
if they are long the calls and short the puts. That sign convention is the
usual assumption, not a fact: nobody publishes who holds which side.

From it:
    call wall    the strike with the largest positive net GEX
    put wall     the strike with the largest negative net GEX
    flip         the price where total GEX changes sign, found by recomputing
                 every contract's gamma (Black-Scholes, from its own implied
                 volatility) over a grid of prices around the current one

Open interest is published once a day, before the open, so during the session
the levels move only with price, volatility and time.

`GexService` fetches only what an open GEX window asks for: the stock on
screen first, then the watchlist at the bottom of the window. With no window
open its thread sleeps and sends nothing. Every request goes through the feed's
shared rate limiter.
"""
from __future__ import annotations

import logging
import math
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any, Callable, Iterable, Optional
from zoneinfo import ZoneInfo

import numpy as np

log = logging.getLogger(__name__)

_ET = ZoneInfo("America/New_York")

MAX_DAYS = 45                  # expirations used
GRID_HALF = 0.20               # flip search: +/- this share of spot
GRID_N = 321
MIN_T = 1.0 / (365 * 24)       # an hour: gamma of an expiring option blows up at zero
MIN_CONTRACTS = 20             # fewer live contracts than this and the levels are noise
MIN_GROSS = 2_000_000.0        # gross $ GEX per 1% below which nothing is worth hedging

# Funds whose own options hardly trade, and the big fund on the same index whose
# options do. Levels are scaled by the ratio of the two prices.
PROXY = {"QQQM": "QQQ", "VOO": "SPY", "IVV": "SPY", "SPLG": "SPY"}

# Refresh ages in seconds.
AGE_VIEWED = 60
AGE_LISTED = 300
AGE_THIN = 1800                # a stock with too few options rarely gets more
AGE_CLOSED = 6 * 3600          # outside market hours nothing changes until the next open
RETRY = 300                    # after a failure
ASKED_TTL = 90                 # a window that stopped asking has been closed


def _num(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


@dataclass
class Chain:
    """The contracts that count, as arrays."""
    spot: float
    k: np.ndarray            # strike
    t: np.ndarray            # years to expiry
    iv: np.ndarray           # 0.35 = 35%
    w: np.ndarray            # open interest x shares per contract, puts negative

    @property
    def n(self) -> int:
        return int(self.k.size)


def _iv(c: dict) -> Optional[float]:
    v = _num(c.get("volatility"))           # Schwab: percent, -999 when it has none
    return v / 100.0 if v is not None and 1.0 <= v <= 500.0 else None


def parse_chain(payload: dict, now: Optional[datetime] = None) -> Optional[Chain]:
    """Schwab /chains JSON -> Chain, or None when there is nothing usable."""
    now = (now or datetime.now(_ET)).astimezone(_ET)
    payload = payload or {}
    under = payload.get("underlying") or {}
    spot = (_num(payload.get("underlyingPrice")) or _num(under.get("mark"))
            or _num(under.get("last")) or _num(under.get("close")))
    if not spot or spot <= 0:
        return None
    k: list[float] = []
    t: list[float] = []
    iv: list[float] = []
    w: list[float] = []
    sides = {+1: payload.get("callExpDateMap") or {}, -1: payload.get("putExpDateMap") or {}}
    for exp in sorted(set(sides[1]) | set(sides[-1])):
        try:
            day = date.fromisoformat(exp.split(":", 1)[0])
        except ValueError:
            continue
        close = datetime(day.year, day.month, day.day, 16, 0, tzinfo=_ET)
        left = (close - now).total_seconds() / (365 * 86400)
        if left <= 0:
            continue
        left = max(left, MIN_T)
        rows: list[tuple[float, float, Optional[float]]] = []
        for sign, side in sides.items():
            for contracts in (side.get(exp) or {}).values():
                for c in contracts or ():
                    strike, oi = _num(c.get("strikePrice")), _num(c.get("openInterest"))
                    if not strike or strike <= 0:
                        continue
                    mult = _num(c.get("multiplier")) or 100.0
                    if c.get("nonStandard") or mult != 100.0:
                        continue                # adjusted contracts do not map to 100 shares here
                    rows.append((strike, sign * max(oi or 0.0, 0.0) * mult, _iv(c)))
        # A contract without a volatility takes the nearest strike's on the same day.
        known = [(s, v) for s, _, v in rows if v is not None]
        for strike, weight, vol in rows:
            if weight == 0:
                continue
            if vol is None:
                if not known:
                    continue
                vol = min(known, key=lambda x: abs(x[0] - strike))[1]
            k.append(strike), t.append(left), iv.append(vol), w.append(weight)
    if not k:
        return None
    return Chain(spot, np.array(k), np.array(t), np.array(iv), np.array(w))


def contract_gex(ch: Chain, price: float) -> np.ndarray:
    """Signed $ GEX per 1% move of every contract with the stock at `price`."""
    vt = ch.iv * np.sqrt(ch.t)
    d1 = np.log(price / ch.k) / vt + 0.5 * vt
    gamma = np.exp(-0.5 * d1 * d1) / (math.sqrt(2 * math.pi) * price * vt)
    return gamma * ch.w * price * price * 0.01


@dataclass
class Levels:
    """One finished calculation. Prices are in the symbol's own terms (proxy scaled)."""
    symbol: str
    source: str                           # the symbol whose options were used
    ratio: float                          # symbol price / source price
    chain: Optional[Chain]
    fetched: float                        # wall clock
    ok: bool
    note: str = ""
    grid: Optional[np.ndarray] = None
    total: Optional[np.ndarray] = None
    strikes: Optional[list[tuple[float, float]]] = None
    call_wall: Optional[float] = None
    put_wall: Optional[float] = None

    def view(self, price: Optional[float]) -> dict:
        """The levels as of now, at the live price."""
        out = {"symbol": self.symbol, "source": self.source, "as_of": self.fetched,
               "ok": self.ok, "note": self.note, "price": price,
               "net": None, "regime": None, "flip": None, "call_wall": None, "put_wall": None}
        if not self.ok or self.chain is None:
            return out
        p = (price / self.ratio) if price else self.chain.spot
        p = float(np.clip(p, self.grid[0], self.grid[-1]))
        net = float(np.interp(p, self.grid, self.total))
        pos = net >= 0
        flip = self._flip(p, pos)
        r = self.ratio
        out.update(price=price or self.chain.spot * r, net=net, regime="pos" if pos else "neg",
                   flip=None if flip is None else flip * r,
                   call_wall=None if self.call_wall is None else self.call_wall * r,
                   put_wall=None if self.put_wall is None else self.put_wall * r)
        return out

    def _flip(self, p: float, pos: bool) -> Optional[float]:
        """The edge of the zone price is in: positive gamma starts at the nearest
        zero below, negative gamma ends at the nearest zero above."""
        g, y = self.grid, self.total
        i = np.nonzero((y[:-1] < 0) & (y[1:] >= 0))[0]
        if not i.size:
            return None
        x = g[i] - y[i] * (g[i + 1] - g[i]) / (y[i + 1] - y[i])
        side = x[x <= p] if pos else x[x >= p]
        if not side.size:
            return None
        return float(side.max() if pos else side.min())


def compute(symbol: str, source: str, chain: Optional[Chain], ratio: float = 1.0,
            fetched: Optional[float] = None) -> Levels:
    fetched = time.time() if fetched is None else fetched
    if chain is None or chain.n < MIN_CONTRACTS:
        return Levels(symbol, source, ratio, None, fetched, False, "too few options")
    each = contract_gex(chain, chain.spot)
    if float(np.abs(each).sum()) < MIN_GROSS:
        return Levels(symbol, source, ratio, None, fetched, False, "too few options")
    ks, inv = np.unique(chain.k, return_inverse=True)
    by = np.zeros(ks.size)
    np.add.at(by, inv, each)
    grid = np.linspace(chain.spot * (1 - GRID_HALF), chain.spot * (1 + GRID_HALF), GRID_N)
    total = np.array([contract_gex(chain, float(x)).sum() for x in grid])
    return Levels(symbol, source, ratio, chain, fetched, True, "", grid, total,
                  [(float(a), float(b)) for a, b in zip(ks, by)],
                  float(ks[by.argmax()]) if by.max() > 0 else None,
                  float(ks[by.argmin()]) if by.min() < 0 else None)


def _session(now: datetime) -> str:
    """'open' (9:00-16:15 ET on a weekday) or 'closed'. No holiday calendar."""
    m = now.hour * 60 + now.minute
    return "open" if now.weekday() < 5 and 9 * 60 <= m < 16 * 60 + 15 else "closed"


class GexService:
    def __init__(self, fetch: Optional[Callable[..., dict]],
                 price_of: Callable[[str], Optional[float]],
                 clock: Callable[[], float] = time.time) -> None:
        self._fetch = fetch
        self._price_of = price_of
        self._clock = clock
        self._lock = threading.Lock()
        self._levels: dict[str, Levels] = {}
        self._tried: dict[str, float] = {}        # last attempt that failed
        self._viewed: dict[str, float] = {}       # symbol -> last time a window asked
        self._listed: dict[str, float] = {}       # same, for the watchlist tiles
        self._wake = threading.Event()
        self._stop = threading.Event()
        self.last_error: Optional[str] = None
        self._fails = 0                           # failures in a row

    @property
    def available(self) -> bool:
        return self._fetch is not None

    # ── what is wanted ───────────────────────────────────────────────────────

    def want_view(self, sym: str) -> None:
        self._want(self._viewed, [sym])

    def want_list(self, syms: Iterable[str]) -> None:
        self._want(self._listed, syms)

    def _want(self, asked: dict[str, float], syms: Iterable[str]) -> None:
        syms = list(syms)
        with self._lock:
            now = self._clock()
            new = [s for s in syms if s not in asked]
            asked.update(dict.fromkeys(syms, now))
        if new:
            self._wake.set()

    def next_symbol(self) -> Optional[str]:
        """The most overdue symbol on screen, else the most overdue watchlist one."""
        now = self._clock()
        is_open = _session(datetime.fromtimestamp(now, _ET)) == "open"
        with self._lock:
            for asked in (self._viewed, self._listed):
                for s in [s for s, t in asked.items() if now - t >= ASKED_TTL]:
                    del asked[s]
            tiers = [(list(self._viewed), AGE_VIEWED), (list(self._listed), AGE_LISTED)]
        for syms, age in tiers:
            best, best_age = None, 0.0
            for s in syms:
                if now - self._tried.get(s, 0.0) < RETRY:
                    continue
                have = self._levels.get(s)
                if have is None:
                    return s
                old = now - have.fetched
                limit = age if have.ok else max(age, AGE_THIN)
                if not is_open:
                    limit = AGE_CLOSED
                if old >= limit and old > best_age:
                    best, best_age = s, old
            if best is not None:
                return best
        return None

    # ── fetching ─────────────────────────────────────────────────────────────

    def update(self, sym: str) -> Optional[Levels]:
        """Fetch and compute one symbol now. Never raises."""
        source = PROXY.get(sym, sym)
        try:
            now = self._clock()
            chain = parse_chain(self._fetch(source, MAX_DAYS), datetime.fromtimestamp(now, _ET))
            ratio = 1.0
            if source != sym and chain is not None:
                own = self._price_of(sym)
                if not own:
                    raise RuntimeError(f"no price for {sym} yet")
                ratio = own / chain.spot
            lv = compute(sym, source, chain, ratio, now)
        except Exception as exc:
            self._tried[sym] = self._clock()
            self.last_error = f"{sym}: {exc}"
            self._fails += 1
            # Say it for the first few, then stop filling the console.
            log.log(logging.WARNING if self._fails <= 3 else logging.DEBUG, "GEX for %s failed: %s", sym, exc)
            return None
        self._fails = 0
        self._tried.pop(sym, None)
        self._levels[sym] = lv
        return lv

    def run(self) -> None:
        while not self._stop.is_set():
            sym = self.next_symbol()
            if sym is None:
                self._wake.wait(2.0)
                self._wake.clear()
                continue
            # Options data refused or down: ease off instead of asking for every stock.
            if self.update(sym) is None and self._stop.wait(self.pause()):
                return

    def pause(self) -> float:
        return min(60.0, 2.0 ** min(self._fails, 6))

    def start(self) -> None:
        if self.available:
            threading.Thread(target=self.run, daemon=True, name="gex").start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    # ── reading ──────────────────────────────────────────────────────────────

    def summary(self, sym: str) -> dict:
        lv = self._levels.get(sym)
        if lv is not None:
            return lv.view(self._price_of(sym))
        failed = sym in self._tried
        note = "unavailable" if failed or not self.available else "loading"
        return {"symbol": sym, "source": PROXY.get(sym, sym), "as_of": None, "ok": False, "note": note,
                "price": self._price_of(sym), "net": None, "regime": None, "flip": None,
                "call_wall": None, "put_wall": None}

    def detail(self, sym: str) -> dict:
        out = self.summary(sym)
        lv = self._levels.get(sym)
        out["strikes"] = [{"k": k * lv.ratio, "gex": g} for k, g in lv.strikes] if lv and lv.ok else []
        return out
