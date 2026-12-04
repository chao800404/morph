/**
 * The Live Preview's Vite dev server never closes an idle kept-alive
 * connection itself; the client does, or the server's close() does.
 *
 * The Worker reaches the container's Vite through workerd's container
 * connection pool, which keeps an idle connection for 5 s. Node's server
 * closes one after the same 5 s, so a request the pool sends on a connection
 * Node is closing is lost: "Network connection lost.", which the Sandbox SDK
 * answers with `500 Container suddenly disconnected, try again`
 * (cloudflare/workerd#8628, open; its workaround is a server keep-alive above
 * the pool's). A slow cold start widens that window: with the container's CPU
 * saturated, Node's event loop runs seconds late and its overdue idle timers
 * close, at one instant, connections the pool has already sent requests on.
 * Staging (2026-12-03) saw exactly that: a burst of module reads and the
 * readiness probe failed together while the requests already being answered
 * completed.
 *
 * The same choice the local preview sidecar makes for workerd's pool
 * (local-preview-sidecar.ts) and Miniflare makes for its loopback server. Only
 * the idle keep-alive timeout is off: headersTimeout and requestTimeout are
 * unchanged, and Vite's close() still destroys every open socket.
 *
 * Emitted as source for the generated container config, like the preview's
 * other plugins (theme-preview-request-trace.ts).
 */
export function themePreviewKeepIdleConnectionsPluginSource(): string {
  return `{
  name: "morph-preview-keep-idle-connections",
  apply: "serve",
  configureServer(server) {
    const httpServer = server.httpServer;
    // A middleware-mode or HTTP/2 server has no keep-alive timeout to change.
    if (httpServer && "keepAliveTimeout" in httpServer) {
      httpServer.keepAliveTimeout = 0;
    }
  },
}`;
}
