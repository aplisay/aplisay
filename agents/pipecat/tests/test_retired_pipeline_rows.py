"""Retired pipeline ids and the GPT-6 Luna row.

A retired id is no longer offered (lib/models/pipecat.js) but stays a pipeline
id here, so an agent saved on one is not run as a realtime model.
"""

from __future__ import annotations

import pytest

from pipecat_aplisay.gemini import is_gemini_live_model_id
from pipecat_aplisay.pipeline_model_ids import is_pipeline_model_id
from pipecat_aplisay.voice_mode import resolve_voice_mode
from pipecat_aplisay.voice_session import build_pipeline_llm

RETIRED = [
    "openai/gpt-5-mini",
    "google/gemini-2.0-flash",
    "anthropic/claude-sonnet-4-5",
    "openai/gpt-4o-mini",
    "openai/gpt-4o",
]


@pytest.mark.parametrize("model_id", RETIRED)
def test_a_retired_id_still_runs_as_a_pipeline(model_id):
    assert is_pipeline_model_id(model_id) is True
    assert resolve_voice_mode(f"pipecat:{model_id}") == "pipeline"


def test_a_retired_google_id_is_not_read_as_gemini_live():
    assert is_gemini_live_model_id("google/gemini-2.0-flash") is False


def test_gpt_6_luna_is_a_pipeline_row():
    assert resolve_voice_mode("pipecat:openai/gpt-6-luna") == "pipeline"


def test_gpt_6_luna_is_sent_reasoning_effort_none(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    llm = build_pipeline_llm("openai/gpt-6-luna", "You are terse.")
    params = llm.build_chat_completion_params({"messages": []})
    assert params["model"] == "gpt-6-luna"
    assert params["reasoning_effort"] == "none"


def test_other_openai_rows_are_sent_no_reasoning_effort(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    params = build_pipeline_llm("openai/gpt-4o-mini", "You are terse.").build_chat_completion_params({"messages": []})
    assert params["model"] == "gpt-4o-mini"
    assert "reasoning_effort" not in params
