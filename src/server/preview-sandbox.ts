import { reservePreviewTunnelSlots } from "./preview-tunnel";
import { parseSleepAfterMs } from "./preview-idle";
import { PreviewSocketGrants } from "./preview-socket-grants";
import { env } from "cloudflare:workers";
import { Sandbox } from "@cloudflare/sandbox";
import { refusePreviewEgress } from "@/lib/storefront/service/preview-egress-policy";
import type { PreviewViteCacheSavePlan } from "@/lib/storefront/compiler/preview-vite-cache";
import {
  PREVIEW_VITE_CACHE_SAVE_DELAY_MS,
  PreviewViteCacheSaver,
} from "./preview-vite-cache-saver";
import {
  answerContainerFileTransfer,
  ContainerFileTransfers,
  type ContainerTransferFile,
} from "@/lib/storefront/service/container-file-transfer";
import {
  checkPreviewStartAttempt,
  claimPreviewStartAttempt,
  endPreviewStartAttempts,
  type PreviewStartAttemptStatus,
} from "@/lib/storefront/compiler/preview-start-attempt-guard";

/**
 * The Durable Object class Live Preview containers run under.
 *
 * The same SDK and image as the build and deploy containers, bound separately
 * so that each use has a policy of its own. A preview runs Theme code for as
 * long as someone is editing, so it starts with no internet
 * (`enableInternet = false`, part of the container's start configuration, so
 * there is no moment it runs with more), and its HTTP and HTTPS requests go
 * to `refusePreviewEgress`, which refuses them all but one kind: a start
 * reading its own files before any Theme code runs (container-file-transfer.ts).
 * `interceptHttps` puts a CA
 * of the container's own into it, so an HTTPS request reaches the refusal
 * rather than failing its handshake.
 *
 * The SDK applies this interception before every container start, a restart
 * included; see `ContainerProxy` in the Worker entry, without which none of
 * it takes effect.
 *
 * WebSockets from a `pv-` host (#214 P4, addendum A5/A6): the Worker marks a
 * verified upgrade with its grant. The SDK still makes the container socket
 * exactly as before, its inflight and activity bookkeeping included; this
 * class relays that socket to the browser under the grant's lease, keeps
 * which grants it relays, and closes them on a pushed revocation. An upgrade
 * without a grant (the dev-only SDK passthrough) is the SDK's, unchanged.
 *
 * It also names the current preview start (auto-retry v2, §3), in its
 * storage: `claimPreviewStart`, `checkPreviewStart`, `endPreviewStarts`.
 * These touch no container.
 */
type PreviewSandboxLifecycle = {
  inflightRequests?: number;
  sleepAfter?: string | number;
  sleepAfterMs?: number;
  client?: { busy?: boolean } | null;
};

export { parseSleepAfterMs, PREVIEW_VITE_CACHE_SAVE_DELAY_MS };

export class PreviewSandbox extends Sandbox {
  private lastRealActivityAt = Date.now();
  private readonly fileTransfers = new ContainerFileTransfers();
  private readonly viteCache = new PreviewViteCacheSaver(this, {
    bucket: () => (env as unknown as TransferBindings).R2_BUCKET,
    running: () => this.ctx.container?.running === true,
  });

  constructor(...args: ConstructorParameters<typeof Sandbox>) {
    // Reattaching to a running container does not call onStart.
    if (args[0]?.container?.running)
      reservePreviewTunnelSlots(args[0].container);
    super(...args);
  }

  private markRealActivity(now = Date.now()) {
    this.lastRealActivityAt = now;
  }

  override async onStart() {
    this.markRealActivity();
    this.fileTransfers.containerStarted();
    // Starting a container invalidates any previous port handles.
    reservePreviewTunnelSlots(this.ctx.container);
    await super.onStart();
  }

  override async setSleepAfter(sleepAfter: string | number): Promise<void> {
    this.markRealActivity();
    return super.setSleepAfter(sleepAfter);
  }

  override onStop(params: Parameters<Sandbox["onStop"]>[0]) {
    (this as unknown as PreviewSandboxLifecycle).inflightRequests = 0;
    this.fileTransfers.seal();
    this.viteCache.cancel();
    return super.onStop(params);
  }

