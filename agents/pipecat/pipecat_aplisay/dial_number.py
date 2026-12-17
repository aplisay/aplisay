"""The number a call out or a transfer dials.

A copy of ``lib/dial-number.js`` in llm-agent, tested against the same cases
(``tests/fixtures/dial-numbers.json`` at the repo root). A destination is a
phone number: an optional ``+`` and digits, with spaces, ``-``, ``.`` and
brackets allowed in between. Anything else, such as a ``sip:`` address, is
not a destination. The digits are kept as given, not put in E.164 form.
"""

import re
from typing import Any, Optional

MAX_DIAL_DIGITS = 20

_SEPARATORS = re.compile(r"[\s\-.()]")
# [0-9], not \d: \d also matches digits of other scripts.
_DIALABLE = re.compile(r"\+?[0-9]{1,%d}" % MAX_DIAL_DIGITS)


def dial_number(raw: Any) -> Optional[str]:
    """The number to dial, or None when ``raw`` is not a phone number."""
    if isinstance(raw, bool) or not isinstance(raw, (str, int)):
        return None
    cleaned = _SEPARATORS.sub("", str(raw).strip())
    return cleaned if _DIALABLE.fullmatch(cleaned) else None
