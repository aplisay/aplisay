"""preStop hook for a worker that takes calls from call control.

    python -m pipecat_aplisay.drain

Tells the worker to refuse new calls from call control (``POST /drain``),
then waits until it has no live call, for at most ``LIFECYCLE_DRAIN_SECONDS``.
Always exits 0: a hook that fails only makes the kubelet kill the pod sooner.

Beside a voiceblender with drain mode (``VOICEBLENDER_BASE_URL``, and the
engine answers ``/health/live``) the worker is not told to refuse: the
engine's own hook stops new calls, and a call that call control hands over
is already on this engine, which no other worker can serve.
"""

# Standard library only: the hook runs under the image's own python, not in
# the worker's environment.
from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
from typing import Callable


def _post_drain(base: str) -> None:
    request = urllib.request.Request(f"{base}/drain", data=b"", method="POST")
    with urllib.request.urlopen(request, timeout=3):
        pass


def _live_calls(base: str) -> int:
    with urllib.request.urlopen(f"{base}/healthz", timeout=3) as response:
        return int(json.load(response)["live_calls"])


def _engine_drains(engine: str) -> bool:
    """Whether the engine at ``engine`` has drain mode: its ``/health/live``
    names a status. One before v1.0.0 answers 404."""
    with urllib.request.urlopen(f"{engine}/health/live", timeout=3) as response:
        return bool(json.load(response).get("status"))


def wait_for_calls(
    base: str,
    limit: float,
    *,
    post_drain: Callable[[str], None] = _post_drain,
    live_calls: Callable[[str], int] = _live_calls,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    say: Callable[[str], None] = lambda line: print(line, flush=True),
    engine: str = "",
    engine_drains: Callable[[str], bool] = _engine_drains,
) -> str:
    """Returns why the wait ended: ``empty``, ``no_reading`` or ``deadline``."""
    drains = False
    if engine:
        try:
            drains = engine_drains(engine)
        except Exception:  # noqa: BLE001
            drains = False
    if drains:
        say("preStop: the engine drains itself; the worker still takes calls it has")
    else:
        try:
            post_drain(base)
            say("preStop: the worker refuses new calls from call control")
        except Exception as e:  # noqa: BLE001
            say(f"preStop: could not tell the worker to drain ({e})")
    deadline = clock() + limit
    say("preStop: waiting for live calls to end")
    while clock() < deadline:
        try:
            count = live_calls(base)
        except Exception as e:  # noqa: BLE001
            # A worker that has gone has no calls to wait for.
            say(f"preStop: no health reading ({e}); proceeding")
            return "no_reading"
        if count == 0:
            say("preStop: no live calls")
            return "empty"
        sleep(5)
    say("preStop: drain deadline reached with calls still live")
    return "deadline"


def main() -> None:
    base = f"http://127.0.0.1:{os.environ.get('PORT', '8082')}"
    engine = (os.environ.get("VOICEBLENDER_BASE_URL") or "").rstrip("/")
    if os.environ.get("SIP_GATEWAY") != "voiceblender":
        engine = ""
    wait_for_calls(
        base, float(os.environ.get("LIFECYCLE_DRAIN_SECONDS", "1200")), engine=engine
    )
    sys.exit(0)


if __name__ == "__main__":
    main()
