"""Pipeline model registry — section 4.2 of docs/livekit-agent-architecture.md.

The contract calls for a single source of truth in the handler tree. The JS side
(``lib/models/pipecat.js``) is the canonical list; this Python copy is mirrored by
hand because the worker is in a different language. Keep the two in sync until
they're unified via a shared schema (e.g. via a generated JSON manifest).
"""

PIPELINE_MODEL_IDS: frozenset[str] = frozenset(
    {
        "openai/gpt-4o-mini",
        "openai/gpt-4o",
        "openai/gpt-6-luna",
        "google/gemini-2.5-flash",
        "google/gemini-4-neon",
        "google/gemini-4-hydrogen",
        "google/gemini-4-carbon",
        "anthropic/claude-haiku-5-5",
        "anthropic/claude-fable-5-2",
        "xai/grok-4.20-0309-non-reasoning",
        "xai/grok-4.3",
        # Retired, not offered (RETIRED_PIPELINE_MODEL_IDS in lib/models/pipecat.js).
        # Kept so an agent saved on one is not run as a realtime model.
        "openai/gpt-5-mini",
        "google/gemini-2.0-flash",
        "anthropic/claude-sonnet-4-5",
    }
)

#: OpenAI pipeline models sent ``reasoning_effort: "none"``. On Chat Completions
#: gpt-6-luna calls functions only at that effort.
OPENAI_NO_REASONING_MODELS: frozenset[str] = frozenset({"gpt-6-luna"})


def is_pipeline_model_id(model_id: str) -> bool:
    return model_id in PIPELINE_MODEL_IDS
