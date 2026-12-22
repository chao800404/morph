import { reservePreviewTunnelSlots } from "./preview-tunnel";
import { env } from "cloudflare:workers";
import { Sandbox } from "@cloudflare/sandbox";
import { storefrontPreviewAccessDal } from "@/lib/storefront/dal/storefront-preview-access.dal";
import { reverifyPreviewAccessGrant } from "@/lib/storefront/service/preview-access/preview-access";
import { PREVIEW_SOCKET_LEASE_MS } from "@/lib/storefront/service/preview-access/preview-socket-lease";
import {
  previewLeaseEventsEnabled,
  previewLeaseVerifiedReporter,
} from "@/lib/storefront/service/preview-access/preview-socket-lease-events";
import {
  PREVIEW_SOCKET_GRANT_HEADER,
  PREVIEW_SOCKET_HOST_HEADER,
  type PreviewSocketRelay,
  type RelaySocket,
  relayPreviewSocket,
  withoutPreviewSocketHeaders,
} from "@/lib/storefront/service/preview-access/preview-socket-relay";
import { refusePreviewEgress } from "@/lib/storefront/service/preview-egress-policy";
import {
  savePreviewViteCache,
  type PreviewViteCacheSavePlan,
} from "@/lib/storefront/compiler/preview-vite-cache";
import { r2PreviewViteCacheStore } from "@/lib/storefront/compiler/r2-preview-vite-cache-store";
import {
  answerPreviewFileTransfer,
  PreviewFileTransfers,
  type PreviewTransferFile,
} from "@/lib/storefront/service/preview-file-transfer";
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
 * reading its own files before any Theme code runs (preview-file-transfer.ts).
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
const DEFAULT_PREVIEW_SLEEP_AFTER_MS = 10 * 60_000;

type PreviewSandboxLifecycle = {
  inflightRequests?: number;
  sleepAfter?: string | number;
  sleepAfterMs?: number;
  client?: { busy?: boolean } | null;
};

/**
 * Parses `@cloudflare/containers` `sleepAfter` values into milliseconds.
 * Numeric values are seconds (matching `parseTimeExpression`); invalid or
 * non-positive values fall back to `fallbackMs`.
 */
export function parseSleepAfterMs(
  value: string | number | undefined,
  fallbackMs = DEFAULT_PREVIEW_SLEEP_AFTER_MS,
): number {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value * 1000 : fallbackMs;
  }
  if (typeof value === "string") {
    const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
    if (!match) return fallbackMs;
    const amount = Number.parseFloat(match[1]!);
    if (!Number.isFinite(amount) || amount <= 0) return fallbackMs;
    const unit = match[2]!.toLowerCase();
    const factor =
      unit === "ms"
        ? 1
        : unit === "s"
          ? 1_000
          : unit === "m"
            ? 60_000
            : unit === "h"
              ? 3_600_000
              : 86_400_000;
    return amount * factor;
  }
  return fallbackMs;
}

/** After the first page asked for what it needs, and its bundling settled. */
export const PREVIEW_VITE_CACHE_SAVE_DELAY_MS = 25_000;

export class PreviewSandbox extends Sandbox {
  private lastRealActivityAt = Date.now();
  private readonly fileTransfers = new PreviewFileTransfers();
  /** The cache save that is due or running; a newer start replaces it. */
  private viteCacheSave: PreviewViteCacheSavePlan | null = null;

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
    this.viteCacheSave = null;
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
        this.previewSockets.size === 0 &&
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

  /** The relayed sockets, by the grant each was opened with. */
  private readonly previewSockets = new Map<string, Set<PreviewSocketRelay>>();
  /**
   * Grants revoked by a push, kept 2·L (A6): a socket registered after its
   * grant's notice is refused, whatever its handshake saw.
   */
  private readonly previewRevoked = new Map<string, number>();

  override async fetch(request: Request): Promise<Response> {
    const grantId = request.headers.get(PREVIEW_SOCKET_GRANT_HEADER);
    const previewHost = request.headers.get(PREVIEW_SOCKET_HOST_HEADER);
    const forwarded = withoutPreviewSocketHeaders(request);
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      grantId === null
    ) {
      this.markRealActivity();
      return super.fetch(forwarded);
    }
    if (!previewHost) return refused(403);
    this.pruneRevoked();
    if (this.previewRevoked.has(grantId)) return refused(403);

    this.markRealActivity();
    const response = await super.fetch(forwarded);
    const container = response.webSocket;
    if (response.status !== 101 || !container) return response;
    if (this.previewRevoked.has(grantId)) {
      container.accept();
      container.close(1000, "Preview access ended.");
      return refused(403);
    }
    // From compatibility date 2026-03-17 workerd delivers binary frames as
    // Blob unless a socket asks otherwise before accept(); the relay forwards
    // strings and ArrayBuffers only, in order, so both sides ask for
    // ArrayBuffer (the A7 probe met the Blob default on the real path).
    container.binaryType = "arraybuffer";
    container.accept();
    const [client, server] = Object.values(new WebSocketPair()) as [
      WebSocket,
      WebSocket,
    ];
    server.binaryType = "arraybuffer";
    server.accept();

