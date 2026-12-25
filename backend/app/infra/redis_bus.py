"""Async Redis infrastructure with zero-config in-memory fallback and diagnostic logging."""
from __future__ import annotations

import asyncio
import logging
import re
import secrets
import time
from collections import defaultdict, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from typing import Any
from urllib.parse import urlsplit

from redis import asyncio as aioredis
from redis.backoff import NoBackoff
from redis.exceptions import ConnectionError as RedisConnectionError, TimeoutError as RedisTimeoutError
from redis.retry import Retry

logger = logging.getLogger("devops_agent_v2.redis")
_CRED_RE = re.compile(r"(rediss?://)[^/@\s]+@")


def _mask_redis_url(url: str) -> str:
    try:
        u = urlsplit(url)
        host = u.hostname or ""
        port = f":{u.port}" if u.port else ""
        return f"{u.scheme}://{host}{port}{u.path}"
    except Exception:  # noqa: BLE001
        return _CRED_RE.sub(r"\1***@", url)


def _safe_err(exc: Exception) -> str:
    msg = _CRED_RE.sub(r"\1***@", str(exc).strip())
    return f"{type(exc).__name__}: {msg}"[:240] if msg else type(exc).__name__


_ALLOW_RATE_LUA = """
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
    return 0
end
redis.call('ZADD', KEYS[1], tonumber(ARGV[3]), ARGV[4])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
return 1
"""

DELETE_IF_MATCH_LUA = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
end
return 0
"""

RENEW_IF_MATCH_LUA = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 0
"""