  /**
   * Recovers leaked `inflightRequests` caused when the SDK's
   * `forwardPreviewRequest` `pipeTo().finally(...)` is dropped on a canceled
   * HTTP request. While `inflightRequests > 0`, `@cloudflare/containers`
   * `isActivityExpired()` renews `sleepAfterMs` on every 3-minute alarm tick
   * indefinitely. If no WebSocket relay is open, no RPC session is busy, and no
   * real activity has arrived within `sleepAfter`, clear the leaked counter
   * and let `super.alarm()` expire the container immediately.
   */
  override async alarm(alarmProps: Parameters<Sandbox["alarm"]>[0]) {
    const lifecycle = this as unknown as PreviewSandboxLifecycle;
    const now = Date.now();
    if (lifecycle.client?.busy) {
      this.markRealActivity(now);
    } else {
      const inflight = lifecycle.inflightRequests ?? 0;
      const budgetMs = parseSleepAfterMs(lifecycle.sleepAfter);
      const idleMs = now - this.lastRealActivityAt;
      if (
        this.ctx.container?.running &&
        inflight > 0 &&
        !this.socketGrants.open &&
        idleMs >= budgetMs
      ) {
        console.warn(
          JSON.stringify({
            event: "preview_sandbox_leaked_inflight_recovered",
            leakedInflight: inflight,
            idleMs,
            budgetMs,
          }),
        );
        lifecycle.inflightRequests = 0;
        lifecycle.sleepAfterMs = this.lastRealActivityAt + budgetMs;
      }
    }
    return super.alarm(alarmProps);
  }

  enableInternet = false;
  interceptHttps = true;

  private readonly socketGrants = new PreviewSocketGrants(() =>
    this.markRealActivity(),
  );

  override async fetch(request: Request): Promise<Response> {
    return this.socketGrants.fetch(request, (forwarded) =>
      super.fetch(forwarded),
    );
  }

  /** A pushed revocation (A6); see `PreviewSocketGrants.close`. */
  async closePreviewGrants(grantIds: readonly string[]): Promise<number> {
    return this.socketGrants.close(grantIds);
  }

  /**
   * These three are `PreviewContainer`'s. Here because a session is asked for it by name and
   * an RPC stub has every method until it is called.
   */
  async startWithPackages(_installKey: string): Promise<void> {}
  async wake(): Promise<void> {}
  async keepSiteSoon(): Promise<void> {}

  /**
   * A start request for this preview claims it (auto-retry v2, §3): from
   * now on it is the current start, and every earlier one is superseded.
   * Returns the claim's number, which the start registers as the
   * workspace's owner in the container's fence ledger (user, 2026-11-24).
   * See `preview-start-attempt-guard.ts`.
   */
  async claimPreviewStart(input: {
    attemptId: string;
    deadlineAt: number;
  }): Promise<{ seq: number }> {
    return claimPreviewStartAttempt(this.ctx.storage, input);
  }

  /**
   * Whether a start is still the current one; asked before a retry is sent
   * (with `next`, the retry's own attempt, which then becomes current) and
   * before any success is answered.
   */
  async checkPreviewStart(input: {
    attemptId: string;
    next?: string;
  }): Promise<PreviewStartAttemptStatus> {
    return checkPreviewStartAttempt(this.ctx.storage, input, Date.now());
  }

  /**
   * Lets this container read these files, once, before any Theme code runs in
   * it. Null where it may not: the start writes them instead. These three
   * touch no container.
   */
  async openFileTransfer(
    files: readonly ContainerTransferFile[],
  ): Promise<string | null> {
    return this.fileTransfers.open(files, Date.now());
  }

  async resolveFileTransfer(
    token: string,
    first: number,
    last: number,
  ): Promise<readonly ContainerTransferFile[] | null> {
    return this.fileTransfers.resolve(token, first, last, Date.now());
  }

  /** Called before Theme code runs, whether or not a transfer was opened. */
  async sealFileTransfers(): Promise<void> {
    this.fileTransfers.seal();
  }

  /**
   * Keeps the Vite cache of the dev server that just started, for this
   * preview's next cold start. Answers at once.
   */
  async savePreviewViteCacheSoon(plan: PreviewViteCacheSavePlan): Promise<void> {
    this.ctx.waitUntil(this.viteCache.save(plan));
  }

  /** The preview was stopped: no start in flight may bring it back. */
  async endPreviewStarts(): Promise<void> {
    this.viteCache.cancel();
    await endPreviewStartAttempts(this.ctx.storage);
  }
}

type TransferBindings = Readonly<{
  PreviewSandbox: DurableObjectNamespace<PreviewSandbox>;
  R2_BUCKET?: R2Bucket;
}>;

// Assigned, not declared as `static outbound = …`: the handler is registered
// by the inherited static setter, which a class field would bypass by
// defining a property of its own, leaving the container with no handler.
PreviewSandbox.outbound = async (request, env, ctx) => {
  const { PreviewSandbox: namespace, R2_BUCKET: bucket } =
    env as unknown as TransferBindings;
  const answered = await answerContainerFileTransfer(request, {
    // The object of the container that asks, never one the request names.
    resolve: async (token, first, last) =>
      namespace
        .get(namespace.idFromString(ctx.containerId))
        .resolveFileTransfer(token, first, last),
    get: async (key) => (await bucket?.get(key)) ?? null,
  });
  return answered ?? refusePreviewEgress(request, ctx.containerId);
};
