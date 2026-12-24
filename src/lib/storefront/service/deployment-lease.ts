/**
 * Mutual exclusion over a storefront's deployments.
 *
 * The activation CAS guards one write — the moment `active_release_id` moves —
 * and the deploy that follows sits outside it. Two publishes therefore
 * interleave: A claims the pointer and stalls uploading, B reads the pointer A
 * just wrote, passes its own CAS on that value, deploys and finishes, then A's
 * upload lands. The pointer names B's release and the Worker runs A's. Nothing
 * fails, and nothing in D1 records the disagreement.
 *
 * Fencing the deploy sink would be the other answer, but the sink is
 * Cloudflare's Worker upload API and it will not reject a stale writer. So the
 * exclusion has to happen before the deploy starts.
 *
 * A holder whose request died never releases its lease, so an expired lease
 * can be taken over, but only while that cannot hurt. A lease has two phases:
 *
 * - `preparing`: checking, provisioning, uploading a version that serves
 *   nobody. Nothing here reaches a visitor or the site's data, so an expired
 *   lease in this phase may be taken over.
 * - `switching`: from the holder's `beginSwitch` on. Never taken over.
 *
 * `beginSwitch` is one conditional write that succeeds only for the current
 * holder, so an old holder that turns out to be alive, only slow, stops there.
 * That is why its expiry needs no renewal while it uploads.
 */

/** How long a `preparing` lease is held before another may take it over. */
export const DEPLOYMENT_LEASE_TTL_MS = 10 * 60 * 1000;

export type DeploymentLeasePorts = Readonly<{
  /**
   * Claims the storefront's deployment slot, returning whether it was taken.
   *
   * Must be a single conditional write: reading the current holder and then
   * overwriting it reintroduces exactly the race this exists to close.
   * An existing owner may be displaced only past `expiresAt` and only while
   * its lease is still `preparing`. Past `beginSwitch` it MUST NOT be: the
   * external deployment sink cannot fence it, so it needs verified recovery.
   */
  acquire(args: {
    storefrontId: string;
    owner: string;
    expiresAt: number;
    now: number;
  }): Promise<boolean>;
  /**
   * Moves the lease from `preparing` to `switching`, returning false when
   * `owner` no longer holds it. One conditional write, like `acquire`.
   */
  beginSwitch(args: { storefrontId: string; owner: string }): Promise<boolean>;
  /** Releases only if still held by `owner`, so an expired holder cannot. */
  release(args: { storefrontId: string; owner: string }): Promise<void>;
  /**
   * Lets the work outlive the request that asked for it (`waitUntil`).
   *
   * A browser that closes its page cancels the request, and Cloudflare then
   * stops it wherever it was — after the deployment, before the release —
   * and the storefront stayed locked. With this it has up to 30 seconds more
   * to finish. Given before the claim, so nothing is held without it.
   */
  keepAlive?(work: Promise<unknown>): void;
}>;

/** What the operation holding the lease is given. */
export type HeldDeploymentLease = Readonly<{
  /**
   * Must be awaited before the first step that changes what the site serves
   * or its data: a site migration, the release pointer, the Worker's live
   * script. Throws `DeploymentLeaseLostError` when the lease was taken over
   * meanwhile; the caller must then stop. Later calls repeat the first answer.
   */
  beginSwitch(): Promise<void>;
}>;

/**
 * The lease ran out and another deployment took it over before this one had
 * changed anything on the site.
 */
export class DeploymentLeaseLostError extends Error {
  constructor() {
    super(DEPLOYMENT_LEASE_LOST_MESSAGE);
    this.name = "DeploymentLeaseLostError";
  }
}

export const DEPLOYMENT_LEASE_LOST_MESSAGE =
  "This deployment took too long and another one took over. It changed nothing on the site.";

export const DEPLOYMENT_LEASE_BUSY_MESSAGE =
  "Another deployment of this site is running. If it was interrupted, try again in 10 minutes; if it is still refused then, it stopped while going live and an operator must check the site.";

export type DeploymentLeaseResult<T> =
  { acquired: true; value: T } | { acquired: false };

/**
 * Runs `operation` while holding the storefront's deployment lease.
 *
 * The lease is released even when the operation throws: a deployment that
 * settles still has to hand the storefront back. A process crash instead
 * leaves the owner in place: until the lease expires when it was still
 * preparing, until verified recovery when it was already switching.
 */
export function withDeploymentLease<T>(
  args: DeploymentLeaseRun<T>,
): Promise<DeploymentLeaseResult<T>> {
  let begin!: () => void;
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const work = begun.then(() => runUnderLease(args));
  // The caller gets the failure; the kept copy only has to settle.
  args.ports.keepAlive?.(
    work.then(
      () => undefined,
      () => undefined,
    ),
  );
  begin();
  return work;
}

type DeploymentLeaseRun<T> = {
  storefrontId: string;
  owner: string;
  ports: DeploymentLeasePorts;
  now?: number;
  ttlMs?: number;
  operation: (lease: HeldDeploymentLease) => Promise<T>;
};

async function runUnderLease<T>({
  storefrontId,
  owner,
  ports,
  now = Date.now(),
  ttlMs = DEPLOYMENT_LEASE_TTL_MS,
  operation,
}: DeploymentLeaseRun<T>): Promise<DeploymentLeaseResult<T>> {
  const acquired = await ports.acquire({
    storefrontId,
    owner,
    expiresAt: now + ttlMs,
    now,
  });
  if (!acquired) return { acquired: false };

  let switching: Promise<void> | undefined;
  const lease: HeldDeploymentLease = {
    beginSwitch: () =>
      (switching ??= ports.beginSwitch({ storefrontId, owner }).then((held) => {
        if (!held) throw new DeploymentLeaseLostError();
      })),
  };

  try {
    return { acquired: true, value: await operation(lease) };
  } finally {
    await ports.release({ storefrontId, owner });
  }
}
