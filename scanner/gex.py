"""Read-only, demand-driven options map for the Schwab Scanner dashboard.

Modeled zero-gamma methodology inspired by Simon's MIT Edge GEX Lab:
https://github.com/simonro/Edge-GEX-Lab/tree/51873da204a7dc6f9f1665745a196f1c57f83563
The provider-gamma strike map and Black-Scholes-Merton sweep use Schwab inputs.
"""
from __future__ import annotations

import math
import re
import threading
import time
from collections import OrderedDict
from datetime import date, datetime, time as day_time, timezone
from zoneinfo import ZoneInfo

_ET = ZoneInfo("America/New_York")
SYMBOL = re.compile(r"[A-Z][A-Z0-9.\-]{0,11}")
TTL = 60
_MAX_CACHE = 32
_MAX_CONTRACTS = 6000
_MAX_DTE = 30


def _number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        return None
    return float(value)


def _expiry(contract, day):
    # Prefer the actual offset-aware settlement timestamp. A date at midnight
    # isn't a verified cutoff. For later standard equity expiries, 4pm ET is
    # an explicit approximation; don't guess the cutoff for same-day contracts.
    raw = contract.get("expirationDate")
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if dt.tzinfo and dt.astimezone(_ET).date() == day and dt.astimezone(_ET).hour >= 12:
            return dt, False
    except (ValueError, TypeError):
        pass
    return datetime.combine(day, day_time(16), _ET), True


def _crossings(xs, ys):
    """Interpolate across opposite signs, never mistake a zero touch for a flip."""
    roots = []
    last = None
    for i, value in enumerate(ys):
        if value == 0:
            continue
        if last is not None and (ys[last] > 0) != (value > 0):
            if i == last + 1:
                roots.append(xs[last] + (xs[i] - xs[last]) * ys[last] / (ys[last] - value))
            else:
                roots.append((xs[last + 1] + xs[i - 1]) / 2)
        last = i
    return roots


def _modeled_flip(spot, legs, r, q):
    # Freeze chain terms, then reprice gamma across +/-10% of observed spot.
    # Group identical terms to avoid repeatedly pricing offsetting call/put legs.
    groups = {}
    for strike, years, iv, weight in legs:
        key = (strike, years, iv)
        groups[key] = groups.get(key, 0.0) + weight
    terms = []
    for (k, t, v), w in groups.items():
        if w:
            scale = v * math.sqrt(t)
            shift = (r - q + v * v / 2) * t - math.log(k)
            coeff = .01 * w * math.exp(-q * t) / (math.sqrt(2 * math.pi) * scale)
            terms.append((shift, 1 / scale, coeff))
    xs = [spot * (.9 + i / 2000) for i in range(401)]
    ys = [x * math.fsum(c * math.exp(-.5 * ((math.log(x) + a) * b) ** 2)
                        for a, b, c in terms) for x in xs]
    return _crossings(xs, ys)


def volume_arrows(call_volume, put_volume, total_oi):
    """Two independent volume flags; never infer missing volume as zero."""
    if call_volume is None or put_volume is None:
        return []
    arrows = []
    if call_volume > 2 * put_volume:
        arrows.append("up")
    elif put_volume > 2 * call_volume:
        arrows.append("down")
    if total_oi > 0 and call_volume + put_volume > total_oi * .5 and call_volume != put_volume:
        arrows.append("up" if call_volume > put_volume else "down")
    return arrows


