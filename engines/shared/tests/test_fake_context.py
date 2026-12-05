# SPDX-License-Identifier: Apache-2.0
import sample_scenarios
from engine_service.testing import fake_context


def test_fake_context_runs_a_scenario_as_a_plain_function():
    ctx = fake_context(llm=lambda messages: "scripted:" + messages[-1]["content"])
    try:
        result = sample_scenarios.echo(sample_scenarios.SampleInputs(calls=2, text="hey"), ctx)
        assert result == {"replies": ["scripted:hey", "scripted:hey"]}
        assert ctx.phases == ["call_0", "call_1"] and ctx.partials == [{"done": 1}, {"done": 2}]
        assert ctx.last_partial() == {"done": 2}
        ctx.stop_flag.set()
        assert ctx.should_stop() is True
    finally:
        ctx.close()


def test_fake_context_assets(tmp_path):
    p = tmp_path / "ad.png"
    p.write_bytes(b"\x89PNG\r\n\x1a\n")
    ctx = fake_context(inputs_assets=[p])
    try:
        assert sample_scenarios.list_assets(sample_scenarios.SampleInputs(), ctx) == {"assets": [[0, "image/png", 8]]}
    finally:
        ctx.close()
