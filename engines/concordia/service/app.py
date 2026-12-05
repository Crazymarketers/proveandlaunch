# SPDX-License-Identifier: Apache-2.0
"""Concordia engine service (HTTP only; ProveAndLaunch never imports this)."""
import os
from pathlib import Path

from engine_service import create_app
from runner import SCENARIOS

SOURCE_URL = "https://github.com/Crazymarketers/proveandlaunch/tree/main/engines/concordia"

app = create_app("concordia", SCENARIOS, Path(os.environ.get("ENGINE_PINNED_FILE", "/app/PINNED")), SOURCE_URL)
