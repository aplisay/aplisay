#!/bin/sh
# Start voiceblender with the addresses of the node it runs on. Run with the
# static busybox from the node-meta volume, so it needs nothing of the image.
set -eu
bb=/etc/node-meta/busybox

fail() {
  echo "start: $*" >&2
  exit 1
}

flat() {
  printf '%s' "$1" | "$bb" tr -d '[:space:]'
}

# A /0 range means "any address" to voiceblender, as an empty list does.
no_open_range() {
  case ",$(flat "$2")," in
    */0,*) fail "$1 holds a /0 range: voiceblender would take requests from any address" ;;
  esac
}

sip_list="$(flat "${SIP_ALLOWED_IPS:-}")"
[ -n "$(printf '%s' "$sip_list" | "$bb" tr -d ',')" ] ||
  fail "SIP_ALLOWED_IPS is empty: voiceblender would take calls from any address"
no_open_range SIP_ALLOWED_IPS "$sip_list"
no_open_range ALLOWED_IPS "${ALLOWED_IPS:-}"

# Checked here, not only set in the configmap: a key of the same name in the
# secretenv bundle wins over the configmap, and this runs after the bundle is
# decrypted. The engine reads looser spellings of both (it trims the address
# and takes 1, yes, on and any case as true). Only the configmap's spelling,
# and the address with one closing slash, start it.
eu_deepgram="https://api.eu.deepgram.com"
case "${DEEPGRAM_BASE_URL:-}" in
  "$eu_deepgram" | "$eu_deepgram/") ;;
  *) fail "DEEPGRAM_BASE_URL must be $eu_deepgram: voiceblender starts only with Deepgram's EU endpoint" ;;
esac
[ "${DEEPGRAM_MIP_OPT_OUT:-}" = "true" ] ||
  fail "DEEPGRAM_MIP_OPT_OUT must be true: voiceblender starts only with Deepgram's model improvement opt-out"

# The audio range must not share a port with sipbridge's range on the same
# host (10000-20000) or with the kernel's ports for outgoing connections
# (32768-60999): a firewall rule for one would then open the other.
port_number() {
  case "$2" in
    "" | *[!0-9]* | ??????*) fail "$1 must be a port number, not '$2'" ;;
  esac
  # No leading zeros: the shell would read the number as octal.
  n="$(printf '%s' "$2" | "$bb" sed 's/^0*//')"
  echo "${n:-0}"
}
# port_range <name> <first> <last> <a range to stay clear of>...
port_range() {
  [ "$2" -ge 1024 ] && [ "$3" -le 65535 ] && [ "$2" -le "$3" ] ||
    fail "$1_MIN-$1_MAX ($2-$3) is not a range of ports above 1023"
  range="$1_MIN-$1_MAX ($2-$3)" first="$2" last="$3"
  shift 3
  for reserved in "$@"; do
    if [ "$first" -le "${reserved#*-}" ] && [ "$last" -ge "${reserved%-*}" ]; then
      fail "$range overlaps $reserved"
    fi
  done
}
rtp_min="$(port_number RTP_PORT_MIN "${RTP_PORT_MIN:-}")" || exit 1
rtp_max="$(port_number RTP_PORT_MAX "${RTP_PORT_MAX:-}")" || exit 1
port_range RTP_PORT "$rtp_min" "$rtp_max" 10000-20000 32768-60999

# Browser legs' own range, when it is set. A port in both ranges would open a
# SIP leg's plain RTP to everyone.
webrtc="with RTP"
if [ -n "${WEBRTC_PORT_MIN:-}${WEBRTC_PORT_MAX:-}" ]; then
  webrtc_min="$(port_number WEBRTC_PORT_MIN "${WEBRTC_PORT_MIN:-}")" || exit 1
  webrtc_max="$(port_number WEBRTC_PORT_MAX "${WEBRTC_PORT_MAX:-}")" || exit 1
  port_range WEBRTC_PORT "$webrtc_min" "$webrtc_max" "$rtp_min-$rtp_max" 10000-20000 32768-60999
  export WEBRTC_PORT_MIN="$webrtc_min" WEBRTC_PORT_MAX="$webrtc_max"
  webrtc="$webrtc_min-$webrtc_max"
fi

