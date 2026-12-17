#!/bin/sh
# Checks what drain.sh does with each answer of voiceblender. A stub busybox
# stands in for wget, sleep and date, so nothing is asked of any engine and
# nothing waits; its sed and tr are the system's. The stub keeps a clock: a
# sleep moves it on by its argument, and each request by the number in the
# file "takes".
# Run: sh drain_test.sh
set -u

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir "$tmp/bin"
# Each of the files drain, live and legs holds the answers of one route: a
# line for each request, and the last line for every request after those.
# FAIL is an answer wget gives no body for.
cat > "$tmp/bin/busybox" <<'STUB'
#!/bin/sh
applet="$1"
shift
case "$applet" in
  sed) exec sed "$@" ;;
  tr) exec tr "$@" ;;
  sleep)
    echo sleep >> "$STUB/calls"
    echo $(($(cat "$STUB/clock") + $1)) > "$STUB/clock"
    exit 0
    ;;
  date)
    [ "$*" = "+%s" ] || { echo "date $*" >> "$STUB/unknown"; exit 1; }
    cat "$STUB/clock"
    exit 0
    ;;
  wget) ;;
  *) echo "busybox $applet $*" >> "$STUB/unknown"; exit 1 ;;
esac
method=GET url=
for a in "$@"; do
  case "$a" in
    --post-data*) method=POST ;;
    http://*) url="$a" ;;
    # busybox wget has no -t: with it the request would fail.
    -t|--tries*) echo "wget with $a" >> "$STUB/unknown" ;;
  esac
done
echo $(($(cat "$STUB/clock") + $(cat "$STUB/takes"))) > "$STUB/clock"
case "$method $url" in
  "POST $API/v1/drain") name=drain ;;
  "GET $API/health/live") name=live ;;
  "GET $API/v1/legs") name=legs ;;
  *) echo "$method $url" >> "$STUB/unknown"; exit 1 ;;
esac
echo "$name" >> "$STUB/calls"
n="$(grep -c "^$name\$" "$STUB/calls")"
total="$(grep -c '' "$STUB/$name")"
[ "$n" -gt "$total" ] && n="$total"
line="$(sed -n "${n}p" "$STUB/$name")"
[ "$line" = FAIL ] && exit 1
printf '%s\n' "$line"
STUB
chmod +x "$tmp/bin/busybox"
failures=0
count() {
  grep -c "^$1\$" "$tmp/stub/calls" 2>/dev/null
}

# run <name> <limit> <wanted line of the log> <drain requests> <sleeps>
# The answers of the three routes are read from the files answers-drain,
# answers-live and answers-legs, which the case writes first. A case that
# sets "takes" first has an engine that needs that many seconds for each
# answer.
takes=0
run() {
  name="$1" limit="$2" want="$3" posts="$4" sleeps="$5"
  rm -rf "$tmp/stub"
  mkdir "$tmp/stub"
  for route in drain live legs; do
    mv "$tmp/answers-$route" "$tmp/stub/$route"
  done
  echo 1765000000 > "$tmp/stub/clock"
  echo "$takes" > "$tmp/stub/takes"
  takes=0
  if [ "${loopback:-no}" = yes ]; then
    set -- ENGINE_API_LISTEN=127.0.0.1:8081 API=http://127.0.0.1:8081
  else
    set -- API=http://10.110.0.9:8080
  fi
  loopback=no
  env -i PATH="/usr/bin:/bin" BUSYBOX="$tmp/bin/busybox" STUB="$tmp/stub" \
    HOST_IP="10.110.0.9" ENGINE_API_PORT="8080" ENGINE_DRAIN_SECONDS="$limit" \
    ENGINE_HOOK_LOG="$tmp/stub/log" "$@" sh "$here/drain.sh"
  code=$?
  log="$(cat "$tmp/stub/log" 2>/dev/null)"
  got="exit $code, $(count drain) drain requests, $(count sleep) sleeps"
  ok=yes
  [ "$got" = "exit 0, $posts drain requests, $sleeps sleeps" ] || ok=no
  case "$log" in
    *"$want"*) ;;
    *) ok=no ;;
  esac
  [ -e "$tmp/stub/unknown" ] && ok=no
  if [ "$ok" = yes ]; then
    echo "ok   $name"
  else
    echo "FAIL $name: wanted \"$want\", got $got, log: $log $(cat "$tmp/stub/unknown" 2>/dev/null)"
    failures=$((failures + 1))
  fi
}

