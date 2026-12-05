# SPDX-License-Identifier: Apache-2.0
from engine_service import mock_model


def schema_body(schema):
    return {"model": "m", "messages": [], "response_format": {"type": "json_schema",
                                                              "json_schema": {"name": "X", "schema": schema}}}


def test_json_schema_reply_is_a_minimal_valid_instance():
    import json
    schema = {"type": "object", "required": ["items", "name", "n", "ok", "child", "kind"],
              "properties": {"items": {"type": "array", "items": {"type": "string"}},
                             "name": {"type": "string"}, "n": {"type": "integer"}, "ok": {"type": "boolean"},
                             "child": {"$ref": "#/$defs/C"}, "kind": {"enum": ["a", "b"]},
                             "opt": {"type": "string"}},
              "$defs": {"C": {"type": "object", "required": ["v"], "properties": {"v": {"anyOf": [
                  {"type": "null"}, {"type": "number"}]}}}}}
    reply = json.loads(mock_model.chat(schema_body(schema))["choices"][0]["message"]["content"])
    assert reply == {"items": [], "name": "", "n": 0, "ok": False, "child": {"v": None}, "kind": "a"}


def test_json_object_and_text_replies_unchanged():
    assert mock_model.chat({"response_format": {"type": "json_object"}})["choices"][0]["message"]["content"] == "{}"
    assert mock_model.chat({})["choices"][0]["message"]["content"] == "OK"
