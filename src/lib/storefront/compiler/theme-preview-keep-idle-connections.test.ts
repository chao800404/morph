// @vitest-environment node
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { themePreviewKeepIdleConnectionsPluginSource } from "./theme-preview-keep-idle-connections";

/** Runs the emitted source as the generated container config does. */
function loadPlugin() {
  return new Function(
    `return (${themePreviewKeepIdleConnectionsPluginSource()});`,
  )() as {
    name: string;
    apply?: string;
    configureServer(server: { httpServer: unknown }): void;
  };
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe("the Live Preview dev server's idle kept-alive connections", () => {
  it("never closes one itself, for a dev server it serves", () => {
    const plugin = loadPlugin();
    expect(plugin.name).toBe("morph-preview-keep-idle-connections");
    expect(plugin.apply).toBe("serve");
    const httpServer = http.createServer();
    expect(httpServer.keepAliveTimeout).toBe(5_000);
    plugin.configureServer({ httpServer });
    expect(httpServer.keepAliveTimeout).toBe(0);
    // Only the idle timeout: a slow or stuck request is still bounded.
    expect(httpServer.headersTimeout).toBe(http.createServer().headersTimeout);
    expect(httpServer.requestTimeout).toBe(http.createServer().requestTimeout);
  });

  it("leaves a middleware-mode or HTTP/2 server alone", () => {
    const plugin = loadPlugin();
    expect(() => plugin.configureServer({ httpServer: null })).not.toThrow();
    const http2Like = {};
    plugin.configureServer({ httpServer: http2Like });
    expect(http2Like).toEqual({});
  });

  it("keeps an idle connection open past Node's own 5 s close", async () => {
    const httpServer = http.createServer((_req, res) => res.end("ok"));
    servers.push(httpServer);
    loadPlugin().configureServer({ httpServer });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;

    const socket = net.connect(port, "127.0.0.1");
    let closedAt: number | null = null;
    socket.on("close", () => {
      closedAt = Date.now();
    });
    let received = "";
    let onData: (() => void) | null = null;
    socket.on("data", (chunk) => {
      received += chunk.toString();
      onData?.();
    });
    /** Resolves once `received` holds one whole response: headers, then "ok". */
    const wholeResponse = () =>
      new Promise<string>((resolve) => {
        const check = () => {
          if (/^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\nok$/.test(received)) {
            onData = null;
            resolve(received);
          }
        };
        onData = check;
        check();
      });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
    // The idle time starts once the first response is fully received.
    await wholeResponse();
    await new Promise((resolve) => setTimeout(resolve, 6_500));
    expect(closedAt).toBeNull();
    // The same connection still carries the next request, as the
    // container's connection pool will send it, and answers it whole.
    received = "";
    socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    const second = await wholeResponse();
    expect(second).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(second.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(1);
    await new Promise<void>((resolve) => {
      if (socket.destroyed) resolve();
      else socket.once("close", () => resolve());
    });
  }, 15_000);
});
