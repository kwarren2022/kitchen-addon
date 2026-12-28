"""Electricity use: hours or days from Home Assistant's long-term history, which it keeps for good."""
from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .ha import HomeAssistant

DAYS = {"day": 1, "week": 7, "month": 30}
KEEP = 50  # seconds. Home Assistant adds to the history every 5 minutes


def slots(show: str, now: datetime) -> list[tuple[datetime, datetime]]:
    """The start and end of every bar, in UTC. Hours of today, or whole days up to and including today."""
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    utc = lambda d: d.astimezone(timezone.utc)  # noqa: E731  (adding in UTC keeps the days clocks change right)
    if show == "day":
        start, end, out = utc(midnight), utc(midnight + timedelta(days=1)), []
        while start < end:
            out.append((start, start + timedelta(hours=1)))
            start += timedelta(hours=1)
        return out
    return [(utc(midnight - timedelta(days=n)), utc(midnight - timedelta(days=n - 1))) for n in range(DAYS[show] - 1, -1, -1)]


class Energy:
    def __init__(self, total: str):
        self.total, self.cost = total, f"{total}_cost"  # Home Assistant's Energy dashboard names the cost this way
        self._kept: dict[str, tuple[float, str, dict]] = {}

    async def _used(self, ha: HomeAssistant, start: datetime, period: str) -> dict[str, list[dict]]:
        ids = [self.total] + ([self.cost] if self.cost in ha.states else [])
        return await ha.command({"type": "recorder/statistics_during_period", "start_time": start.isoformat(),
                                 "statistic_ids": ids, "period": period, "types": ["change"], "units": {"energy": "kWh"}}) or {}

    async def out(self, ha: HomeAssistant, show: str) -> dict:
        zone = ZoneInfo(ha.config.get("time_zone") or "UTC")
        now = datetime.now(zone)
        at, day, kept = self._kept.get(show, (0, "", {}))
        if day == now.strftime("%F %H") and time.monotonic() - at < KEEP:
            return kept
        bars = slots(show, now)
        hours = await self._used(ha, bars[0][0], "hour")
        # An hour is added once it's over. The 5-minute history covers the time since.
        last = max((r["end"] for rows in hours.values() for r in rows), default=0) / 1000
        recent = max(datetime.fromtimestamp(last, timezone.utc), now.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0) - timedelta(hours=1), bars[0][0])
        newest = await self._used(ha, recent, "5minute")

        def used(entity: str) -> list[float | None]:
            rows = [r for part in (hours, newest) for r in part.get(entity) or [] if r.get("change") is not None]
            sums = []
            for start, end in bars:
                mine = [r["change"] for r in rows if start.timestamp() <= r["start"] / 1000 < end.timestamp()]
                sums.append(round(max(sum(mine), 0), 4) if mine else None)
            return sums

        kwh, cost = used(self.total), used(self.cost)
        out = {"show": show, "currency": ha.config.get("currency") or "USD",
               "bars": [{"at": s.astimezone(zone).strftime("%Y-%m-%dT%H:%M"), "kwh": k, "cost": c, "now": s <= now < e}
                        for (s, e), k, c in zip(bars, kwh, cost)],
               "kwh": round(sum(k or 0 for k in kwh), 3) if any(k is not None for k in kwh) else None,
               "cost": round(sum(c or 0 for c in cost), 3) if any(c is not None for c in cost) else None}
        self._kept[show] = (time.monotonic(), now.strftime("%F %H"), out)
        return out