# answers <route> <line>...
answers() {
  route="$1"
  shift
  printf '%s\n' "$@" > "$tmp/answers-$route"
}

live() {
  echo "{\"status\":\"$1\",\"version\":\"x\",\"uptime_seconds\":9,\"exit_when_drained\":false,\"legs\":$2,\"rooms\":0}"
}

answers drain "$(live draining 0)"
answers live "$(live drained 0)"
answers legs "[]"
run "an engine with no calls is let go at once" 3600 "preStop: drained after 0s: stopping" 1 0

answers drain "$(live draining 2)"
answers live "$(live draining 2)" "$(live draining 2)" "$(live draining 0)" "$(live drained 0)"
answers legs '[{"id":"a"},{"id":"b"}]'
run "an engine with calls is held until it is drained" 3600 "preStop: drained after 6s: stopping" 1 3

answers drain "$(live draining 2)"
answers live "$(live draining 2)"
answers legs '[{"id":"a"},{"id":"b"}]'
run "an engine that never drains is let go at the limit" 10 "preStop: not drained after 10s: stopping anyway" 1 5

answers drain "$(live draining 1)"
answers live "$(live draining 1)" "$(live ready 1)" "$(live draining 1)" "$(live drained 0)"
answers legs '[{"id":"a"}]'
run "a drain that somebody cancelled is started again" 3600 "preStop: the drain was cancelled: starting it again" 2 3

answers drain FAIL "$(live draining 1)"
answers live "$(live ready 1)" "$(live draining 1)" "$(live drained 0)"
answers legs '[{"id":"a"}]'
run "a drain request that fails is sent again" 3600 "preStop: drained after 4s: stopping" 2 2

answers drain FAIL
answers live FAIL
answers legs '[{"id":"a"}]' ' [ {"id":"a"} ] ' '[]'
run "an engine with no drain mode is held while it has legs" 3600 "preStop: no drain mode and no calls after 4s: stopping" 3 2

answers drain FAIL
answers live FAIL
answers legs FAIL
run "an engine that answers nothing is held to the limit" 6 "preStop: cannot read voiceblender's status: still holding" 3 3

# An engine that is stopping answers 503 to the status, and its legs are
# being ended. The hook must not take the empty leg list as "no drain mode".
answers drain "$(live draining 1)"
answers live "$(live draining 1)" FAIL
answers legs "[]"
run "a status that cannot be read after the drain began keeps the pod held" 6 "preStop: not drained after 6s: stopping anyway" 1 3

# The limit is time by the clock, not a number of turns: this engine needs
# 3 s for each answer, so a turn is 5 s and more.
answers drain "$(live draining 1)"
answers live "$(live draining 1)"
answers legs '[{"id":"a"}]'
takes=3
run "the time a slow engine takes to answer counts toward the limit" 30 "preStop: not drained after 33s: stopping anyway" 1 6

for bad in 1h 0 000 -5 "" 99999999; do
  answers drain "$(live draining 1)"
  answers live "$(live draining 1)" "$(live drained 0)"
  answers legs '[{"id":"a"}]'
  if [ -n "$bad" ]; then
    want="preStop: ENGINE_DRAIN_SECONDS is '$bad', not a usable number of seconds: using 1200"
  else
    want="preStop: draining voiceblender, for up to 1200s"
  fi
  run "a limit of '$bad' still drains the engine" "$bad" "$want" 1 1
done

answers drain "$(live draining 1)"
answers live "$(live draining 1)"
answers legs '[{"id":"a"}]'
run "a limit with a zero in front is read as that number" 010 "preStop: not drained after 10s: stopping anyway" 1 5

# Behind the token proxy the hook asks voiceblender on the loopback address,
# with no token.
answers drain "$(live draining 0)"
answers live "$(live drained 0)"
answers legs "[]"
loopback=yes
run "behind the proxy the hook asks voiceblender on 127.0.0.1" 3600 "preStop: drained after 0s: stopping" 1 0

if [ "$failures" -ne 0 ]; then
  echo "$failures failed"
  exit 1
fi
echo "all passed"
