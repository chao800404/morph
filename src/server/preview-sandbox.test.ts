// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The SDK needs the Workers runtime to load. This stand-in registers an
// outbound handler the way `@cloudflare/containers` does — through an
// inherited static accessor, keyed by class name — which is the mechanism a
// `static outbound = …` field would silently bypass. That the real SDK then
// applies it is checked against a real container, not here.
const registry = vi.hoisted(() => new Map<string, unknown>());
// The SDK's own fetch, which a test holds and releases: what the SDK does
// with a request is its business; what PreviewSandbox does around it is ours.
const sdk = vi.hoisted(() => ({
  fetch: vi.fn<(request: Request) => Promise<unknown>>(),
}));
const access = vi.hoisted(() => ({ reverify: vi.fn() }));
vi.mock("@cloudflare/sandbox", () => {
  /** The Durable Object's storage, as much of it as these tests reach. */
  const memoryStorage = () => {
    const values = new Map<string, unknown>();
    return {
      async get(key: string) {
        return structuredClone(values.get(key));
      },
      async put(key: string, value: unknown) {
        values.set(key, structuredClone(value));
      },
    };
  };
  class Sandbox {
    inflightRequests = 0;
    sleepAfter: string | number = "10m";
    sleepAfterMs = 0;
    client: { busy?: boolean } | null = null;
    activityExpiredCalls = 0;
    async onStart() {}
    async setSleepAfter(value: string | number) {
      this.sleepAfter = value;
      const ms =
        typeof value === "number"
          ? value * 1000
          : value.endsWith("m")
            ? Number.parseFloat(value) * 60_000
            : Number.parseFloat(value) * 1000;
      this.sleepAfterMs = Date.now() + ms;
    }
    onStop(_params: unknown) {}
    async alarm(_alarmProps?: unknown) {
      if (!this.ctx.container?.running) return;
      // Mirrors @cloudflare/containers isActivityExpired(): inflightRequests > 0
      // pins sleepAfterMs forward forever unless recovered.
      if (this.inflightRequests > 0) {
        const ms =
          typeof this.sleepAfter === "number"
            ? this.sleepAfter * 1000
            : this.sleepAfter.endsWith("m")
              ? Number.parseFloat(this.sleepAfter) * 60_000
              : 10 * 60_000;
        this.sleepAfterMs = Date.now() + ms;
        return;
      }
      if (this.sleepAfterMs <= Date.now()) {
        this.activityExpiredCalls += 1;
      }
    }
    ctx: {
      storage: ReturnType<typeof memoryStorage>;
      container?: { running: boolean; getTcpPort?: (port: number) => unknown };
    };
    constructor(ctx?: {
      storage: ReturnType<typeof memoryStorage>;
      container?: { running: boolean; getTcpPort?: (port: number) => unknown };
    }) {
      this.ctx = ctx ?? { storage: memoryStorage() };
    }
    static get outbound(): unknown {
      return registry.get(this.name);
    }
    static set outbound(handler: unknown) {
      registry.set(this.name, handler);
    }
    fetch(request: Request) {
      return sdk.fetch(request);
    }
  }
  return { Sandbox };
});
vi.mock("@/lib/storefront/service/preview-access/preview-access", () => ({
  reverifyPreviewAccessGrant: access.reverify,
}));

import { env } from "cloudflare:workers";
import { Sandbox } from "@cloudflare/sandbox";
// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../scripts/theme-runtime-wiring-scan.mjs";
import { PREVIEW_EGRESS_HEADER } from "@/lib/storefront/service/preview-egress-policy";
import {
  PREVIEW_LEASE_EVENTS_VAR,
  PREVIEW_LEASE_VERIFIED_PREFIX,
} from "@/lib/storefront/service/preview-access/preview-socket-lease-events";
import {
  parseSleepAfterMs,
  PREVIEW_VITE_CACHE_SAVE_DELAY_MS,
  PreviewSandbox,
} from "./preview-sandbox";