def calculate(payload, symbol, now=None):
    """One snapshot; all returned standard US equity/ETF contracts through 30 DTE.

    No orders or account information. Exposure units are dollars per 1% price
    move, using the conventional positive-call/negative-put OI assumption.
    """
    now = now or datetime.now(timezone.utc)
    base = {"symbol": symbol, "captured_at": now.isoformat(), "available": False}
    def unavailable(reason):
        return {**base, "reason": reason}
    if not isinstance(payload, dict) or payload.get("status") != "SUCCESS":
        return unavailable("Schwab did not return a successful options chain.")
    if str(payload.get("symbol", "")).upper() != symbol:
        return unavailable("Options chain symbol does not match.")
    if payload.get("isDelayed") is not False:
        return unavailable("Real-time options chain not verified.")
    spot = _number(payload.get("underlyingPrice"))
    if not spot or spot <= 0:
        return unavailable("Underlying price unavailable.")
    if str(payload.get("assetMainType", "")).upper() not in ("", "EQUITY", "ETF"):
        return unavailable("This map supports stock and ETF options only.")
    today = now.astimezone(_ET).date()
    rate = _number(payload.get("interestRate"))
    yld = _number(payload.get("dividendYield"))
    rate = rate if rate is not None and -10 <= rate <= 30 else None
    yld = yld if yld is not None and 0 <= yld <= 50 else None
    r, q = (rate or 0) / 100, (yld or 0) / 100
    rows, legs, seen, expiries = {}, [], set(), set()
    activity, activity_seen = {}, set()
    rejected = model_missing = assumed = count = visited = 0
    for side, sign in (("call", 1), ("put", -1)):
        expirymap = payload.get(side + "ExpDateMap")
        if not isinstance(expirymap, dict):
            return unavailable("Incomplete options chain.")
        for expirykey, strikes in expirymap.items():
            try:
                day = date.fromisoformat(expirykey.split(":")[0])
            except (ValueError, AttributeError):
                return unavailable("Invalid expiration in options chain.")
            if not 0 <= (day - today).days <= _MAX_DTE:
                continue
            if not isinstance(strikes, dict):
                return unavailable("Invalid strike map.")
            for contracts in strikes.values():
                if not isinstance(contracts, list):
                    return unavailable("Invalid contract list.")
                for c in contracts:
                    visited += 1
                    if visited > _MAX_CONTRACTS:
                        return unavailable("Options chain exceeds widget safety limit.")
                    if not isinstance(c, dict):
                        rejected += 1
                        continue
                    expiry, approximate = _expiry(c, day)
                    if expiry <= now:
                        continue
                    oi = _number(c.get("openInterest"))
                    k, gamma = _number(c.get("strikePrice")), _number(c.get("gamma"))
                    contract = c.get("symbol")
                    valid_terms = (isinstance(contract, str) and bool(contract)
                                   and c.get("nonStandard") is False
                                   and _number(c.get("multiplier")) == 100
                                   and c.get("putCall") == side.upper()
                                   and oi is not None and oi >= 0 and k is not None and k > 0)
                    # Volume is independent of gamma. Record even confirmed zero-OI
                    # contracts: today's trades can occur before tomorrow's OI update.
                    if valid_terms and contract not in activity_seen:
                        activity_seen.add(contract)
                        cells = activity.setdefault((k, day.isoformat()), {})
                        cell = cells.setdefault(side, {"oi": 0., "volume": 0., "known": True})
                        cell["oi"] += oi
                        vol = _number(c.get("totalVolume"))
                        if vol is None or vol < 0:
                            cell["known"] = False
                        else:
                            cell["volume"] += vol
                    if oi == 0:
                        continue
                    if not valid_terms or gamma is None or gamma < 0:
                        rejected += 1
                        continue
                    if contract in seen:
                        continue
                    seen.add(contract)
                    count += 1
                    expiries.add(day.isoformat())
                    val = gamma * oi * 100 * spot * spot * .01
                    if not math.isfinite(val):
                        return unavailable("Non-finite exposure in options chain.")
                    row = rows.setdefault(k, {"strike": k, "call": 0., "put": 0., "by_expiry": {},
                                              "oi_by_expiry": {}, "sides_by_expiry": {},
                                              "call_oi": 0., "put_oi": 0., "iv_sum": 0., "iv_oi": 0.})
                    row[side] += sign * val
                    by_expiry = row["by_expiry"]
                    by_expiry[day.isoformat()] = by_expiry.get(day.isoformat(), 0.) + sign * val
                    oi_cell = row["oi_by_expiry"].setdefault(day.isoformat(), {"call": 0., "put": 0.})
                    oi_cell[side] += oi
                    side_cell = row["sides_by_expiry"].setdefault(day.isoformat(), {"call": 0., "put": 0.})
                    side_cell[side] += sign * val
                    row[side + "_oi"] += oi
                    iv = _number(c.get("volatility"))
                    if iv is not None and 0 < iv <= 1000:
                        row["iv_sum"] += iv * oi
                        row["iv_oi"] += oi
                    if iv is None or not 0 < iv <= 1000 or (approximate and day == today):
                        model_missing += 1
                        continue
                    assumed += int(approximate)
                    years = (expiry - now).total_seconds() / (365 * 86400)
                    legs.append((k, years, iv / 100, sign * oi * 100))
    if not rows:
        return unavailable("No usable standard contracts with positive open interest.")
    result_rows = sorted(rows.values(), key=lambda x: -x["strike"])
    for row in result_rows:
        row["net"] = row["call"] + row["put"]
        iv_sum, iv_oi = row.pop("iv_sum"), row.pop("iv_oi")
        row["iv_pct"] = iv_sum / iv_oi if iv_oi else None
        row["volume_by_expiry"] = {}
        for exp, oi_cell in row["oi_by_expiry"].items():
            cells = activity.get((row["strike"], exp), {})
            # If a gamma-excluded contract changes the displayed OI denominator,
            # do not combine the partial OI cell with a different volume population.
            def qualified(side):
                c = cells.get(side)
                return c["volume"] if c and c["known"] and c["oi"] == oi_cell[side] else None
            cv, pv = qualified("call"), qualified("put")
            row["volume_by_expiry"][exp] = {
                "call": cv, "put": pv,
                "arrows": volume_arrows(cv, pv, oi_cell["call"]+oi_cell["put"]),
            }
    def wall(side):
        eligible = [row for row in result_rows if abs(row[side]) > 0]
        return min(eligible, key=lambda row: (-abs(row[side]), abs(row["strike"] - spot), row["strike"]))["strike"] if eligible else None
    flip_status = "Unavailable" if model_missing or rejected or not legs else "Ready"
    roots = _modeled_flip(spot, legs, r, q) if flip_status == "Ready" else []
    if flip_status == "Ready" and not roots:
        flip_status = "No crossing in range"
    return {**base, "available": True, "spot": spot, "rows": result_rows,
            "call_wall": wall("call"), "put_wall": wall("put"),
            "king_node": wall("net"), "net": math.fsum(row["net"] for row in result_rows),
            "flip": min(roots, key=lambda x: (abs(x-spot), x)) if roots else None,
            "crossings": roots, "flip_status": flip_status,
            "contracts": count, "excluded": rejected, "model_missing": model_missing,
            "assumed_cutoffs": assumed, "expiries": sorted(expiries),
            "rate_pct": rate, "yield_pct": yld, "scope": "Returned strikes, 0-30 DTE"}


class GexCache:
    """One request at a time, bounded cache; never subscribe or start a worker."""
    def __init__(self, monotonic=time.monotonic):
        self.clock = monotonic
        self.lock = threading.Lock()
        self.cache = OrderedDict()
        self.busy = False
        self.last_start = -math.inf

    def get(self, symbol, fetch):
        with self.lock:
            now = self.clock()
            cached = self.cache.get(symbol)
            if cached and now - cached[0] < TTL:
                self.cache.move_to_end(symbol)
                return cached[1]
            if self.busy or now - self.last_start < 5:
                return {"symbol": symbol, "available": False, "reason": "Options request busy. Retry in a moment."}
            self.busy = True
            self.last_start = now
        try:
            result = calculate(fetch(symbol), symbol)
        except Exception:
            # Don't expose provider exception details (URLs may include credentials).
            result = {"symbol": symbol, "available": False, "reason": "Options chain request failed. Check Schwab login or retry."}
        finally:
            with self.lock:
                self.busy = False
                if 'result' in locals():
                    self.cache[symbol] = (self.clock(), result)
                    self.cache.move_to_end(symbol)
                    while len(self.cache) > _MAX_CACHE:
                        self.cache.popitem(last=False)
        return result
