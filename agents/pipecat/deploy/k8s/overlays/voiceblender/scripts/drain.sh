#!/bin/sh
# preStop hook: tell voiceblender to drain, then hold the pod until it is
# drained, for at most ENGINE_DRAIN_SECONDS. While it drains the engine
# refuses new calls with 503 and serves the calls it has. The SIGTERM that
# follows this hook is the engine's ordered stop (SHUTDOWN_TIMEOUT_SECONDS).
# An engine with no drain mode is held while it has legs, as before.
# Run with the static busybox: the engine's image has no shell.
set -u
bb="${BUSYBOX:-/etc/node-meta/busybox}"

limit="${ENGINE_DRAIN_SECONDS:-1200}"
# Behind the token proxy the hook asks voiceblender on the loopback address.
if [ -n "${ENGINE_API_LISTEN:-}" ]; then
  api="http://${ENGINE_API_LISTEN}"
else
  api="http://${HOST_IP}:${ENGINE_API_PORT:-8080}"
fi

# To the pod's log, which a hook's own output does not reach.
say() {
  echo "preStop: $*" >> "${ENGINE_HOOK_LOG:-/proc/1/fd/1}" 2>/dev/null || true
}

# A limit the loop cannot count to would end it before the drain was asked
# for: not a number, 0, or too long a number for the shell.
case "$limit" in
  *[!0-9]*|????????*) usable=no ;;
  *[1-9]*) usable=yes ;;
  *) usable=no ;;
esac
if [ "$usable" = no ]; then
  say "ENGINE_DRAIN_SECONDS is '$limit', not a usable number of seconds: using 1200"
  limit=1200
fi

# busybox wget makes one try and has no -t.
fetch() {
  "$bb" wget -q -T 3 -O - "$@" 2>/dev/null
}

# By the clock, so that time spent waiting for answers counts.
now() {
  "$bb" date +%s
}

# Empty when it cannot be read: a stopping engine answers 503, and one with
# no drain mode 404.
status() {
  fetch "$api/health/live" | "$bb" sed -n 's/.*"status" *: *"\([a-z]*\)".*/\1/p'
}

# For an engine with no drain mode. The leg list, not the active legs gauge:
# the gauge follows events, and the engine can drop a leg without one.
no_legs() {
  body="$(fetch "$api/v1/legs")" || return 1
  [ "$(printf '%s' "$body" | "$bb" tr -d '[:space:]')" = "[]" ]
}

began="$(now)"
waited=0
turn=0
draining=no
say "draining voiceblender, for up to ${limit}s"
while [ "$waited" -lt "$limit" ]; do
  if [ "$draining" = no ] && fetch --post-data='' "$api/v1/drain" > /dev/null; then
    draining=yes
    say "voiceblender takes no new call"
  fi
  state="$(status)"
  case "$state" in
    drained)
      say "drained after ${waited}s: stopping"
      exit 0
      ;;
    ready)
      # Somebody cancelled the drain. The pod is still being stopped.
      [ "$draining" = yes ] && say "the drain was cancelled: starting it again"
      draining=no
      ;;
    "")
      if [ "$draining" = no ] && no_legs; then
        say "no drain mode and no calls after ${waited}s: stopping"
        exit 0
      fi
      # Not known to be drained, so keep holding: a wrong guess cuts calls.
      [ $((turn % 30)) -eq 0 ] && say "cannot read voiceblender's status: still holding"
      ;;
    *)
      [ $((turn % 30)) -eq 0 ] && say "$state after ${waited}s: calls still up"
      ;;
  esac
  "$bb" sleep 2
  turn=$((turn + 1))
  waited=$(($(now) - began))
done
say "not drained after ${waited}s: stopping anyway, voiceblender ends its calls"
exit 0
