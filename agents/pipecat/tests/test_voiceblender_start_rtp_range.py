"""voiceblender's audio range in start.sh: it must not overlap sipbridge's
range on the same host (10000-20000) or the kernel's ports (32768-60999)."""

from __future__ import annotations

import pytest

from test_voiceblender_start_script import CONFIGMAP, UNSET, assert_refused, start  # noqa: F401


def test_the_overlay_default_range_starts(start):
    import re as _re

    text = CONFIGMAP.read_text()
    lo = _re.search(r'RTP_PORT_MIN: "(\d+)"', text).group(1)
    hi = _re.search(r'RTP_PORT_MAX: "(\d+)"', text).group(1)
    code, out = start(RTP_PORT_MIN=lo, RTP_PORT_MAX=hi)
    assert code == 0, out


@pytest.mark.parametrize(
    "lo, hi, reason",
    [
        pytest.param("10000", "20000", "overlaps 10000-20000", id="the old default"),
        pytest.param("19000", "21000", "overlaps 10000-20000", id="the top of sipbridge's range"),
        pytest.param("9000", "10000", "overlaps 10000-20000", id="the bottom of sipbridge's range"),
        pytest.param("32000", "33000", "overlaps 32768-60999", id="the kernel's ports"),
        pytest.param("60999", "61000", "overlaps 32768-60999", id="the top of the kernel's ports"),
        pytest.param("5000", "65000", "overlaps 10000-20000", id="around both"),
        pytest.param("24000", "23000", "is not a range", id="upside down"),
        pytest.param("80", "90", "is not a range", id="below 1024"),
        pytest.param("22000", "70000", "is not a range", id="above 65535"),
        pytest.param("22k", "23999", "must be a port number", id="not a number"),
        pytest.param(UNSET, "23999", "must be a port number", id="unset: the engine's own default"),
    ],
)
def test_refuses_an_audio_range_that_overlaps(start, lo, hi, reason):
    assert_refused(start(RTP_PORT_MIN=lo, RTP_PORT_MAX=hi), reason)


@pytest.mark.parametrize(
    "lo, hi",
    [("22000", "23999"), ("20001", "32767"), ("61000", "65535"), ("01024", "01100")],
)
def test_takes_a_range_clear_of_both(start, lo, hi):
    code, out = start(RTP_PORT_MIN=lo, RTP_PORT_MAX=hi)
    assert code == 0, out