describe("the Live Preview container class", () => {
  it("registers its refusal as the class's outbound handler", async () => {
    // Registered through the inherited static setter. A `static outbound`
    // field would define its own property instead, and the SDK would find no
    // handler for the class.
    // Read from the registry, not the class: a field would still answer
    // `PreviewSandbox.outbound` while leaving the registry empty.
    const handler = registry.get("PreviewSandbox") as
      | ((...args: unknown[]) => Response)
      | undefined;
    expect(handler).toBeTypeOf("function");
    expect(Object.getOwnPropertyNames(PreviewSandbox)).not.toContain("outbound");
    const response = await handler!(
      new Request("https://api.example.com/"),
      {} as never,
      { containerId: "c", className: "PreviewSandbox" } as never,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(PREVIEW_EGRESS_HEADER)).toBeTruthy();
  });

  it("leaves the build and deploy class without one", () => {
    expect(Sandbox.outbound).toBeUndefined();
  });

  it("declares no internet and HTTPS interception", () => {
    // Instance fields exist only on a constructed Durable Object, which needs
    // a container runtime; the declaration is checked here, and the behaviour
    // in the Sandbox-transport check against a real container.
    const source = readFileSync("src/server/preview-sandbox.ts", "utf8");
    expect(source).toMatch(/^\s+enableInternet = false;$/m);
    expect(source).toMatch(/^\s+interceptHttps = true;$/m);
  });
});

describe("the session PreviewSandbox offers", () => {
  it("answers every optional method a start asks for", () => {
    // Its session is an RPC stub, which has every method until one is called:
    // `session.method?.()` does not skip what this class does not have.
    for (const method of [
      "startWithPackages",
      "openFileTransfer",
      "sealFileTransfers",
      "savePreviewViteCacheSoon",
      "keepSiteSoon",
      "claimPreviewStart",
      "checkPreviewStart",
      "endPreviewStarts",
    ]) {
      expect(
        (PreviewSandbox.prototype as unknown as Record<string, unknown>)[method],
        method,
      ).toBeTypeOf("function");
    }
  });
});

describe("the Worker's container configuration", () => {
  const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8")).value;

  it("binds PreviewSandbox with its own container and migration", () => {
    expect(config.durable_objects.bindings).toEqual(
      expect.arrayContaining([
        { name: "Sandbox", class_name: "Sandbox" },
        { name: "PreviewSandbox", class_name: "PreviewSandbox" },
      ]),
    );
    expect(
      config.containers.map((container: { class_name: string }) => container.class_name),
    ).toEqual(expect.arrayContaining(["Sandbox", "PreviewSandbox"]));
    expect(
      config.migrations.flatMap(
        (migration: { new_sqlite_classes?: string[] }) =>
          migration.new_sqlite_classes ?? [],
      ),
    ).toContain("PreviewSandbox");
  });

  it("exports the classes and ContainerProxy from the Worker entry", () => {
    const entry = readFileSync("src/server.ts", "utf8");
    expect(entry).toMatch(/export \{ PreviewSandbox \}/);
    expect(entry).toMatch(/export \{ ContainerProxy \}/);
  });
});

/** A Workers WebSocket stand-in. */
function fakeSocket() {
  const listeners: Record<string, Array<(event: unknown) => void>> = {};
  return {
    accepted: false,
    // workerd's default from compatibility date 2026-03-17.
    binaryType: "blob" as "blob" | "arraybuffer",
    acceptedAs: null as "blob" | "arraybuffer" | null,
    sent: [] as unknown[],
    closes: [] as Array<{ code?: number; reason?: string }>,
    accept() {
      this.accepted = true;
      this.acceptedAs = this.binaryType;
    },
    /** A binary frame arriving, as workerd hands it to `message`. */
    receiveBinary(bytes: number[]) {
      const data =
        this.binaryType === "arraybuffer"
          ? new Uint8Array(bytes).buffer
          : new Blob([new Uint8Array(bytes)]);
      (listeners.message ?? []).forEach((l) => l({ data }));
    },
    send(data: unknown) {
      this.sent.push(data);
    },
    close(code?: number, reason?: string) {
      this.closes.push({ code, reason });
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      (listeners[type] ??= []).push(listener);
    },
    emit(type: string, event: unknown) {
      (listeners[type] ?? []).forEach((l) => l(event));
    },
  };
}
type FakeSocket = ReturnType<typeof fakeSocket>;

