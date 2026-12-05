"""TinyTroupe `ad_test` scenario for the engine service (see the engines design, "Contract additions for the research
adapters"). The service registers SCENARIOS; `ad_test(inputs, ctx)` is the entry point."""
from __future__ import annotations

from .core import run_ad_test
from .inputs import AdTestInputs


def ad_test(inputs: AdTestInputs, ctx) -> dict:
    # TinyTroupe is imported only here, inside the run's child process, pointed at the service's metering gateway.
    """Scenario entry point: runs the Ad test with the TinyTroupe agent backend."""
    from .driver import TinyTroupeAgents

    return run_ad_test(inputs, ctx, TinyTroupeAgents(ctx))


try:  # The engine service scaffold (engines/shared/engine_service) may not be installed yet.
    from engine_service import ScenarioSpec  # type: ignore

    SCENARIOS = {"ad_test": ScenarioSpec(run=ad_test, inputs=AdTestInputs)}
except ImportError:  # pragma: no cover
    SCENARIOS = {}
