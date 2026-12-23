"""Jobs around the house that come back: filters, salt, gutters. Kept in one small file in the app's data folder."""
from __future__ import annotations

import calendar
import json
import logging
import os
import uuid
from datetime import date, timedelta
from pathlib import Path

log = logging.getLogger("family.upkeep")

MOST = 300
NAG_DAYS = 7  # an overdue job is brought up again this often


def step(day: date, every: int, unit: str, times: int = 1) -> date:
    n = every * times
    if unit in ("day", "week"):
        return day + timedelta(days=n * (7 if unit == "week" else 1))
    months = day.year * 12 + day.month - 1 + n * (12 if unit == "year" else 1)
    year, month = divmod(months, 12)
    return date(year, month + 1, min(day.day, calendar.monthrange(year, month + 1)[1]))


def after(job: dict, done: date) -> str | None:
    """When a job is due again. None for a job that only happens once."""
    if not job["every"]:
        return None
    if job["count_from"] == "done":
        return step(done, job["every"], job["unit"]).isoformat()
    due, times = date.fromisoformat(job["due"]), 1  # keep to the schedule, skipping any that were missed
    while step(due, job["every"], job["unit"], times) <= done:
        times += 1
    return step(due, job["every"], job["unit"], times).isoformat()


def should_tell(job: dict, today: date) -> bool:
    if not job["due"]:
        return False
    due, told = date.fromisoformat(job["due"]), job.get("told") and date.fromisoformat(job["told"])
    if today < due - timedelta(days=job["lead"]):
        return False
    return not told or today >= due and (told < due or (today - told).days >= NAG_DAYS)


class Upkeep:
    def __init__(self):
        self.file = Path(os.environ.get("DATA_DIR", "/data")) / "upkeep.json"
        self.jobs: list[dict] = []
        self.phones: list[str] = []
        self.hour = 9
        try:
            kept = json.loads(self.file.read_text(encoding="utf-8"))
            self.jobs, self.phones, self.hour = kept["jobs"], kept["phones"], kept["hour"]
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as exc:
            log.error("Couldn't read the upkeep list (%s). Keeping it as upkeep.bad and starting a new one.", exc)
            try:
                self.file.replace(self.file.with_suffix(".bad"))
            except OSError:
                pass

    def save(self) -> None:
        part = self.file.with_suffix(".part")
        part.write_text(json.dumps({"jobs": self.jobs, "phones": self.phones, "hour": self.hour}, indent=1), encoding="utf-8")
        part.replace(self.file)

    def find(self, job_id: str) -> dict | None:
        return next((j for j in self.jobs if j["id"] == job_id), None)

    def add(self, jobs: list[dict]) -> None:
        self.jobs += [{"id": uuid.uuid4().hex[:12], **j, "told": None, "history": []} for j in jobs]
        self.save()

    def change(self, job: dict, new: dict) -> None:
        if new["due"] != job["due"] or new["lead"] != job["lead"]:
            job["told"] = None
        job.update(new)
        self.save()

    def remove(self, job: dict) -> None:
        self.jobs.remove(job)
        self.save()

    def finish(self, job: dict, done: date) -> None:
        job["history"] = [*job["history"], {"on": done.isoformat(), "due": job["due"]}][-50:]
        job["due"], job["told"] = after(job, done), None
        self.save()

    def undo(self, job: dict) -> None:
        job["due"], job["told"] = job["history"].pop()["due"], None
        self.save()

    def out(self) -> dict:
        jobs = [{k: v for k, v in j.items() if k not in ("told", "history")} | {"done": [h["on"] for h in j["history"][-5:]]}
                for j in self.jobs]
        return {"jobs": sorted(jobs, key=lambda j: (j["due"] or "9999", j["title"].lower())), "phones": list(self.phones), "hour": self.hour}
