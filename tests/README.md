# tests

Vitest suites run against a real Postgres (`npm test`). `helpers/global-setup.ts` creates a fresh test database with the
two roles, applies every migration and installs the context key; tests then connect as the app role, so row-level
security is really exercised. Set `TEST_SUPERUSER_URL` if your Postgres isn't at `postgres://postgres@localhost:54329`.

| Folder | What it proves |
| --- | --- |
| `db/` | RLS on every tenant table, the signed context, migrations |
| `security/`, `identity/` | Sessions, sign-in, MFA, lockout, passwords, permissions and role rules |
| `architecture/` | Module boundaries (no SQL across schemas), integrations and engines boundaries |
| one folder per module | That module's commands, permissions, isolation and events |
| `loop/` | The research → sales → learning loop end to end, through events |
| `helpers/` | Database setup, fixtures, fake engines and webhooks, the `server-only` stub |

Rules from `CLAUDE.md`: tenant isolation and permission tests come first and must pass before a feature merges.
Engine services have their own Python tests under `engines/` (run separately).
