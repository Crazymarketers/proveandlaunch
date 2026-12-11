# SPDX-License-Identifier: Apache-2.0
"""Keep the service's own secrets away from the engine code it runs.

Run processes share the service's user id, so scrubbing their environment is not enough: they could read
/proc/<parent>/environ, which still holds what the service started with. Marking the service process
non-dumpable makes its /proc files readable by root only, and popping the secrets from os.environ keeps them
out of anything the service starts later.
"""
from __future__ import annotations

import ctypes
import os
import sys

PR_SET_DUMPABLE = 4

# Secrets the engine code must never see. The real LLM key stays with the gateway in the parent process.
SCRUBBED_ENV = ("LLM_API_KEY", "ENGINE_SERVICE_TOKEN", "OPENAI_API_KEY", "AZURE_OPENAI_KEY", "AZURE_OPENAI_API_KEY",
                "ANTHROPIC_API_KEY")


def scrub_environ() -> None:
    """Removes service secrets from the environment before engine code runs, so upstream code can't read or leak them."""
    for name in SCRUBBED_ENV:
        os.environ.pop(name, None)


def harden_service_process() -> None:
    """Call once in the service process after settings are read."""
    scrub_environ()
    if sys.platform.startswith("linux"):
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
        except (OSError, AttributeError):
            pass
