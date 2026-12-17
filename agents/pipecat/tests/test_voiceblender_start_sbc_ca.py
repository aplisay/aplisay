"""The SBC's CA in start.sh: the optional ConfigMap sbc-ca, and certificate
checks."""

from __future__ import annotations

import pytest

from test_voiceblender_start_script import assert_refused, start  # noqa: F401


# The SBC's CA (ConfigMap sbc-ca, mounted at /etc/sbc-ca, here SBC_CA_FILE).


@pytest.fixture
def ca_start(start, tmp_path):
    (tmp_path / "bin" / "voiceblender").write_text(
        '#!/bin/sh\necho "voiceblender started SIP_TLS_CA_FILE=${SIP_TLS_CA_FILE:-none}"\n'
    )
    ca = tmp_path / "ca.crt"
    ca.write_text("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n")

    def run(with_ca: bool, **changes):
        path = str(ca) if with_ca else str(tmp_path / "no-such-ca.crt")
        return start(SBC_CA_FILE=path, **changes)

    return run, str(ca)


def test_no_ca_changes_nothing(ca_start):
    run, _ = ca_start
    code, out = run(False)
    assert code == 0, out
    assert "SIP_TLS_CA_FILE=none" in out


def test_the_ca_is_used_when_mounted(ca_start):
    run, ca = ca_start
    code, out = run(True)
    assert code == 0, out
    assert f"SIP_TLS_CA_FILE={ca}" in out


@pytest.mark.parametrize("value", ["true", "TRUE", "1", "yes", "on"])
def test_the_ca_with_checks_off_is_refused(ca_start, value):
    run, _ = ca_start
    assert_refused(
        run(True, SIP_TLS_INSECURE_SKIP_VERIFY=value),
        "SIP_TLS_CA_FILE is set and SIP_TLS_INSECURE_SKIP_VERIFY is on",
    )


def test_checks_off_alone_still_starts(ca_start):
    # A pod that runs with checks off today must still start after a roll.
    run, _ = ca_start
    code, out = run(False, SIP_TLS_INSECURE_SKIP_VERIFY="true")
    assert code == 0, out


def test_a_ca_file_set_by_hand_is_kept(ca_start):
    run, _ = ca_start
    code, out = run(True, SIP_TLS_CA_FILE="/etc/own/ca.pem")
    assert code == 0, out
    assert "SIP_TLS_CA_FILE=/etc/own/ca.pem" in out


# components/engine-pool sets ENGINE_TLS_CHECKS_REQUIRED.


@pytest.mark.parametrize("with_ca", [False, True])
def test_the_engine_pool_refuses_checks_off(ca_start, with_ca):
    run, _ = ca_start
    assert_refused(
        run(with_ca, ENGINE_TLS_CHECKS_REQUIRED="true", SIP_TLS_INSECURE_SKIP_VERIFY="yes"),
        "this pool checks every certificate",
    )


def test_the_engine_pool_starts_with_checks_on(ca_start):
    run, _ = ca_start
    code, out = run(True, ENGINE_TLS_CHECKS_REQUIRED="true")
    assert code == 0, out


def test_the_engine_pool_component_requires_checks():
    from test_voiceblender_start_script import OVERLAY

    text = (OVERLAY.parent.parent / "components" / "engine-pool" / "kustomization.yaml").read_text()
    assert 'ENGINE_TLS_CHECKS_REQUIRED: "true"' in text
