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