describe("the Live Preview DO relays pv- sockets under their grant (#214 P4, A5/A6)", () => {
  const GRANT = "grant-1";
  const HOST = "pv-0123456789abcdef0123456789abcdef.preview.example.test";
  let pairs: Array<{ client: FakeSocket; server: FakeSocket }>;

  beforeEach(() => {
    pairs = [];
    sdk.fetch.mockReset();
    access.reverify.mockReset();
    access.reverify.mockResolvedValue({ ok: true });
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0: FakeSocket;
        1: FakeSocket;
        constructor() {
          const client = fakeSocket();
          const server = fakeSocket();
          pairs.push({ client, server });
          this[0] = client;
          this[1] = server;
        }
      },
    );
    // Node's Response refuses 101; the Workers one carries a socket with it.
    const RealResponse = Response;
    vi.stubGlobal(
      "Response",
      class {
        status: number;
        headers: Headers;
        webSocket: unknown;
        body: unknown;
        constructor(
          body: unknown,
          init: {
            status?: number;
            headers?: HeadersInit;
            webSocket?: unknown;
          } = {},
        ) {
          this.body = body;
          this.status = init.status ?? 200;
          this.headers = new Headers(init.headers);
          this.webSocket = init.webSocket ?? null;
        }
        text() {
          return new RealResponse(this.body as string).text();
        }
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const sandbox = () =>
    new (
      PreviewSandbox as unknown as new () => InstanceType<typeof PreviewSandbox>
    )();
  const upgrade = (headers: Record<string, string> = {}) =>
    new Request(`https://${HOST}/socket`, {
      headers: {
        upgrade: "websocket",
        "x-morph-preview-grant": GRANT,
        "x-morph-preview-host": HOST,
        ...headers,
      },
    });
  const switched = (container: FakeSocket) => ({
    status: 101,
    headers: new Headers(),
    webSocket: container,
  });

  it("refuses to relay when the grant is revoked while the SDK is still opening the container socket", async () => {
    const container = fakeSocket();
    let release!: (value: unknown) => void;
    sdk.fetch.mockReturnValue(new Promise((resolve) => (release = resolve)));
    const object = sandbox();

    const answer = object.fetch(upgrade());
    await Promise.resolve();
    expect(await object.closePreviewGrants([GRANT])).toBe(0);
    release(switched(container));
    const response = (await answer) as unknown as {
      status: number;
      webSocket: unknown;
    };

    expect(response.status).toBe(403);
    expect(response.webSocket).toBeNull();
    expect(container.closes).toEqual([
      { code: 1000, reason: "Preview access ended." },
    ]);
    // No relay was registered, and no browser socket was made.
    expect(pairs).toEqual([]);
    expect(await object.closePreviewGrants([GRANT])).toBe(0);
    container.emit("message", { data: "after" });
    expect(access.reverify).not.toHaveBeenCalled();
  });

  it("refuses a new socket for a grant revoked before its upgrade, without asking the SDK", async () => {
    const object = sandbox();
    await object.closePreviewGrants([GRANT]);
    const response = (await object.fetch(upgrade())) as unknown as {
      status: number;
    };
    expect(response.status).toBe(403);
    expect(sdk.fetch).not.toHaveBeenCalled();
  });

  it("keeps that refusal 2·L, and only that long", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const object = sandbox();
    await object.closePreviewGrants([GRANT]);
    vi.setSystemTime(1_000_000 + 60_000);
    expect(
      ((await object.fetch(upgrade())) as unknown as { status: number }).status,
    ).toBe(403);
    vi.setSystemTime(1_000_000 + 60_001);
    sdk.fetch.mockResolvedValue(switched(fakeSocket()));
    expect(
      ((await object.fetch(upgrade())) as unknown as { status: number }).status,
    ).toBe(101);
  });

  it("relays a socket under its grant, and a push closes it 4401", async () => {
    const container = fakeSocket();
    sdk.fetch.mockResolvedValue(switched(container));
    const object = sandbox();
    const response = (await object.fetch(upgrade())) as unknown as {
      status: number;
      webSocket: unknown;
    };
    expect(response.status).toBe(101);
    expect(response.webSocket).toBe(pairs[0]!.client);
    expect(container.accepted && pairs[0]!.server.accepted).toBe(true);
    expect(access.reverify).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: GRANT, previewHost: HOST }),
    );

    expect(await object.closePreviewGrants([GRANT])).toBe(1);
    expect(pairs[0]!.server.closes[0]!.code).toBe(4401);
    expect(container.closes[0]!.code).toBe(1000);
    // Ended, so it is no longer counted.
    expect(await object.closePreviewGrants([GRANT])).toBe(0);
  });

  it("takes binary frames as ArrayBuffer on both sides, so workerd's Blob default is never refused", async () => {
    const container = fakeSocket();
    sdk.fetch.mockResolvedValue(switched(container));
    const object = sandbox();
    await object.fetch(upgrade());
    const browser = pairs[0]!.server;

    browser.receiveBinary([0, 1, 255]);
    container.receiveBinary([7, 8]);
    await vi.waitFor(() => {
      expect(container.sent).toHaveLength(1);
      expect(browser.sent).toHaveLength(1);
    });
    expect([...new Uint8Array(container.sent[0] as ArrayBuffer)]).toEqual([
      0, 1, 255,
    ]);
    expect([...new Uint8Array(browser.sent[0] as ArrayBuffer)]).toEqual([7, 8]);
    expect([...browser.closes, ...container.closes]).toEqual([]);
    expect(container.acceptedAs).toBe("arraybuffer");
    expect(browser.acceptedAs).toBe("arraybuffer");
  });

  it("never shows the container the relay's headers, and leaves other requests to the SDK", async () => {
    sdk.fetch.mockResolvedValue({
      status: 200,
      headers: new Headers(),
      webSocket: null,
    });
    const object = sandbox();
    await object.fetch(
      new Request(`https://${HOST}/`, {
        headers: {
          "x-morph-preview-grant": "forged",
          "x-morph-preview-host": "forged",
        },
      }),
    );
    await object.fetch(upgrade());
    for (const [request] of sdk.fetch.mock.calls) {
      expect(request.headers.has("x-morph-preview-grant")).toBe(false);
      expect(request.headers.has("x-morph-preview-host")).toBe(false);
    }
    // An upgrade without a grant (the dev-only passthrough) is the SDK's.
    const passthrough = {
      status: 101,
      headers: new Headers(),
      webSocket: fakeSocket(),
    };
    sdk.fetch.mockResolvedValue(passthrough);
    const answer = await object.fetch(
      new Request(`https://${HOST}/socket`, {
        headers: { upgrade: "websocket" },
      }),
    );
    expect(answer).toBe(passthrough);
    expect(pairs).toEqual([]);
  });

  describe("lease verification diagnostics (M1 1c)", () => {
    const bindings = env as unknown as Record<string, unknown>;
    afterEach(() => {
      delete bindings[PREVIEW_LEASE_EVENTS_VAR];
      vi.restoreAllMocks();
    });
    const leaseLines = (log: { mock: { calls: unknown[][] } }) =>
      log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith(PREVIEW_LEASE_VERIFIED_PREFIX));

    it.each([
      ["unset", undefined],
      ["not exactly 1", "true"],
    ])("writes nothing with the switch %s", async (_name, value) => {
      if (value !== undefined) bindings[PREVIEW_LEASE_EVENTS_VAR] = value;
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const uuid = vi.spyOn(crypto, "randomUUID");
      sdk.fetch.mockResolvedValue(switched(fakeSocket()));
      await sandbox().fetch(upgrade());
      await vi.waitFor(() => expect(access.reverify).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      await Promise.resolve();
      expect(leaseLines(log)).toEqual([]);
      expect(uuid).not.toHaveBeenCalled();
    });

    it("writes one line per advance, with ids, the path and times only", async () => {
      bindings[PREVIEW_LEASE_EVENTS_VAR] = "1";
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const container = fakeSocket();
      sdk.fetch.mockResolvedValue(switched(container));
      await sandbox().fetch(
        new Request(`https://${HOST}/socket/__echo?sock=s1&token=secret`, {
          headers: {
            upgrade: "websocket",
            "x-morph-preview-grant": GRANT,
            "x-morph-preview-host": HOST,
          },
        }),
      );
      await vi.waitFor(() => expect(leaseLines(log)).toHaveLength(1));
      const line = leaseLines(log)[0]!;
      const event = JSON.parse(line.slice(PREVIEW_LEASE_VERIFIED_PREFIX.length));
      expect(Object.keys(event).sort()).toEqual(
        ["connectionId", "grantId", "path", "sentAt", "sequence", "settledAt"],
      );
      expect(event).toMatchObject({
        grantId: GRANT,
        path: "/socket/__echo",
        sequence: 1,
      });
      expect(event.connectionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(event.settledAt).toBeGreaterThanOrEqual(event.sentAt);
      expect(line).not.toContain("secret");
      expect(line).not.toContain(HOST);
      // Frames are relayed as before.
      container.emit("message", { data: "hi" });
      expect(pairs[0]!.server.sent).toEqual(["hi"]);
    });

    it("gives each relayed socket its own connection id", async () => {
      bindings[PREVIEW_LEASE_EVENTS_VAR] = "1";
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      sdk.fetch.mockImplementation(async () => switched(fakeSocket()));
      const object = sandbox();
      await object.fetch(upgrade());
      await object.fetch(upgrade());
      await vi.waitFor(() => expect(leaseLines(log)).toHaveLength(2));
      const ids = leaseLines(log).map(
        (line) =>
          JSON.parse(line.slice(PREVIEW_LEASE_VERIFIED_PREFIX.length))
            .connectionId,
      );
      expect(new Set(ids).size).toBe(2);
    });
  });
});

