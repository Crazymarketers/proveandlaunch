# SPDX-License-Identifier: AGPL-3.0-only
"""MiroFish engine service (AGPL-3.0, published with engines/mirofish). HTTP only; ProveAndLaunch never imports it."""
import os
from pathlib import Path

from engine_service import create_app
from runner import SCENARIOS, health_checks

SOURCE_URL = "https://github.com/Crazymarketers/proveandlaunch/tree/main/engines/mirofish"

app = create_app("mirofish", SCENARIOS, Path(os.environ.get("ENGINE_PINNED_FILE", "/app/PINNED")), SOURCE_URL,
                 health_checks=health_checks)
