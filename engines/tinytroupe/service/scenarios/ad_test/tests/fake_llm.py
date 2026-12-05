"""A tiny OpenAI-format server for driver tests: answers chat and embedding calls with fixed, well-formed replies.
No real model, no network beyond 127.0.0.1. It replies in TinyTroupe's action format, with a TALK carrying the JSON
our prompts ask for, followed by DONE."""
from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ANSWERS = {
    "stop_scrolling": {"stop_scrolling": 7, "emotion": "curious", "emotion_strength": 6, "trust": 5, "intent": 6, "differentiation": 4,
                       "objections": ["Price unclear"], "reject": False, "strength": "Clear promise", "weakness": "No proof", "first_reaction": "That got my attention."},
    "remembered": {"remembered": ["a1"]},
    "ranking": {"ranking": ["a1", "a3", "a2"], "changed_mind": False, "stance": "yes", "position": "I would try the first one.", "quote": "Show me proof."},
    "findings": {"findings": ["Needs a number to back the claim"], "survives": True},
    "top_fixes": {"scores": {k: {"score": 3, "why": "Adequate.", "evidence": ["headline"]} for k in ("hook", "relevance", "clarity", "offer", "trust", "differentiation", "cta", "execution")},
                  "top_fixes": ["Lead with the result"]},
    "what_changed": {"headline": "Every patient call answered", "body": "Answers missed calls in two rings.", "cta": "See how", "what_changed": ["Leads with the result"]},
}


def answer_for(text: str) -> str:
    # The latest of our prompts in the conversation decides the answer (earlier turns are in the history too).
    best, at = None, -1
    for key in ANSWERS:
        i = text.rfind(key)
        if i > at:
            best, at = key, i
    return json.dumps(ANSWERS[best]) if best else "I'd want to see a real customer story."


class Handler(BaseHTTPRequestHandler):
    calls: list[str] = []

    def log_message(self, *a):  # quiet
        pass

    def _send(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        Handler.calls.append(self.path)
        if self.path.endswith("/embeddings"):
            inputs = req.get("input") or [""]
            inputs = inputs if isinstance(inputs, list) else [inputs]
            return self._send({"object": "list", "data": [{"object": "embedding", "index": i, "embedding": [0.01] * 16} for i in range(len(inputs))],
                               "model": "fake-embed", "usage": {"prompt_tokens": 1, "total_tokens": 1}})
        msgs = req.get("messages", [])
        talk = answer_for(json.dumps([m for m in msgs if m.get("role") != "system"]))
        structured = req.get("response_format") is not None
        content = json.dumps({
            "reasoning": "fake",
            "action": {"type": "TALK", "content": talk, "target": ""},
            "actions": [{"type": "TALK", "content": talk, "target": ""}, {"type": "DONE", "content": "", "target": ""}],
            "cognitive_state": {"goals": "judge ads", "context": [], "attention": "the ad", "emotions": "calm"},
        }) if structured or "cognitive_state" in json.dumps(msgs)[:20000] else "An image of an ad with a headline."
        self._send({"id": "x", "object": "chat.completion", "created": int(time.time()), "model": req.get("model", "fake"),
                    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})


def start():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}/v1"
