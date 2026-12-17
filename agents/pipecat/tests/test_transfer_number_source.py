"""The Pipecat worker refuses a transfer whose number the model supplies."""

import pytest

from pipecat_aplisay.function_handler import _resolve_inputs


def _transfer(number: dict) -> dict:
    return {
        "name": "transfer",
        "implementation": "builtin",
        "platform": "transfer",
        "input_schema": {"properties": {"number": number}},
    }


@pytest.mark.parametrize("number", [{"type": "string"}, {"type": "string", "source": "generated"}])
def test_number_from_the_model_is_refused(number):
    with pytest.raises(PermissionError):
        _resolve_inputs(_transfer(number), {"number": "+442079460999"}, {}, {})


def test_static_number_is_used_and_the_model_cannot_change_it():
    resolved = _resolve_inputs(
        _transfer({"type": "string", "source": "static", "from": "+442079460810"}),
        {"number": "+442079460999"}, {}, {},
    )
    assert resolved["number"] == "+442079460810"
