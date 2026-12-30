/** Refusals of a change to the external hosts, shown to the admin as they are. */

export class ExternalHostConflictError extends Error {
  readonly code = "EXTERNAL_HOST_VERSION_CONFLICT";
  constructor() {
    super("Someone else just changed this host. Refresh and try again");
    this.name = "ExternalHostConflictError";
  }
}

export class ExternalHostLimitError extends Error {
  readonly code = "EXTERNAL_HOST_LIMIT_REACHED";
  constructor(limit: number) {
    super(`A site can have at most ${limit} allowed hosts`);
    this.name = "ExternalHostLimitError";
  }
}
