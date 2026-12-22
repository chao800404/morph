/**
 * "Container failed to start", as it reaches the transport over Durable
 * Object RPC: the message only, with at most the SDK's class name folded in
 * front ("SandboxError: Container failed to start: ..."; round 3, formal 1c).
 *
 * The containers library reaches its start only for a container that is
 * not running (`startContainerIfNotRunning`), and this failure leaves it
 * stopped with the call's connection destroyed. The SDK's next call opens
 * a new connection, and that starts a container again: one that would hold
 * nothing of this start, not its staging in /tmp nor a workspace. So after
 * it the start makes no container call at all (not its own staging
 * clean-up, not the fail-closed marker): the fence ledger already refuses
 * to trust a workspace without a proven commit (`fenceLedgerVouchesFor`).
 *
 * Only for what to skip afterwards. It is not a retry signal: this failure
 * stays off the allow-list (user, 2026-11-24; preview-start-retry.ts).
 */
const CONTAINER_FAILED_TO_START =
  /^(?:[A-Za-z]*Error: )?Container failed to start\b/;

/**
 * The platform's two admission refusals, as SDK 0.12.7-0.12.14 pass them on
 * verbatim in a ContainerUnavailableError (CONTAINER_UNAVAILABLE_SIGNATURES),
 * with at most that class name folded in front over Durable Object RPC.
 * The whole message, anchored at both ends, case-insensitive (the SDK
 * lowercases before it matches). Same hazard as above: the failed
 * connection is destroyed, and the next call's connection starts a
 * container (handoff/2026-11-24/container-unavailable-classification.md).
 *
 * Only these two (user, 2026-11-24): not the error's code, which the SDK
 * also uses after a container ran, not the HTTP path's "available at this
 * time", not a start timeout. Only for what to skip afterwards, never a
 * retry signal: the allow-list (preview-start-retry.ts) is unchanged. A
 * future SDK that rewords them misses here, which is today's behaviour.
 */
const CONTAINER_ADMISSION_REFUSED =
  /^(?:ContainerUnavailableError: )?(?:there is no container instance that can be provided to this durable object|maximum number of running container instances exceeded)$/i;

/** Why the container is gone after `error`, or null: calls may go on. */
export function containerStartFailure(
  error: unknown,
): "container-failed-to-start" | "container-admission-refused" | null {
  if (!(error instanceof Error)) return null;
  if (CONTAINER_FAILED_TO_START.test(error.message)) {
    return "container-failed-to-start";
  }
  if (CONTAINER_ADMISSION_REFUSED.test(error.message)) {
    return "container-admission-refused";
  }
  return null;
}

export function isContainerStartFailure(error: unknown): boolean {
  return containerStartFailure(error) !== null;
}
