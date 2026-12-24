"""Which recipe is for which day. Kept in one small file in the app's data folder; the recipes stay in Kitchen List."""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path

log = logging.getLogger("family.dinners")


class Dinners:
    def __init__(self):
        self.file = Path(os.environ.get("DATA_DIR", "/data")) / "dinners.json"
        self.days: dict[str, int] = {}  # "2026-12-26": recipe id, so a day has one dinner
        self.cooked: dict = {}          # {"day", "title"} of the last dinner that was cooked on its day
        try:
            kept = json.loads(self.file.read_text(encoding="utf-8"))
            self.days, self.cooked = {str(d): int(r) for d, r in kept["days"].items()}, dict(kept["cooked"])
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            log.error("Couldn't read which dinner is on which day (%s). Starting again.", exc)

    def save(self) -> None:
        part = self.file.with_suffix(".part")
        part.write_text(json.dumps({"days": self.days, "cooked": self.cooked}), encoding="utf-8")
        part.replace(self.file)

    def day_of(self, recipe: int, today: str) -> str | None:
        return next((d for d, r in self.days.items() if r == recipe and d >= today), None)

    def put(self, recipe: int, day: str | None, today: str) -> None:
        """Gives a recipe a day, or takes it away. Whatever was on that day goes back to having none."""
        self.days = {d: r for d, r in self.days.items() if r != recipe and d >= today}
        if day:
            self.days[day] = recipe
        if day == today:
            self.cooked = {}
        self.save()

    def finish(self, recipe: int, title: str, today: str) -> None:
        if self.days.get(today) == recipe:
            self.cooked = {"day": today, "title": title}
        self.put(recipe, None, today)
