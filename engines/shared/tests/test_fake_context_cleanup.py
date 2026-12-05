# SPDX-License-Identifier: Apache-2.0
"""A scenario run in-process may chdir into its workdir and set env vars (real runs get their own process).
close() must undo both, or the next test spawns a run from a deleted directory."""
import os

from engine_service.testing import fake_context


def test_close_restores_the_working_directory_and_environment():
    before_cwd, before_env = os.getcwd(), dict(os.environ)
    ctx = fake_context()
    os.chdir(ctx.workdir)
    os.environ["SCENARIO_SET_THIS"] = "1"
    ctx.close()
    assert os.getcwd() == before_cwd
    assert "SCENARIO_SET_THIS" not in os.environ
    assert dict(os.environ) == before_env
    assert not ctx.workdir.exists()


def test_a_scripted_model_that_returns_none_falls_back_to_the_schema_shaped_mock_reply():
    """Prompts a scripted model doesn't know (e.g. a memory library's own extraction) still get valid JSON."""
    import json
    import urllib.request

    ctx = fake_context(llm=lambda messages: None)
    try:
        schema = {"type": "object", "properties": {"nodes": {"type": "array"}}, "required": ["nodes"]}
        body = {"model": "m", "messages": [{"role": "user", "content": "extract"}],
                "response_format": {"type": "json_schema", "json_schema": {"name": "x", "schema": schema}}}
        req = urllib.request.Request(ctx.llm_base_url + "/chat/completions", data=json.dumps(body).encode(),
                                     headers={"content-type": "application/json"})
        reply = json.loads(urllib.request.urlopen(req).read())
        assert json.loads(reply["choices"][0]["message"]["content"]) == {"nodes": []}
    finally:
        ctx.close()


def test_scripted_chat_leaves_unknown_prompts_to_the_mock_model():
    from engine_service.research.testing import ScriptedChat, scripted_llm

    llm = scripted_llm(ScriptedChat())
    assert llm([{"role": "system", "content": "Extract entities. Output a \"message\" field."},
                {"role": "user", "content": "text"}]) is None
    assert ScriptedChat().complete("anything", "else") == "{}"  # direct callers still get JSON