    const sockets = this.previewSockets.get(grantId) ?? new Set();
    this.previewSockets.set(grantId, sockets);
    // Diagnostics only, off by default (preview-socket-lease-events.ts).
    const onVerified = previewLeaseEventsEnabled(
      env as unknown as Record<string, unknown>,
    )
      ? previewLeaseVerifiedReporter({
          connectionId: crypto.randomUUID(),
          grantId,
          path: new URL(request.url).pathname,
        })
      : undefined;
    const relay = relayPreviewSocket({
      browser: server as unknown as RelaySocket,
      container: container as unknown as RelaySocket,
      now: () => Date.now(),
      onActivity: () => this.markRealActivity(),
      ...(onVerified ? { onVerified } : {}),
      verify: async () => {
        // Throws on a D1 error: the lease reads that as "unavailable".
        const result = await reverifyPreviewAccessGrant({
          dal: storefrontPreviewAccessDal,
          grantId,
          previewHost,
        });
        return result.ok ? "valid" : "revoked";
      },
      onEnd: () => {
        sockets.delete(relay);
        if (sockets.size === 0) this.previewSockets.delete(grantId);
      },
    });
    if (!relay.closed) sockets.add(relay);
    return new Response(null, {
      status: 101,
      headers: response.headers,
      webSocket: client,
    });
  }

  /**
   * A pushed revocation (A6): closes every socket relayed for these grants
   * with 4401 and refuses new ones for 2·L. Best effort by design; the lease
   * bounds a socket whose notice never arrives. Returns how many closed.
   */
  async closePreviewGrants(grantIds: readonly string[]): Promise<number> {
    const now = Date.now();
    let closed = 0;
    for (const grantId of grantIds) {
      this.previewRevoked.set(grantId, now);
      for (const relay of [...(this.previewSockets.get(grantId) ?? [])]) {
        relay.notice();
        closed += 1;
      }
    }
    this.pruneRevoked(now);
    return closed;
  }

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
  async openPreviewFileTransfer(
    files: readonly PreviewTransferFile[],
  ): Promise<string | null> {
    return this.fileTransfers.open(files, Date.now());
  }

  async resolvePreviewFileTransfer(
    token: string,
    index: number,
  ): Promise<PreviewTransferFile | null> {
    return this.fileTransfers.resolve(token, index, Date.now());
  }

  /** Called before Theme code runs, whether or not a transfer was opened. */
  async sealPreviewFileTransfers(): Promise<void> {
    this.fileTransfers.seal();
  }

  /**
   * Keeps the Vite cache of the dev server that just started, for this
   * preview's next cold start (preview-vite-cache.ts). Answers at once. Kept
   * in memory only: a save this object loses is made by a later start.
   */
  async savePreviewViteCacheSoon(plan: PreviewViteCacheSavePlan): Promise<void> {
    this.viteCacheSave = plan;
    this.ctx.waitUntil(this.saveViteCache(plan));
  }

  private async saveViteCache(plan: PreviewViteCacheSavePlan): Promise<void> {
    await new Promise((resolve) =>
      setTimeout(resolve, PREVIEW_VITE_CACHE_SAVE_DELAY_MS),
    );
    const bucket = (env as unknown as PreviewTransferBindings).R2_BUCKET;
    const wanted = () =>
      this.viteCacheSave === plan && this.ctx.container?.running === true;
    if (!bucket || !wanted()) return;
    const startedAt = Date.now();
    const result = await savePreviewViteCache(
      this,
      r2PreviewViteCacheStore(bucket),
      plan,
      { wanted },
    ).catch((error: unknown) => ({
      outcome: "failed",
      reason: String(error).slice(0, 200),
    }));
    if (this.viteCacheSave === plan) this.viteCacheSave = null;
    console.info(
      JSON.stringify({
        scope: "storefront.theme.preview.vite-cache",
        action: "save",
        ...result,
        ms: Date.now() - startedAt,
      }),
    );
  }

  /** The preview was stopped: no start in flight may bring it back. */
  async endPreviewStarts(): Promise<void> {
    this.viteCacheSave = null;
    await endPreviewStartAttempts(this.ctx.storage);
  }

  private pruneRevoked(now = Date.now()) {
    for (const [grantId, at] of this.previewRevoked) {
      if (now - at > 2 * PREVIEW_SOCKET_LEASE_MS) {
        this.previewRevoked.delete(grantId);
      }
    }
  }
}

type PreviewTransferBindings = Readonly<{
  PreviewSandbox: DurableObjectNamespace<PreviewSandbox>;
  R2_BUCKET?: R2Bucket;
}>;

function refused(status: number): Response {
  return new Response("Preview access required.", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

// Assigned, not declared as `static outbound = …`: the handler is registered
// by the inherited static setter, which a class field would bypass by
// defining a property of its own, leaving the container with no handler.
PreviewSandbox.outbound = async (request, env, ctx) => {
  const { PreviewSandbox: namespace, R2_BUCKET: bucket } =
    env as unknown as PreviewTransferBindings;
  const answered = await answerPreviewFileTransfer(request, {
    // The object of the container that asks, never one the request names.
    resolve: async (token, index) =>
      namespace
        .get(namespace.idFromString(ctx.containerId))
        .resolvePreviewFileTransfer(token, index),
    get: async (key) => (await bucket?.get(key)) ?? null,
  });
  return answered ?? refusePreviewEgress(request, ctx.containerId);
};
