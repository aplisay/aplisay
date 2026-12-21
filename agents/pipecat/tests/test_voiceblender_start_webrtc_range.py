"""Browser legs' own port range in start.sh: optional, and clear of the range
of SIP calls, which must never be open to everyone."""

from __future__ import annotations

import re

import pytest

from test_voiceblender_start_script import CONFIGMAP, OVERLAY, UNSET, assert_refused, start  # noqa: F401

STAGING = OVERLAY.parents[1] / "do-staging" / "kustomization.yaml"


def test_the_overlay_default_shares_the_audio_range(start):
    for name in ("WEBRTC_PORT_MIN", "WEBRTC_PORT_MAX"):
        assert f'{name}: ""' in CONFIGMAP.read_text()
    code, out = start(WEBRTC_PORT_MIN="", WEBRTC_PORT_MAX="")
    assert code == 0, out
    assert "WebRTC with RTP" in out


def test_unset_starts(start):
    code, out = start(WEBRTC_PORT_MIN=UNSET, WEBRTC_PORT_MAX=UNSET)
    assert code == 0, out


def test_the_staging_ranges_start(start):
    ports = dict(re.findall(r'path: /data/(\w+_PORT_M\w+)\n\s+value: "(\d+)"', STAGING.read_text()))
    assert set(ports) == {"RTP_PORT_MIN", "RTP_PORT_MAX", "WEBRTC_PORT_MIN", "WEBRTC_PORT_MAX"}
    code, out = start(**ports)
    assert code == 0, out
    assert f"WebRTC {ports['WEBRTC_PORT_MIN']}-{ports['WEBRTC_PORT_MAX']}" in out


@pytest.mark.parametrize(
    "lo, hi, reason",
    [
        pytest.param("22000", "23999", "overlaps 22000-23999", id="the audio range itself"),
        pytest.param("23999", "27999", "overlaps 22000-23999", id="its last port"),
        pytest.param("21000", "22000", "overlaps 22000-23999", id="its first port"),
        pytest.param("20001", "29999", "overlaps 22000-23999", id="around it"),
        pytest.param("19000", "21000", "overlaps 10000-20000", id="sipbridge's range"),
        pytest.param("30000", "33000", "overlaps 32768-60999", id="the kernel's ports"),
        pytest.param("27999", "24000", "is not a range", id="upside down"),
        pytest.param("24000", "70000", "is not a range", id="above 65535"),
        pytest.param("24k", "27999", "WEBRTC_PORT_MIN must be a port number", id="not a number"),
        pytest.param("24000", "", "WEBRTC_PORT_MAX must be a port number", id="only the first"),
        pytest.param(UNSET, "27999", "WEBRTC_PORT_MIN must be a port number", id="only the last"),
    ],
)
def test_refuses(start, lo, hi, reason):
    assert_refused(start(WEBRTC_PORT_MIN=lo, WEBRTC_PORT_MAX=hi), reason)
