# SPDX-License-Identifier: AGPL-3.0-only
"""Our own memory for the MiroFish engine: a Zep-compatible client over Graphiti and Neo4j, self-hosted."""
from .client import GraphitiZep

__all__ = ["GraphitiZep"]
from .runtime import configured, current_client, enabled, namespace_for, open_for_run, take_neo4j_password  # noqa: E402

__all__ += ["configured", "current_client", "enabled", "namespace_for", "open_for_run", "take_neo4j_password"]
