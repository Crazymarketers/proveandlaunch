# Department head planner (LangGraph)

The planner behind each hired agent's department head (Run Stage 2, `products/run/agents/planner.ts`). It turns an agent's
industry, result and skills into the tasks for one planning cycle. Built on [LangGraph](https://pypi.org/project/langgraph/)
1.2.25 (MIT, the open-source library only, not the paid LangGraph Platform).

## What it sees and keeps

- **In:** the trigger (`daily`, `weekly`, …), industry, result and the agent's skill versions. Nothing about any
  customer, patient or conversation, so no masking or BAA is needed. Unknown fields are refused (422).
- **Out:** proposed tasks `{ skill, action, input, confidence }`, at most 50.
- **Kept:** nothing. Durable state lives in the app's database and queue (`agents.runs`, `agents.tasks`, `agents.jobs`).
  The app checks every proposal against the agent's own skills, then runs the policy check and the autonomy engine
  before anything happens. If this service is down or answers badly, the app uses the same plan built into its code.

## Run it

```bash
docker build -t agents-orchestrator services/agents-orchestrator
docker run --rm -p 127.0.0.1:8210:8000 -e ORCHESTRATOR_TOKEN=$(openssl rand -hex 32) agents-orchestrator
```

Then set `ASSISTANT_LANGGRAPH_URL=http://127.0.0.1:8210` for the app (a Worker variable in production, where the
address must be https behind a gateway) and paste the same token on **Console → Integrations → Personal assistant
tools → LangGraph**. The app reads it from the vault for each plan. Without a token of at least 32 characters the
service refuses every plan.

## Test it

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-test.txt && .venv/bin/python -m pytest -q tests
```

## Still owed

- A production host (the same open question as the research engines and the assistant services).
- Model-based planning (ranking tasks by the agent's own results) is a later step; it would only ever see the same
  non-personal input.
