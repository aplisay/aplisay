"""The platform's longest agent call (``AGENT_CALL_MAX_SECONDS``).

A call's deadline is a wall-clock time set at the first answer. It moves with
the call: across a handover between agents, to a consult leg, to a hand-back
after a bridged transfer, and to the gateway that holds a bridge after the
agent has left. Nothing restarts it.

Time and timers go through :data:`clock` so tests can use a fake one.
"""

from __future__ import annotations

import asyncio
import math
import os
import time
from typing import Any, Callable, Mapping, Optional

from loguru import logger

DEFAULT_MAX_SECONDS = 14400

#: A bridge that ends this close to the deadline ended because of it.
END_WINDOW_SECONDS = 2.0


class Clock:
    """Wall time, a sleep and a one-shot timer. Tests replace :data:`clock`."""

    def now(self) -> float:
        return time.time()

    async def sleep(self, seconds: float) -> None:
        await asyncio.sleep(seconds)

    def call_later(self, seconds: float, fn: Callable[[], Any]) -> Any:
        """Runs ``fn`` after ``seconds``. Returns a handle with ``cancel()``."""
        return asyncio.get_running_loop().call_later(seconds, fn)


clock = Clock()


def platform_max_seconds(env: Optional[Mapping[str, str]] = None) -> int:
    """The setting in seconds. 0 means no limit."""
    raw = (env if env is not None else os.environ).get("AGENT_CALL_MAX_SECONDS")
    if raw is None or not raw.strip():
        return DEFAULT_MAX_SECONDS
    try:
        value = int(raw.strip())
    except ValueError:
        value = -1
    if value < 0:
        logger.warning(
            f"AGENT_CALL_MAX_SECONDS={raw!r} is not a whole number of seconds; using the default"
        )
        return DEFAULT_MAX_SECONDS
    return value


def new_deadline(env: Optional[Mapping[str, str]] = None) -> Optional[float]:
    """The deadline of a call answered now, or None when there is no limit."""
    limit = platform_max_seconds(env)
    return clock.now() + limit if limit > 0 else None


def remaining(deadline: Optional[float]) -> Optional[float]:
    """Seconds left, never below 0. None when there is no deadline."""
    if deadline is None:
        return None
    return max(0.0, deadline - clock.now())


def seconds_left(deadline: Optional[float]) -> Optional[int]:
    """Whole seconds left, at least 1, for a gateway that takes a number."""
    left = remaining(deadline)
    return None if left is None else max(1, math.ceil(left))


def near_deadline(deadline: Optional[float]) -> bool:
    """True at the deadline, or within END_WINDOW_SECONDS before it."""
    return deadline is not None and clock.now() >= deadline - END_WINDOW_SECONDS


def session_limit(
    agent_seconds: Optional[int], deadline: Optional[float], *, timeout_reason: str, max_reason: str
) -> tuple[Optional[float], Optional[str]]:
    """When the agent's pipeline must stop, and the reason to give.

    The agent's own ``maxDuration`` (``agent_seconds``) when that comes first,
    else the time left in the call. ``(None, None)`` when neither applies.
    """
    left = remaining(deadline)
    own = agent_seconds if agent_seconds else None
    if left is None:
        return (float(own), timeout_reason) if own else (None, None)
    if own is not None and own < left:
        return float(own), timeout_reason
    return left, max_reason
