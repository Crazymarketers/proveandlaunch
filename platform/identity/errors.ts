/**
 * Authorization errors thrown by permission checks and session lookups. Pages turn them into the permission-denied
 * state or a redirect to sign-in.
 */

/** The actor is signed in but lacks the permission. Carries the permission name for logs. */
export class ForbiddenError extends Error {
  constructor(public readonly permission: string, message = "You don't have access to this.") {
    super(message);
    this.name = "ForbiddenError";
  }
}
/** Nobody is signed in, or the session has expired. */
export class UnauthenticatedError extends Error {
  constructor() {
    super("Please sign in.");
    this.name = "UnauthenticatedError";
  }
}
/**
 * Another account took this mailbox or username between our check and the insert (two owners, or an owner and a
 * sign-up, at the same moment). The database refuses the second one (the users_one_per_mailbox trigger and the unique
 * keys, 0088); this turns that refusal into something a command can answer in plain words instead of an error screen
 * that the problem list would count as a code bug (finding S-204).
 */
export class AccountExists extends Error {
  constructor() {
    super("This email or username was just taken by another account. Use another one.");
    this.name = "AccountExists";
  }
}

/** Whether a database error is a unique refusal on identity.users (Postgres 23505 on one of its keys or the 0088 trigger). */
export function isAccountClash(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string } | null;
  return !!err && err.code === "23505" && typeof err.constraint === "string" && err.constraint.startsWith("users_");
}