[ -n "${HOST_IP:-}" ] || fail "HOST_IP is not set"
ext_file="${EXT_IP_FILE:-/etc/node-meta/ext-ip}"
ext="$("$bb" tr -d '[:space:]' < "$ext_file")" || fail "cannot read $ext_file"
[ -n "$ext" ] || fail "no public address in $ext_file"

# A peer inside SIP_LOCAL_NETS is told the private address. Every other peer
# is told the public one.
export SIP_BIND_IP="$HOST_IP"
export SIP_EXTERNAL_IP="$ext"

# The API has no token, so it listens on the private address only. The node
# itself is always on the list: the worker, the probe and the preStop hook
# come from there. Behind the token proxy (components/engine-api-token) it
# listens on the loopback address only, and the proxy takes the private one.
if [ -n "${ENGINE_API_LISTEN:-}" ]; then
  case "$ENGINE_API_LISTEN" in
    127.0.0.1:*) ;;
    *) fail "ENGINE_API_LISTEN must be on 127.0.0.1: voiceblender has no token of its own" ;;
  esac
  export HTTP_ADDR="$ENGINE_API_LISTEN"
  export ALLOWED_IPS="127.0.0.1"
else
  export HTTP_ADDR="$HOST_IP:${ENGINE_API_PORT:-8080}"
  api_list="$(flat "${ALLOWED_IPS:-}")"
  export ALLOWED_IPS="${api_list:+$api_list,}$HOST_IP"
fi

# The From host of calls out. An SBC may check it.
if [ -z "${SIP_DOMAIN:-}" ] && [ -n "${PIPECAT_SIP_FROM_DOMAIN:-}" ]; then
  export SIP_DOMAIN="$PIPECAT_SIP_FROM_DOMAIN"
fi

# voiceblender will not start a TLS listener without a certificate.
if [ -n "${SIP_TLS_PORT:-}" ] && [ -z "${SIP_TLS_CERT:-}" ]; then
  for dir in /etc/sip-tls /etc/node-meta/sip-tls; do
    if [ -s "$dir/tls.crt" ] && [ -s "$dir/tls.key" ]; then
      export SIP_TLS_CERT="$dir/tls.crt" SIP_TLS_KEY="$dir/tls.key"
      break
    fi
  done
  [ -n "${SIP_TLS_CERT:-}" ] || fail "SIP_TLS_PORT is set and there is no certificate"
fi

# The SBC's CA, from the optional ConfigMap sbc-ca (key ca.crt). With it the
# engine checks the SBC's certificate on calls out; the system's own CAs are
# kept beside it. Turning checks off as well would make the file do nothing.
ca_file="${SBC_CA_FILE:-/etc/sbc-ca/ca.crt}"
if [ -z "${SIP_TLS_CA_FILE:-}" ] && [ -s "$ca_file" ]; then
  export SIP_TLS_CA_FILE="$ca_file"
fi
insecure="$(printf '%s' "${SIP_TLS_INSECURE_SKIP_VERIFY:-}" | "$bb" tr 'A-Z' 'a-z')"
case "$insecure" in
  true | 1 | yes | on) insecure=yes ;;
  *) insecure=no ;;
esac
# components/engine-pool: every certificate is checked.
if [ "${ENGINE_TLS_CHECKS_REQUIRED:-}" = "true" ] && [ "$insecure" = yes ]; then
  fail "SIP_TLS_INSECURE_SKIP_VERIFY is on, and this pool checks every certificate (ENGINE_TLS_CHECKS_REQUIRED). Give it the SBC's CA (ConfigMap sbc-ca) instead"
fi
if [ -n "${SIP_TLS_CA_FILE:-}" ] && [ "$insecure" = yes ]; then
  fail "SIP_TLS_CA_FILE is set and SIP_TLS_INSECURE_SKIP_VERIFY is on: the engine would check no certificate. Turn SIP_TLS_INSECURE_SKIP_VERIFY off"
fi

export INSTANCE_ID="${NODE_NAME:-$HOST_IP}"

echo "start: voiceblender on $HOST_IP (public $ext), SIP ${SIP_PORT:-5060}, TLS ${SIP_TLS_PORT:-off} (${SIP_TLS_CERT:-no certificate}), RTP ${RTP_PORT_MIN:-?}-${RTP_PORT_MAX:-?}, WebRTC $webrtc, Deepgram $DEEPGRAM_BASE_URL (mip_opt_out $DEEPGRAM_MIP_OPT_OUT)"
# exec: voiceblender must be process 1 to get the pod's signals.
exec voiceblender
