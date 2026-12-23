/**
 * Refusals of a vault write that the admin renders. Thrown by the DAL and
 * service, turned into `fail(...)` by the server functions.
 */

export const SECRET_VERSION_CONFLICT = "SECRET_VERSION_CONFLICT";
export const SECRET_LIMIT_REACHED = "SECRET_LIMIT_REACHED";

/**
 * The value changed since the editor read it: another administrator set,
 * replaced or cleared it, or the name already has a value when adding.
 */
export class StorefrontSecretConflictError extends Error {
  readonly code = SECRET_VERSION_CONFLICT;
  constructor() {
    super("Someone else just changed this secret. Refresh and try again");
    this.name = "StorefrontSecretConflictError";
  }
}

export class StorefrontSecretLimitError extends Error {
  readonly code = SECRET_LIMIT_REACHED;
  constructor(limit: number) {
    super(`Each environment can store at most ${limit} secrets`);
    this.name = "StorefrontSecretLimitError";
  }
}
