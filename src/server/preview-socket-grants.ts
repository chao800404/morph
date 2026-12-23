import { env } from "cloudflare:workers";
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

/**
 * The WebSockets a Live Preview's Durable Object relays from a `pv-` host
 * (#214 P4, addendum A5/A6), for either container class.
 *
 * The Worker marks a verified upgrade with its grant. The class opens the
 * container's socket its own way (`open`); this relays it to the browser
 * under the grant's lease, keeps which grants it relays, and closes them on
 * a pushed revocation.
 */
export class PreviewSocketGrants {
  /** The relayed sockets, by the grant each was opened with. */
  private readonly sockets = new Map<string, Set<PreviewSocketRelay>>();
  /**
   * Grants revoked by a push, kept 2·L (A6): a socket registered after its
   * grant's notice is refused, whatever its handshake saw.
   */
  private readonly revoked = new Map<string, number>();

  constructor(
    /** A request, or a socket being opened. */
    private readonly onActivity: () => void,
    /** A frame relayed on an open socket. */
    private readonly onFrame: () => void = onActivity,
  ) {}

  /** Whether any relayed socket is open. */
  get open(): boolean {
    return this.sockets.size > 0;
  }

  async fetch(
    request: Request,
    open: (request: Request) => Promise<Response>,
  ): Promise<Response> {
    const grantId = request.headers.get(PREVIEW_SOCKET_GRANT_HEADER);
    const previewHost = request.headers.get(PREVIEW_SOCKET_HOST_HEADER);
    const forwarded = withoutPreviewSocketHeaders(request);
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      grantId === null
    ) {
      this.onActivity();
      return open(forwarded);
    }
    if (!previewHost) return refused(403);
    this.pruneRevoked();
    if (this.revoked.has(grantId)) return refused(403);

    this.onActivity();
    const response = await open(forwarded);
    const container = response.webSocket;
    if (response.status !== 101 || !container) return response;
    if (this.revoked.has(grantId)) {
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

    const sockets = this.sockets.get(grantId) ?? new Set();
    this.sockets.set(grantId, sockets);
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
      onActivity: this.onFrame,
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
        if (sockets.size === 0) this.sockets.delete(grantId);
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
  close(grantIds: readonly string[]): number {
    const now = Date.now();
    let closed = 0;
    for (const grantId of grantIds) {
      this.revoked.set(grantId, now);
      for (const relay of [...(this.sockets.get(grantId) ?? [])]) {
        relay.notice();
        closed += 1;
      }
    }
    this.pruneRevoked(now);
    return closed;
  }

  private pruneRevoked(now = Date.now()) {
    for (const [grantId, at] of this.revoked) {
      if (now - at > 2 * PREVIEW_SOCKET_LEASE_MS) this.revoked.delete(grantId);
    }
  }
}

function refused(status: number): Response {
  return new Response("Preview access required.", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}
