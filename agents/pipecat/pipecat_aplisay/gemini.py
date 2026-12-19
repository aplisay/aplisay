"""Gemini Live rows on the Pipecat worker: the row's model id, the retired id it
replaces and the option mapping. The service subclass is in gemini_service.py;
the tests are in tests/test_gemini_live.py."""

from __future__ import annotations

from typing import Optional

from .pipeline_model_ids import is_pipeline_model_id
from .realtime_context import DTMF_MESSAGE  # noqa: F401  (every realtime row uses it)

#: The Gemini Live row both workers offer (the segment after ``pipecat:``), and
#: the target of the retired alias below. Google shuts it down on 2027-03-31.
GEMINI_LIVE_MODEL_ID = "google/gemini-2.5-flash-native-audio-preview-12-2025"

#: Live rows that take the agent's language as the session's language code.
#: Google's 2.5 native-audio models do not support one; these do.
LANGUAGE_CODE_MODEL_IDS: frozenset[str] = frozenset({"google/gemini-live-1", "google/gemini-4-live"})

#: Retired ids an agent may still be saved on, mapped to the id it runs as.
#: Google shut ``gemini-2.0-flash-exp`` down on 2025-12-09. This worker never
#: passed the id to the service, so it ran Pipecat's default Live model under
#: that name (the LiveKit worker did send the retired id). Mirrors
#: PIPECAT_MODEL_ALIASES in lib/models/pipecat.js.
MODEL_ALIASES: dict[str, str] = {"google/gemini-2.0-flash-exp": GEMINI_LIVE_MODEL_ID}

#: Pipecat's own default, kept as the platform default for the row.
GEMINI_LIVE_DEFAULT_VOICE = "Charon"


def is_gemini_live_model_id(model_id: Optional[str]) -> bool:
    """A ``google/`` realtime row (segment after ``pipecat:``)."""
    model_id = model_id or ""
    return model_id.split("/", 1)[0].lower() == "google" and not is_pipeline_model_id(model_id)


def takes_language_code(model_id: Optional[str]) -> bool:
    return (model_id or "") in LANGUAGE_CODE_MODEL_IDS


def gemini_live_voice(agent: dict) -> str:
    """``options.tts.voice``, else Pipecat's default voice."""
    options = (agent or {}).get("options") or {}
    voice = (options.get("tts") or {}).get("voice")
    if isinstance(voice, str) and voice.strip():
        return voice.strip()
    return GEMINI_LIVE_DEFAULT_VOICE
