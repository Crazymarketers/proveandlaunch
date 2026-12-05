# SPDX-License-Identifier: Apache-2.0
"""Starts a real service process with secrets in its environment (as compose does) and runs parent_environ.

Used by test_child_cannot_read_parent_environ. Prints the run's JSON body.
"""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from fastapi.testclient import TestClient  # noqa: E402

import sample_scenarios  # noqa: E402
from engine_service import create_app  # noqa: E402


def main() -> None:
    pinned = Path(sys.argv[1])
    app = create_app("test", sample_scenarios.SCENARIOS, pinned, "https://example.test/src", gateway_port=0)
    tenant = "11111111-1111-4111-8111-111111111111"
    headers = {"Authorization": "Bearer " + "t" * 40, "X-Tenant-Id": tenant}
    with TestClient(app) as c:
        rid = c.post("/runs", json={"tenant_id": tenant, "scenario": "parent_environ"}, headers=headers).json()["run_id"]
        for _ in range(200):
            body = c.get(f"/runs/{rid}", headers=headers).json()
            if body["status"] not in ("running", "queued", "created"):
                break
            time.sleep(0.1)
    print(json.dumps(body))


if __name__ == "__main__":
    main()