class RedisBus:
    """Unified Redis facade for turn cancellation, rate limits, locks, and health."""

    def __init__(self, redis_url: str = "") -> None:
        self.redis_url = redis_url.strip()
        self._client: aioredis.Redis | None = None
        self._cancelled_local: dict[str, float] = {}
        self._last_cancel_poll: dict[str, float] = {}
        self._rate_buckets: dict[str, deque[float]] = defaultdict(deque)
        self._dist_locks_local: dict[str, tuple[str, float]] = {}

    async def start(self) -> None:
        if not self.redis_url:
            return
        masked = _mask_redis_url(self.redis_url)
        try:
            self._client = aioredis.from_url(
                self.redis_url,
                decode_responses=True,
                protocol=2,
                lib_name=None,
                lib_version=None,
                socket_connect_timeout=5,
                socket_timeout=5,
                socket_keepalive=True,
                health_check_interval=30,
                retry=Retry(NoBackoff(), 1),
                retry_on_error=[RedisConnectionError, RedisTimeoutError],
            )
        except Exception as exc:  # noqa: BLE001
            self._client = None
            logger.warning("Redis client initialization failed: %s", type(exc).__name__)
            return
        try:
            await self._client.ping()
            logger.info("Redis connected: %s", masked)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Redis connection check failed (%s): %s", masked, _safe_err(exc))

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    @property
    def mode(self) -> str:
        return "redis" if self.redis_url else "memory"

    async def health(self) -> dict[str, Any]:
        if self._client is None:
            if self.redis_url:
                return {"ok": False, "mode": "redis", "detail": "Redis client unavailable"}
            return {"ok": True, "mode": "memory", "detail": "In-memory fallback active"}
        try:
            started = time.perf_counter()
            await self._client.ping()
            return {"ok": True, "mode": "redis", "latency_ms": round((time.perf_counter() - started) * 1000, 1)}
        except Exception as exc:  # noqa: BLE001
            err = _safe_err(exc)
            logger.warning("Redis health check failed (%s): %s", _mask_redis_url(self.redis_url), err)
            return {"ok": False, "mode": "redis", "detail": err}


    def _prune_local_state(self, now: float) -> None:
        if len(self._cancelled_local) > 256:
            expired = [k for k, exp in self._cancelled_local.items() if exp <= now]
            for k in expired:
                self._cancelled_local.pop(k, None)
        if len(self._rate_buckets) > 1024:
            stale = [k for k, dq in self._rate_buckets.items() if not dq or dq[-1] < (now - 3600)]
            for k in stale:
                self._rate_buckets.pop(k, None)

    async def allow_rate(self, key: str, *, limit: int, window_seconds: int = 60) -> bool:
        now = time.time()
        self._prune_local_state(now)
        if self._client is not None:
            try:
                redis_key = f"rl:{key}"
                member = f"{now}:{secrets.token_hex(4)}"
                allowed = await self._client.eval(
                    _ALLOW_RATE_LUA,
                    1,
                    redis_key,
                    str(now - window_seconds),
                    str(limit),
                    str(now),
                    member,
                    str(window_seconds + 5),
                )
                return bool(int(allowed or 0))
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis allow_rate failed, fallback to memory: %s", _safe_err(exc))
        bucket = self._rate_buckets[key]
        cutoff = now - window_seconds
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        if len(bucket) >= limit:
            return False
        bucket.append(now)
        return True

    async def request_cancel(self, turn_id: str) -> None:
        now = time.time()
        self._prune_local_state(now)
        self._cancelled_local[turn_id] = now + 300
        if self._client is not None:
            try:
                await self._client.setex(f"cancel:{turn_id}", 300, "1")
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis request_cancel failed: %s", _safe_err(exc))

    async def is_cancelled(self, turn_id: str) -> bool:
        now = time.time()
        exp = self._cancelled_local.get(turn_id)
        if exp and exp > now:
            return True
        if self._client is not None:
            # Throttle remote Redis EXISTS checks to at most once every 0.5s per turn
            last_poll = self._last_cancel_poll.get(turn_id, 0.0)
            if (now - last_poll) < 0.5:
                return False
            self._last_cancel_poll[turn_id] = now
            try:
                if bool(await self._client.exists(f"cancel:{turn_id}")):
                    self._cancelled_local[turn_id] = now + 300
                    return True
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis is_cancelled failed: %s", _safe_err(exc))
        return False

    def clear_cancel_state(self, turn_id: str) -> None:
        self._last_cancel_poll.pop(turn_id, None)
        self._cancelled_local.pop(turn_id, None)

    async def try_acquire_lock(self, key: str, token: str, *, ttl_seconds: int = 120) -> bool:
        """Use local locks only in explicitly single-worker mode."""
        ttl = max(int(ttl_seconds), 5)
        if self.redis_url:
            if self._client is None:
                logger.warning("Redis client unavailable, skipping lock acquisition")
                return False
            try:
                ok = await self._client.set(f"lock:{key}", token, nx=True, ex=ttl)
                return bool(ok)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis try_acquire_lock failed: %s", _safe_err(exc))
                return False
        now = time.time()
        cur = self._dist_locks_local.get(key)
        if cur and cur[1] > now and cur[0] != token:
            return False
        self._dist_locks_local[key] = (token, now + ttl)
        return True

    async def renew_lock(self, key: str, token: str, *, ttl_seconds: int = 300) -> bool:
        ttl = max(int(ttl_seconds), 5)
        if self.redis_url:
            if self._client is None:
                return False
            try:
                return bool(await self._client.eval(RENEW_IF_MATCH_LUA, 1, f"lock:{key}", token, ttl))
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis renew_lock failed: %s", _safe_err(exc))
                return False
        now = time.time()
        current = self._dist_locks_local.get(key)
        if not current or current[0] != token or current[1] <= now:
            return False
        self._dist_locks_local[key] = (token, now + ttl)
        return True

    @asynccontextmanager
    async def hold_lock(
        self, key: str, *, ttl_seconds: int = 300, renew_interval: float | None = None
    ) -> AsyncIterator[bool]:
        token = secrets.token_hex(16)
        if not await self.try_acquire_lock(key, token, ttl_seconds=ttl_seconds):
            yield False
            return

        async def renew() -> None:
            interval = renew_interval or max(10.0, ttl_seconds / 3)
            while True:
                await asyncio.sleep(interval)
                if not await self.renew_lock(key, token, ttl_seconds=ttl_seconds):
                    # Keep trying after a transient outage. Lua cannot revive a lost lease.
                    logger.warning("Could not renew scheduler lock %s", key)

        task = asyncio.create_task(renew())
        try:
            yield True
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            await self.release_lock(key, token)

    async def release_lock(self, key: str, token: str) -> None:
        if self.redis_url:
            if self._client is None:
                return
            try:
                await self._client.eval(DELETE_IF_MATCH_LUA, 1, f"lock:{key}", token)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis release_lock failed: %s", _safe_err(exc))
            return
        cur_local = self._dist_locks_local.get(key)
        if cur_local and cur_local[0] == token:
            self._dist_locks_local.pop(key, None)
