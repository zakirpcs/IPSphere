"""Shared timing for scheduled jobs (backups, scans).

A schedule is a dict with:
  frequency    'off' | 'hourly' | 'daily' | 'weekly'
  every_hours  for 'hourly': 1, 2, 3, 4, 6, 8 or 12 (divides the day evenly)
  weekday      for 'weekly': 0 = Monday … 6 = Sunday
  at_time      datetime.time; for 'hourly' the first run of the day
  tz           IANA zone name, e.g. 'Asia/Dhaka'

Times are wall-clock times in `tz`. A time skipped by a daylight-saving change
runs an hour later; a repeated hour runs once.
"""

from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

EVERY_HOURS = (1, 2, 3, 4, 6, 8, 12)
WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]


def check_zone(name: str) -> str:
    """For pydantic validators: the name, if it is a known time zone."""
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError("Unknown time zone")
    return name


def _times_of_day(sched: dict) -> list[time]:
    start = sched["at_time"]
    if sched["frequency"] != "hourly":
        return [start]
    step = sched.get("every_hours") or 24
    return sorted(time((start.hour + h) % 24, start.minute) for h in range(0, 24, step))


def next_run(sched: dict, after: datetime) -> datetime | None:
    """The first scheduled time strictly after `after`, as an aware UTC datetime."""
    if sched["frequency"] == "off":
        return None
    tz = ZoneInfo(sched["tz"])
    day = after.astimezone(tz).date() - timedelta(days=1)   # a slot late yesterday may still be ahead in UTC
    for _ in range(10):   # a week, plus room for DST edges
        if sched["frequency"] != "weekly" or day.weekday() == sched["weekday"]:
            for t in _times_of_day(sched):
                # fold=0 then a round trip through UTC: a skipped time lands an hour later
                candidate = datetime.combine(day, t, tz).astimezone(timezone.utc)
                if candidate > after:
                    return candidate
        day += timedelta(days=1)
    return None


def describe(sched: dict) -> str:
    """'Daily at 02:00 Asia/Dhaka', for the activity log."""
    f = sched["frequency"]
    if f == "off":
        return "Off"
    at = f"{sched['at_time']:%H:%M} {sched['tz']}"
    if f == "hourly":
        return f"Every {sched['every_hours']} h from {at}"
    if f == "daily":
        return f"Daily at {at}"
    return f"Weekly on {WEEKDAYS[sched['weekday']]} at {at}"
