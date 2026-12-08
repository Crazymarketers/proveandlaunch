# identity

Who someone is and what they may do. Owns businesses (tenants), users, sessions, sign-in, MFA, invitations,
password resets, self-serve sign-up and the role/permission rules. Every other module depends on it; it depends on none.

## Public surface

| File | What other code uses it for |
| --- | --- |
| `permissions.ts` | Roles, `can()`/`assertCan()` (the only permission checks), role-assignment rules |
| `directory.ts` | Read/write businesses, users, invitations and profiles from another module, in the caller's transaction |
| `sessions.ts` | Create, look up and revoke sessions (hashed tokens, 8 h absolute, 30 min idle) |
| `login.ts` | Sign-in with lockout, TOTP or recovery code, first-time MFA setup, forced password change |
| `two-step.ts` | Your own two-step status, and turning it off (current password + code, throttled, audited, other devices signed out, email notice) |
| `passwords.ts` | Argon2id (WASM) hashing and the new-password rules (12+ characters) |
| `totp.ts` | RFC 6238 codes and otpauth URLs |
| `invitations.ts`, `signup.ts`, `password-reset.ts`, `staff-logins.ts`, `first-admin.ts` | The account flows |
| `errors.ts` | `ForbiddenError`, `UnauthenticatedError` |

## Tables (`identity` schema)

`tenants`, `users`, `sessions`, `invitations`, `login_attempts`, `password_resets`, `recovery_codes`, `signups`.
Pre-login lookups go through `security definer` functions (for example `identity.login_lookup`, `identity.invitation_lookup`)
so the anonymous context never reads the tables directly.

## Events

Publishes `user.joined`. (Most team events are published by `business` and `admin`, which call into this module.)
Consumes none.

## Rules this module enforces

- Nobody changes their own role. Owners assign Marketing lead, Marketing member and Sales; only the super admin assigns owners.
- MFA is required for super admin and owners before a full session exists. Anyone can turn their own two-step off from their settings; if their role or business requires it, the next sign-in asks them to set it up again.
- Tokens (session, invite, reset, sign-up) are random; only their SHA-256 hash is stored.
- Sign-up and reset never reveal whether an email already has an account.

Tests: `tests/identity/`, `tests/security/`.