/**
 * Which preview start is the current one (preview auto-retry v2, §3): the
 * Durable Object every start of this preview talks to keeps it, so a start
 * that was stopped, superseded by a newer request, or ran out of its
 * deadline is refused on the server, whatever the editor still holds.
 */
describe("the Live Preview DO names the current preview start", () => {
  type StartGuard = {
    claimPreviewStart(input: {
      attemptId: string;
      deadlineAt: number;
    }): Promise<{ seq: number }>;
    checkPreviewStart(input: {
      attemptId: string;
      next?: string;
    }): Promise<string>;
    endPreviewStarts(): Promise<void>;
  };
  const objectOver = (ctx?: unknown) =>
    new (
      PreviewSandbox as unknown as new (ctx?: unknown) => InstanceType<
        typeof PreviewSandbox
      >
    )(ctx) as unknown as StartGuard & { ctx: unknown };
  const NOW = 1_000_000;
  const DEADLINE = NOW + 180_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers current for the request it last claimed, and superseded for an older one", async () => {
    const object = objectOver();
    await object.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    expect(await object.checkPreviewStart({ attemptId: "a" })).toBe("current");
    await object.claimPreviewStart({ attemptId: "b", deadlineAt: DEADLINE });
    expect(await object.checkPreviewStart({ attemptId: "a" })).toBe(
      "superseded",
    );
    expect(await object.checkPreviewStart({ attemptId: "b" })).toBe("current");
  });

  it("answers superseded for a start it never claimed", async () => {
    expect(await objectOver().checkPreviewStart({ attemptId: "a" })).toBe(
      "superseded",
    );
  });

  it("hands current over to the retry only from the current start, under the same deadline", async () => {
    const object = objectOver();
    await object.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    expect(
      await object.checkPreviewStart({ attemptId: "a", next: "a2" }),
    ).toBe("current");
    expect(await object.checkPreviewStart({ attemptId: "a" })).toBe(
      "superseded",
    );
    expect(await object.checkPreviewStart({ attemptId: "a2" })).toBe("current");
    // An older start cannot take it back by asking to hand it on.
    expect(
      await object.checkPreviewStart({ attemptId: "a", next: "a3" }),
    ).toBe("superseded");
    expect(await object.checkPreviewStart({ attemptId: "a2" })).toBe("current");
    // The retry inherited the deadline; it did not get a new one.
    vi.setSystemTime(DEADLINE);
    expect(await object.checkPreviewStart({ attemptId: "a2" })).toBe("expired");
  });

  it("answers stopped after a stop, until a new start claims it", async () => {
    const object = objectOver();
    await object.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    await object.endPreviewStarts();
    expect(await object.checkPreviewStart({ attemptId: "a" })).toBe("stopped");
    expect(
      await object.checkPreviewStart({ attemptId: "a", next: "a2" }),
    ).toBe("stopped");
    expect(await object.checkPreviewStart({ attemptId: "a2" })).toBe("stopped");
    await object.claimPreviewStart({ attemptId: "b", deadlineAt: DEADLINE });
    expect(await object.checkPreviewStart({ attemptId: "b" })).toBe("current");
    expect(await object.checkPreviewStart({ attemptId: "a" })).toBe(
      "superseded",
    );
  });

  it("answers expired once the start's deadline has passed, and hands nothing over then", async () => {
    const object = objectOver();
    await object.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    vi.setSystemTime(DEADLINE - 1);
    expect(await object.checkPreviewStart({ attemptId: "a" })).toBe("current");
    vi.setSystemTime(DEADLINE);
    expect(
      await object.checkPreviewStart({ attemptId: "a", next: "a2" }),
    ).toBe("expired");
    expect(await object.checkPreviewStart({ attemptId: "a2" })).toBe(
      "superseded",
    );
  });

  it("keeps the record in its storage, so the object answers the same after it is evicted", async () => {
    const first = objectOver();
    await first.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    const again = objectOver(first.ctx);
    expect(await again.checkPreviewStart({ attemptId: "a" })).toBe("current");
    await again.endPreviewStarts();
    expect(await objectOver(first.ctx).checkPreviewStart({ attemptId: "a" })).toBe(
      "stopped",
    );
  });

  /**
   * Workspace ownership (user, 2026-11-24): the container's fence ledger
   * records the owner claim by this number, and refuses a lower one. So
   * every claim is numbered higher than any earlier one, the retry of the
   * same request keeps its number, and a stop raises it past every start
   * begun before the stop.
   */
  it("numbers each claim higher than the one before", async () => {
    const object = objectOver();
    const a = await object.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    const b = await object.claimPreviewStart({ attemptId: "b", deadlineAt: DEADLINE });
    expect(Number.isSafeInteger(a.seq)).toBe(true);
    expect(b.seq).toBeGreaterThan(a.seq);
  });

  it("keeps the number across the retry's hand-over, and a stop raises it past every earlier claim", async () => {
    const object = objectOver();
    const a = await object.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    expect(
      await object.checkPreviewStart({ attemptId: "a", next: "a2" }),
    ).toBe("current");
    // The hand-over issued no number: the next claim is the very next one.
    const b = await object.claimPreviewStart({ attemptId: "b", deadlineAt: DEADLINE });
    expect(b.seq).toBe(a.seq + 1);
    await object.endPreviewStarts();
    // The stop took a number of its own.
    const c = await object.claimPreviewStart({ attemptId: "c", deadlineAt: DEADLINE });
    expect(c.seq).toBe(b.seq + 2);
  });

  it("keeps numbering from its storage after it is evicted", async () => {
    const first = objectOver();
    const a = await first.claimPreviewStart({ attemptId: "a", deadlineAt: DEADLINE });
    const again = objectOver(first.ctx);
    const b = await again.claimPreviewStart({ attemptId: "b", deadlineAt: DEADLINE });
    expect(b.seq).toBe(a.seq + 1);
  });

  it("reads a record it cannot parse as no current start", async () => {
    const object = objectOver();
    const storage = (object.ctx as { storage: { put(k: string, v: unknown): Promise<void> } }).storage;
    await storage.put("morph:preview-start", { attemptId: 7, deadlineAt: "soon" });
    expect(await object.checkPreviewStart({ attemptId: "7" })).toBe(
      "superseded",
    );
  });
});

