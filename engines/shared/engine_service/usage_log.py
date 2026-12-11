# SPDX-License-Identifier: Apache-2.0
"""JSON-line logs on stdout. Never pass prompts, completions or keys in here."""
from __future__ import annotations

import json
import sys
import time


def emit(event: str, **fields) -> None:
    """Writes one usage event as a JSON line to stdout, for the service's logs. Never prompts or answers."""
    line = {"event": event, "ts": round(time.time(), 3), **fields}
    sys.stdout.write(json.dumps(line, default=str) + "\n")
    sys.stdout.flush()
