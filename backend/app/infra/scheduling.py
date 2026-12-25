"""Shared lifecycle for the three periodic jobs. Each job owns its locks and retry policy."""
from __future__ import annotations

import asyncio
from contextlib import suppress
from datetime import datetime, time as dt_time, timedelta, timezone
import logging
from typing import Any, Collection
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import delete, desc, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import ReportDispatchLog


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def as_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def resolve_tz(tz_name: str = "Asia/Shanghai") -> ZoneInfo:
    try:
        return ZoneInfo((tz_name or "Asia/Shanghai").strip())
    except ZoneInfoNotFoundError:
        return ZoneInfo("Asia/Shanghai")


def is_within_schedule_window(
    *,
    tz_name: str,
    weekdays: Collection[int],
    schedule_time: str,
    window_hours: int,
    now: datetime | None = None,
) -> tuple[bool, datetime]:
    tz = resolve_tz(tz_name)
    cur = now.astimezone(tz) if now is not None else datetime.now(tz)
    if cur.weekday() not in set(weekdays):
        return False, cur
    hh, mm = [int(p) for p in (schedule_time or "09:00").split(":", 1)]
    sched_dt = datetime.combine(cur.date(), dt_time(hh, mm), tzinfo=tz)
    return sched_dt <= cur < sched_dt + timedelta(hours=window_hours), cur


async def check_scheduled_run_gate(
    sess: AsyncSession,
    model: Any,
    scope: tuple[Any, ...],
    *,
    now: datetime | None,
    done_statuses: Collection[str],
    stale_values: dict[str, Any],
    done_reason: str = "already_sent",
    max_retries: int = 3,
    stale_minutes: int = 30,
) -> str | None:
    current = now.astimezone(timezone.utc) if now is not None else utcnow()
    await sess.execute(
        update(model)
        .where(*scope, model.status == "running", model.created_at < current - timedelta(minutes=stale_minutes))
        .values(status="failed", finished_at=current, **stale_values)
    )
    await sess.commit()
    statuses = list((await sess.scalars(select(model.status).where(*scope))).all())
    if "running" in statuses:
        return "already_running"
    if any(s in done_statuses for s in statuses):
        return done_reason
    if statuses.count("failed") >= max_retries:
        return "max_retries_reached"
    return None


async def prune_dispatch_logs(db: AsyncSession, report_type: str, *, keep: int) -> int:
    safe_keep = max(1, int(keep))
    stale_ids = (
        await db.execute(
            select(ReportDispatchLog.id)
            .where(ReportDispatchLog.report_type == report_type, ReportDispatchLog.status != "running")
            .order_by(desc(ReportDispatchLog.created_at), desc(ReportDispatchLog.id))
            .offset(safe_keep)
        )
    ).scalars().all()
    if not stale_ids:
        return 0
    await db.execute(delete(ReportDispatchLog).where(ReportDispatchLog.id.in_(stale_ids)))
    return len(stale_ids)


class PeriodicScheduler:
    task_name: str

    def __init__(self, app: Any, *, poll_interval_seconds: int = 30) -> None:
        self.app = app
        self.poll_interval_seconds = max(5, int(poll_interval_seconds))
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop(), name=self.task_name)

    async def stop(self) -> None:
        task = self._task
        if task is not None and not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        self._task = None

    async def _loop(self) -> None:
        while True:
            try:
                await self.tick_once()
            except Exception as exc:  # A failed tick must not stop future runs.
                logging.getLogger(type(self).__module__).warning("%s tick failed: %s", self.task_name, type(exc).__name__)
            await asyncio.sleep(self.poll_interval_seconds)

    async def tick_once(self) -> dict[str, Any]:
        raise NotImplementedError