it("reserves fresh preview tunnels on attachment and after restart", async () => {
  const getTcpPort = vi.fn();
  const sandbox = new PreviewSandbox({
    container: { running: true, getTcpPort },
  } as unknown as ConstructorParameters<typeof PreviewSandbox>[0], {} as ConstructorParameters<typeof PreviewSandbox>[1]);
  expect(getTcpPort.mock.calls).toEqual([[1], [2], [3], [4]]);
  getTcpPort.mockClear();
  await sandbox.onStart();
  expect(getTcpPort.mock.calls).toEqual([[1], [2], [3], [4]]);
});

describe("keeping a started dev server's Vite cache", () => {
  const plan = {
    scope: "preview-1", key: "a".repeat(64), directory: "/workspace/.vite",
    fingerprintPath: "/workspace/.f", fingerprint: "f", restored: null,
  };
  const make = () => {
    const work: Promise<unknown>[] = [];
    const container = { running: true, getTcpPort: vi.fn() };
    const sandbox = new (PreviewSandbox as unknown as new (ctx: unknown) => PreviewSandbox)({
      storage: { get: async () => undefined, put: async () => {}, delete: async () => {} },
      container,
      waitUntil: (promise: Promise<unknown>) => void work.push(promise),
    });
    const exec = vi.fn(async () => ({ success: false, exitCode: 3, stdout: "", stderr: "no-cache" }));
    (sandbox as unknown as { exec: unknown }).exec = exec;
    const later = async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_VITE_CACHE_SAVE_DELAY_MS);
      await Promise.all(work);
    };
    return { sandbox, container, exec, later };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    (env as unknown as Record<string, unknown>).R2_BUCKET = {};
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (env as unknown as Record<string, unknown>).R2_BUCKET;
  });

  it("answers at once and reaches the container only later", async () => {
    const { sandbox, exec, later } = make();
    await sandbox.savePreviewViteCacheSoon(plan);
    expect(exec).not.toHaveBeenCalled();
    await later();
    expect(exec).toHaveBeenCalled();
  });

  it.each([
    ["the container stopped", (sandbox: PreviewSandbox) => sandbox.onStop({ exitCode: 0, reason: "exit" })],
    ["the preview was stopped", (sandbox: PreviewSandbox) => sandbox.endPreviewStarts()],
  ])("reaches no container once %s", async (_name, stop) => {
    const { sandbox, exec, later } = make();
    await sandbox.savePreviewViteCacheSoon(plan);
    await stop(sandbox);
    await later();
    expect(exec).not.toHaveBeenCalled();
  });

  it("reaches no container that is not running", async () => {
    const { sandbox, container, exec, later } = make();
    await sandbox.savePreviewViteCacheSoon(plan);
    container.running = false;
    await later();
    expect(exec).not.toHaveBeenCalled();
  });

  it("keeps only the newest start's", async () => {
    const { sandbox, exec, later } = make();
    await sandbox.savePreviewViteCacheSoon({ ...plan, fingerprint: "older-start" });
    await sandbox.savePreviewViteCacheSoon({ ...plan, fingerprint: "newer-start" });
    await later();
    const commands = (exec.mock.calls as unknown as [string][]).map(([command]) => command).join();
    expect(commands).toContain("newer-start");
    expect(commands).not.toContain("older-start");
  });
});

