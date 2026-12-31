"""Running HOD / LOD alert tally for the dashboard's top-bar tape.

Counts the 5-minute breakout alerts the feed hub publishes, per ET trading day,
from 09:30 ET: `cs_5min_hod` (long, break over the high of the last five 5-minute
candles) and `cs_lod_lows` (short, "5MIN LOD", break under the low of the last
five). Both ship as default setups. Two readings:

  day     every alert since 09:30
  window  a true rolling 30 minutes ending now (not a clock-half-hour snapshot)

net = (HOD - LOD) / (HOD + LOD) * 100, so +100 is all highs and -100 all lows.
The window row also carries `series`: the rolling-window net sampled every 5
minutes, for a sparkline.

Display only: this reads alerts after they are accepted and never touches
alerting, sounds or filters. It is fed by FeedHub.publish() and seeded once
from today's archive file so a mid-day restart does not reset the count.
"""
from __future__ import annotations

import bisect
import json
import logging
import threading
from datetime import date, datetime, time as dtime, timedelta
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

log = logging.getLogger(__name__)

_ET = ZoneInfo("America/New_York")

# Setup ids that count. Change here if the setups are ever renamed.
HOD_SETUPS = frozenset({"cs_5min_hod"})
LOD_SETUPS = frozenset({"cs_lod_lows"})

OPEN = dtime(9, 30)
SHOW_FROM = dtime(9, 35)       # the display appears at 09:35, counting started at 09:30
CLOSE = dtime(16, 0)
WINDOW_MIN = 30
WINDOW = timedelta(minutes=WINDOW_MIN)
STEP = timedelta(minutes=5)
_KEEP_DAYS = 3
_SEED_IDS = tuple(HOD_SETUPS | LOD_SETUPS)


def _net(hod: int, lod: int) -> Optional[float]:
    tot = hod + lod
    return round((hod - lod) / tot * 100, 1) if tot else None


def _to_et(ts) -> Optional[datetime]:
    try:
        if isinstance(ts, datetime):
            dt = ts
        else:
            dt = datetime.fromisoformat(str(ts))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_ET)
        return dt.astimezone(_ET)
    except Exception:
        return None


class HodLodTally:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        # ET date -> sorted list of (epoch_seconds, +1 HOD / -1 LOD)
        self._ev: dict[date, list[tuple[float, int]]] = {}

    # ── feeding ──
    def add(self, alert: dict) -> bool:
        """Count one published alert. Returns True when it was a HOD/LOD alert.
        Never raises: a bad alert must not disturb the feed."""
        try:
            setup = alert.get("setup")
            if setup in HOD_SETUPS and alert.get("direction") == "long":
                kind = 1
            elif setup in LOD_SETUPS and alert.get("direction") == "short":
                kind = -1
            else:
                return False
            dt = _to_et(alert.get("timestamp"))
            if dt is None or not (OPEN <= dt.time() < CLOSE):
                return False
            with self._lock:
                lst = self._ev.setdefault(dt.date(), [])
                bisect.insort(lst, (dt.timestamp(), kind))
                for d in [d for d in self._ev if (dt.date() - d).days > _KEEP_DAYS]:
                    del self._ev[d]
            return True
        except Exception:
            return False

    def seed_from_file(self, path: Path) -> int:
        """Load one archive day (JSONL). Cheap pre-filter so the 15-20 MB file
        is not fully parsed."""
        n = 0
        try:
            with open(path, encoding="utf-8") as f:
                for line in f:
                    if not any(f'"{sid}"' in line for sid in _SEED_IDS):
                        continue
                    try:
                        if self.add(json.loads(line)):
                            n += 1
                    except ValueError:
                        continue
        except OSError:
            return 0
        log.info("HodLodTally: seeded %d HOD/LOD alerts from %s", n, Path(path).name)
        return n

    # ── reading ──
    def snapshot(self, now: Optional[datetime] = None) -> dict:
        now = (now or datetime.now(_ET)).astimezone(_ET)
        day = now.date()
        t = now.time()
        phase = "pre" if t < SHOW_FROM else ("closed" if t >= CLOSE else "live")
        open_dt = datetime.combine(day, OPEN, tzinfo=_ET)
        end = datetime.combine(day, CLOSE, tzinfo=_ET) if t >= CLOSE else now
        with self._lock:
            ev = list(self._ev.get(day, ()))
        times = [e[0] for e in ev]
        pref_h = [0]
        pref_l = [0]
        for _, k in ev:
            pref_h.append(pref_h[-1] + (1 if k > 0 else 0))
            pref_l.append(pref_l[-1] + (1 if k < 0 else 0))

        def count(lo_ts: float, hi_ts: float) -> tuple[int, int]:
            """HOD, LOD counts with lo_ts < t <= hi_ts."""
            a = bisect.bisect_right(times, lo_ts)
            b = bisect.bisect_right(times, hi_ts)
            return pref_h[b] - pref_h[a], pref_l[b] - pref_l[a]

        open_ts, end_ts = open_dt.timestamp() - 1, end.timestamp()
        dh, dl = count(open_ts, end_ts)
        wh, wl = count(max(open_ts, end_ts - WINDOW.total_seconds()), end_ts)

        series = []
        s = open_dt + STEP
        while s <= end:
            lo = max(open_ts, s.timestamp() - WINDOW.total_seconds())
            h, l = count(lo, s.timestamp())
            series.append({"t": s.strftime("%H:%M"), "net": _net(h, l), "hod": h, "lod": l})
            s += STEP
        return {
            "date": day.isoformat(),
            "as_of": end.isoformat(timespec="seconds"),
            "phase": phase,
            "day": {"hod": dh, "lod": dl, "net": _net(dh, dl)},
            "window_min": WINDOW_MIN,
            "window": {"hod": wh, "lod": wl, "net": _net(wh, wl)},
            "series": series,
        }
