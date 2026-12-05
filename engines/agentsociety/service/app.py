# SPDX-License-Identifier: Apache-2.0
"""AgentSociety (agentsociety2) engine service (HTTP only; ProveAndLaunch never imports this)."""
import os
from pathlib import Path

from engine_service import create_app
from runner import SCENARIOS

SOURCE_URL = "https://github.com/Crazymarketers/proveandlaunch/tree/main/engines/agentsociety"

app = create_app("agentsociety", SCENARIOS, Path(os.environ.get("ENGINE_PINNED_FILE", "/app/PINNED")), SOURCE_URL)