describe("PreviewSandbox idle sleep recovery for leaked inflightRequests (P0)", () => {
  type IdleTestable = {
    inflightRequests: number;
    sleepAfter: string | number;
    sleepAfterMs: number;
    client: { busy?: boolean } | null;
    activityExpiredCalls: number;
    onStart(): Promise<void>;
    setSleepAfter(value: string | number): Promise<void>;
    onStop(params: unknown): void;
    alarm(alarmProps?: unknown): Promise<void>;
    fetch(request: Request): Promise<Response>;
    closePreviewGrants(grantIds: readonly string[]): Promise<number>;
  };

  const makeRunning = () =>
    new (PreviewSandbox as unknown as new (ctx: unknown) => IdleTestable)({
      storage: {
        async get() {
          return undefined;
        },
        async put() {},
      },
      container: { running: true, getTcpPort: vi.fn() },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    sdk.fetch.mockReset();
    access.reverify.mockReset();
    access.reverify.mockResolvedValue({ ok: true });
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0: FakeSocket;
        1: FakeSocket;
        constructor() {
          this[0] = fakeSocket();
          this[1] = fakeSocket();
        }
      },
    );
    const RealResponse = Response;
    vi.stubGlobal(
      "Response",
      class {
        status: number;
        headers: Headers;
        webSocket: unknown;
        body: unknown;
        constructor(
          body: unknown,
          init: { status?: number; headers?: HeadersInit; webSocket?: unknown } = {},
        ) {
          this.body = body;
          this.status = init.status ?? 200;
          this.headers = new Headers(init.headers);
          this.webSocket = init.webSocket ?? null;
        }
        text() {
          return new RealResponse(this.body as string).text();
        }
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses sleepAfter expressions safely with fallback", () => {
    expect(parseSleepAfterMs(60)).toBe(60_000);
    expect(parseSleepAfterMs("10m")).toBe(600_000);
    expect(parseSleepAfterMs("30s")).toBe(30_000);
    expect(parseSleepAfterMs("1h")).toBe(3_600_000);
    expect(parseSleepAfterMs("500ms")).toBe(500);
    expect(parseSleepAfterMs("2d")).toBe(172_800_000);
    expect(parseSleepAfterMs("0s")).toBe(600_000);
    expect(parseSleepAfterMs(-5)).toBe(600_000);
    expect(parseSleepAfterMs("invalid")).toBe(600_000);
    expect(parseSleepAfterMs(undefined)).toBe(600_000);
  });

  it("recovers leaked inflightRequests once sleepAfter elapses with no sockets or busy RPC", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const box = makeRunning();
    box.inflightRequests = 1;
    box.sleepAfter = "10m";
    box.sleepAfterMs = Date.now() + 600_000;

    // 1 ms before sleepAfter: must NOT recover or expire.
    vi.setSystemTime(1_000_000 + 599_999);
    await box.alarm();
    expect(box.inflightRequests).toBe(1);
    expect(box.activityExpiredCalls).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    // At sleepAfter: recovers leaked inflightRequests and expires immediately.
    vi.setSystemTime(1_000_000 + 600_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(0);
    expect(box.sleepAfterMs).toBeLessThanOrEqual(Date.now());
    expect(box.activityExpiredCalls).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
      event: "preview_sandbox_leaked_inflight_recovered",
      leakedInflight: 1,
      budgetMs: 600_000,
    });
  });

  it("does not recover while a relayed WebSocket is open, then recovers after it closes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const containerWs = fakeSocket();
    sdk.fetch.mockResolvedValue({
      status: 101,
      headers: new Headers(),
      webSocket: containerWs,
    });
    const box = makeRunning();
    box.inflightRequests = 2;
    await box.fetch(
      new Request("https://pv-0123456789abcdef0123456789abcdef.preview.example.test/ws", {
        headers: {
          upgrade: "websocket",
          "x-morph-preview-grant": "g1",
          "x-morph-preview-host": "pv-0123456789abcdef0123456789abcdef.preview.example.test",
        },
      }),
    );

    vi.setSystemTime(1_000_000 + 600_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(2);
    expect(box.activityExpiredCalls).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    // Real WS frame (within the active 30s lease) refreshes lastRealActivityAt;
    // closing still waits a full sleepAfter window from that last frame.
    await vi.waitFor(() => expect(access.reverify).toHaveBeenCalledTimes(1));
    vi.setSystemTime(1_000_000 + 10_000);
    containerWs.emit("message", { data: "hmr-update" });
    await vi.waitFor(() => expect(box.inflightRequests).toBe(2));
    // Verify the socket kept inflight alive across a full sleepAfter window.
    vi.setSystemTime(1_000_000 + 10_000 + 600_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(2);
    expect(box.activityExpiredCalls).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    // Now test close immediately after a fresh relayed frame (re-verify valid).
    await box.closePreviewGrants(["g1"]);
    const containerWs2 = fakeSocket();
    sdk.fetch.mockResolvedValue({
      status: 101,
      headers: new Headers(),
      webSocket: containerWs2,
    });
    const t2 = Date.now();
    await box.fetch(
      new Request("https://pv-0123456789abcdef0123456789abcdef.preview.example.test/ws2", {
        headers: {
          upgrade: "websocket",
          "x-morph-preview-grant": "g2",
          "x-morph-preview-host": "pv-0123456789abcdef0123456789abcdef.preview.example.test",
        },
      }),
    );
    await vi.waitFor(() => expect(access.reverify).toHaveBeenCalledTimes(2));
    vi.setSystemTime(t2 + 10_000);
    containerWs2.emit("message", { data: "hmr-update-2" });
    await box.closePreviewGrants(["g2"]);

    vi.setSystemTime(t2 + 10_000 + 599_999);
    await box.alarm();
    expect(box.inflightRequests).toBe(2);
    expect(box.activityExpiredCalls).toBe(0);

    vi.setSystemTime(t2 + 10_000 + 600_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(0);
    expect(box.activityExpiredCalls).toBe(1);
  });

  it("defers recovery while RPC client is busy, then expires after idle sleepAfter", async () => {
    const box = makeRunning();
    box.inflightRequests = 1;
    box.client = { busy: true };

    vi.setSystemTime(1_000_000 + 700_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(1);
    expect(box.activityExpiredCalls).toBe(0);

    box.client = { busy: false };
    vi.setSystemTime(1_000_000 + 700_000 + 599_999);
    await box.alarm();
    expect(box.inflightRequests).toBe(1);
    expect(box.activityExpiredCalls).toBe(0);

    vi.setSystemTime(1_000_000 + 700_000 + 600_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(0);
    expect(box.activityExpiredCalls).toBe(1);
  });

  it("refreshes activity clock on fetch, onStart, and setSleepAfter, and clears inflight on onStop", async () => {
    sdk.fetch.mockResolvedValue({ status: 200, headers: new Headers(), webSocket: null });
    const box = makeRunning();
    box.inflightRequests = 1;

    vi.setSystemTime(1_000_000 + 400_000);
    await box.fetch(new Request("https://pv-test.example.test/"));
    vi.setSystemTime(1_000_000 + 800_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(1);

    await box.setSleepAfter("10m");
    vi.setSystemTime(1_000_000 + 1_300_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(1);

    await box.onStart();
    vi.setSystemTime(1_000_000 + 1_800_000);
    await box.alarm();
    expect(box.inflightRequests).toBe(1);

    box.onStop({ exitCode: 0, reason: "exit" });
    expect(box.inflightRequests).toBe(0);
  });
});
