// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the runtime does with a container is checked against a real one (the
// container E2E). Here: what this class asks of it, in which order, and what
// it answers when the runtime refuses, stops or loses one.
vi.mock("cloudflare:workers", () => {
  class Base {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  }
  return { DurableObject: Base, WorkerEntrypoint: Base, env: {} };
});
const packages = vi.hoisted(() => ({
  install: vi.fn(),
  archive: null as { sha256: string } | null,
}));
const pull = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storefront/compiler/sandbox-file-pull", () => ({
  pullSandboxFiles: pull,
}));
vi.mock("@/lib/storefront/compiler/sandbox-toolchain", () => ({
  installThemeDependencies: packages.install,
  THEME_DEPENDENCY_INSTALLED_MARKER: ".installed",
}));
vi.mock("@/lib/storefront/compiler/r2-theme-dependency-archive-store", () => ({
  r2ThemeDependencyArchiveStore: () => ({
    readManifest: async () =>
      packages.archive ? { manifest: packages.archive } : null,
  }),
}));
vi.mock("@/lib/storefront/service/preview-access/preview-access", () => ({
  reverifyPreviewAccessGrant: async () => ({ ok: true }),
}));

// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../scripts/theme-runtime-wiring-scan.mjs";
import {
  r2PreviewPackageSnapshots,
  r2PreviewSiteSnapshots,
} from "@/lib/storefront/compiler/r2-preview-package-snapshots";
import { r2PreviewViteCacheStore } from "@/lib/storefront/compiler/r2-preview-vite-cache-store";
import {
  PREVIEW_CONTAINER_PORT_HEADER,
  PREVIEW_CONTAINER_TOKEN_HEADER,
} from "@/lib/storefront/service/preview-container-address";
import { PREVIEW_EGRESS_HEADER } from "@/lib/storefront/service/preview-egress-policy";
import { PreviewContainer, PreviewContainerEgress } from "./preview-container";

const IMAGE = "registry.example/sandbox@sha256:1";
const KEY = "a".repeat(64);
const ARCHIVE = "b".repeat(64);
const PORT = 5173;

type StartOptions = Record<string, unknown> & {
  image?: string;
  containerSnapshot?: { id: string };
};
type Ran = { exitCode?: number; stdout?: string; stderr?: string };

/** The runtime's container, and everything it was asked, in order. */
class FakeContainer {
  running = false;
  readonly images = { sandbox: IMAGE };
  readonly asked: string[] = [];
  readonly starts: StartOptions[] = [];
  readonly commands: string[][] = [];
  /** Why a start does not come up, by what it starts from. */
  refuse: (options: StartOptions) => string | null = () => null;
  answer: (argv: string[]) => Ran | Promise<Ran> = () => ({});
  port: (request: Request) => Promise<Response> = async () => new Response("");
  private end: { resolve(): void; reject(error: Error): void } | null = null;
  private ended: Promise<void> = Promise.resolve();

  start(options: StartOptions) {
    if (this.running) throw new Error("already running");
    this.asked.push("start");
    this.starts.push(options);
    this.running = true;
    this.ended = new Promise((resolve, reject) => {
      this.end = { resolve, reject };
    });
    const reason = this.refuse(options);
    if (reason) this.stop(new Error(reason));
  }
  /** The container goes away: by itself, refused, or destroyed. */
  stop(error?: Error) {
    this.running = false;
    if (error) this.end?.reject(error);
    else this.end?.resolve();
    this.ended.catch(() => undefined);
  }
  monitor() {
    return this.ended;
  }
  async destroy() {
    this.asked.push("destroy");
    this.stop();
  }
  async setInactivityTimeout(ms: number) {
    this.asked.push(`inactivity ${ms}`);
  }
  async interceptAllOutboundHttp(target: { props: unknown }) {
    this.asked.push(`http ${JSON.stringify(target.props)}`);
  }
  async interceptOutboundHttps(address: string, target: { props: unknown }) {
    this.asked.push(`https ${address} ${JSON.stringify(target.props)}`);
  }
  async snapshotContainer() {
    this.asked.push("snapshot");
    return { id: "snapshot-new", size: 1000 };
  }
  getTcpPort(port: number) {
    return {
      fetch: (url: string, init: RequestInit) =>
        this.port(
          new Request(url, { ...init, duplex: "half" } as RequestInit),
        ).then((response) => {
          expect(port).toBe(PORT);
          return response;
        }),
    };
  }
  async exec(argv: string[]) {
    if (!this.running) throw new Error("the container is not running");
    this.commands.push(argv);
    const { exitCode = 0, stdout = "", stderr = "" } = await this.answer(argv);
    const bytes = (value: string) => new TextEncoder().encode(value).buffer;
    return {
      output: async () => ({
        exitCode,
        stdout: bytes(stdout),
        stderr: bytes(stderr),
      }),
    };
  }
}

function memoryBucket() {
  const values = new Map<string, string>();
  return {
    values,
    async get(key: string) {
      const value = values.get(key);
      return value === undefined ? null : { text: async () => value };
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
}

function setUp(options: { running?: boolean; bucket?: boolean } = {}) {
  const container = new FakeContainer();
  if (options.running) {
    container.start({});
    container.asked.length = 0;
  }
  const values = new Map<string, unknown>();
  const alarms: number[] = [];
  const waiting: Promise<unknown>[] = [];
  const bucket = memoryBucket();
  const keepPackagesSoon = vi.fn(async (_installKey: string) => undefined);
  const makeSiteSnapshotSoon = vi.fn(async (_site: string) => undefined);
  const named: string[] = [];
  const ctx = {
    id: { toString: () => "object-1" },
    container,
    exports: {
      PreviewContainerEgress: ({ props }: { props: unknown }) => ({ props }),
    },
    storage: {
      get: async (key: string) => structuredClone(values.get(key)),
      put: async (key: string, value: unknown) =>
        void values.set(key, structuredClone(value)),
      delete: async (key: string) => values.delete(key),
      setAlarm: async (at: number) => void alarms.push(at),
    },
    waitUntil: (work: Promise<unknown>) => void waiting.push(work),
    blockConcurrencyWhile: (work: () => Promise<unknown>) => {
      const done = work();
      waiting.push(done);
      return done;
    },
  };
  const env = {
    PreviewContainer: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        named.push(name);
        return { keepPackagesSoon, makeSiteSnapshotSoon };
      },
    },
    ...(options.bucket === false ? {} : { R2_BUCKET: bucket }),
  };
  const make = () => new PreviewContainer(ctx as never, env as never);
  return {
    container,
    values,
    alarms,
    waiting,
    bucket,
    keepPackagesSoon,
    makeSiteSnapshotSoon,
    named,
    make,
    object: make(),
    records: r2PreviewPackageSnapshots(bucket, IMAGE),
    sites: r2PreviewSiteSnapshots(bucket, IMAGE),
  };
}

const record = (id: string, archiveSha256 = ARCHIVE) => ({
  format: 1 as const,
  id,
  sizeBytes: 1,
  archiveSha256,
  createdAt: "2026-12-23T00:00:00.000Z",
});

beforeEach(() => {
  packages.archive = { sha256: ARCHIVE };
  packages.install.mockReset();
  packages.install.mockResolvedValue({ ok: true });
  pull.mockReset();
  pull.mockResolvedValue(true);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const GUARD = [
  'http {"containerId":"object-1"}',
  'https * {"containerId":"object-1"}',
];

describe("starting a Live Preview container", () => {
  it("has every request intercepted before the container starts, and gives it no internet", async () => {
    const { object, container } = setUp();
    await object.exec("true");
    expect(container.asked.slice(0, 3)).toEqual([...GUARD, "start"]);
    expect(container.starts).toHaveLength(1);
    expect(container.starts[0]).toMatchObject({
      image: IMAGE,
      enableInternet: false,
      instance: { vcpu: 2, memoryMib: 6144, diskMb: 12000 },
    });
  });

  it("sets the interception again for a container it finds running", async () => {
    const { container, waiting } = setUp({ running: true });
    await Promise.all(waiting);
    expect(container.asked.slice(0, 2)).toEqual(GUARD);
    expect(container.starts).toHaveLength(1);
  });

  it("starts one container for calls that overlap", async () => {
    const { object, container } = setUp();
    await Promise.all([
      object.exec("one"),
      object.mkdir("/workspace/a"),
      object.startWithPackages(KEY),
    ]);
    expect(container.starts).toHaveLength(1);
  });

  it("passes the platform's admission refusal on in its own words", async () => {
    const words =
      "there is no container instance that can be provided to this durable object";
    const { object, container } = setUp();
    container.refuse = () => `Error: ${words}, try again later`;
    await expect(object.exec("true")).rejects.toThrow(new Error(words));
    expect(container.asked).toContain("destroy");
  });

  it("says why any other start failed, and the next call tries again", async () => {
    const { object, container } = setUp();
    container.refuse = () => "image is gone";
    await expect(object.exec("true")).rejects.toThrow(
      "Container failed to start: image is gone",
    );
    container.refuse = () => null;
    expect((await object.exec("true")).success).toBe(true);
    expect(container.starts).toHaveLength(2);
  });
});

describe("starting with the packages in place", () => {
  it("starts from the snapshot that holds them, and asks for no new one", async () => {
    const { object, container, records, keepPackagesSoon } = setUp();
    await records.write(KEY, record("snapshot-1"));
    await object.startWithPackages(KEY);
    expect(container.starts).toHaveLength(1);
    expect(container.starts[0]).toMatchObject({
      containerSnapshot: { id: "snapshot-1" },
      enableInternet: false,
      // Nothing is unpacked in it: less memory, which is billed while it runs.
      instance: { vcpu: 2, memoryMib: 4096, diskMb: 12000 },
    });
    // The interception is set before a snapshot's processes run as well.
    expect(container.asked.slice(0, 3)).toEqual([...GUARD, "start"]);
    await object.sealFileTransfers();
    expect(keepPackagesSoon).not.toHaveBeenCalled();
  });

  it("starts the image where there is none, and has one made once the packages are in", async () => {
    const { object, container, keepPackagesSoon, named, waiting } = setUp();
    await object.startWithPackages(KEY);
    expect(container.starts[0]).toMatchObject({ image: IMAGE });
    expect(keepPackagesSoon).not.toHaveBeenCalled();
    await object.sealFileTransfers();
    await object.sealFileTransfers();
    await Promise.all(waiting);
    expect(keepPackagesSoon.mock.calls).toEqual([[KEY]]);
    // An object of its own: no preview's container is ever kept.
    expect(named).toEqual([`packages-${KEY}`]);
  });

  it("leaves a snapshot of another archive's packages alone", async () => {
    const { object, container, records, keepPackagesSoon } = setUp();
    await records.write(KEY, record("snapshot-old", "c".repeat(64)));
    await object.startWithPackages(KEY);
    expect(container.starts).toHaveLength(1);
    expect(container.starts[0]).toMatchObject({ image: IMAGE });
    await object.sealFileTransfers();
    expect(keepPackagesSoon).toHaveBeenCalledWith(KEY);
  });

  it("starts the image when the snapshot does not start, and forgets it", async () => {
    const { object, container, records } = setUp();
    await records.write(KEY, record("snapshot-gone"));
    container.refuse = (options) =>
      options.containerSnapshot ? "snapshot not found" : null;
    await object.startWithPackages(KEY);
    expect(container.running).toBe(true);
    expect(container.starts.map((start) => start.image ?? "snapshot")).toEqual([
      "snapshot",
      IMAGE,
    ]);
    // The packages are unpacked in this one.
    expect(container.starts[1]).toMatchObject({
      instance: { memoryMib: 6144 },
    });
    expect(await records.read(KEY)).toBeNull();
  });

  it("passes on that the platform had no room, and keeps the record", async () => {
    const { object, container, records } = setUp();
    await records.write(KEY, record("snapshot-1"));
    container.refuse = () =>
      "Maximum number of running container instances exceeded";
    await expect(object.startWithPackages(KEY)).rejects.toThrow(
      "Maximum number of running container instances exceeded",
    );
    expect(container.starts).toHaveLength(1);
    expect(await records.read(KEY)).toMatchObject({ id: "snapshot-1" });
  });

  it("starts the image when the records cannot be read", async () => {
    const { object, container, bucket } = setUp();
    bucket.get = async () => {
      throw new Error("the store is away");
    };
    await object.startWithPackages(KEY);
    expect(container.starts[0]).toMatchObject({ image: IMAGE });
  });

  it("leaves a running container as it is", async () => {
    const { object, container, records } = setUp();
    await object.exec("true");
    await records.write(KEY, record("snapshot-1"));
    await object.startWithPackages(KEY);
    expect(container.starts).toHaveLength(1);
    expect(container.running).toBe(true);
  });
});

describe("waking a preview before its start is asked", () => {
  /** A preview started before, whose container has since stopped. */
  async function startedBefore() {
    const made = setUp();
    await made.records.write(KEY, record("snapshot-1"));
    await made.object.startWithPackages(KEY);
    await made.object.destroy();
    made.container.starts.length = 0;
    // The object itself may have been let go meanwhile.
    return { ...made, object: made.make() };
  }

  it("starts the container with the packages its last start had, and does not wait for it", async () => {
    const { object, container, waiting } = await startedBefore();
    container.answer = () => new Promise<Ran>(() => undefined);
    await object.wake();
    await vi.waitFor(() => expect(container.starts).toHaveLength(1));
    expect(container.starts[0]).toMatchObject({
      containerSnapshot: { id: "snapshot-1" },
    });
    expect(waiting.length).toBeGreaterThan(0);
  });

  it("starts nothing for a preview that never started, or whose container runs", async () => {
    const fresh = setUp();
    await fresh.object.wake();
    await Promise.all(fresh.waiting);
    expect(fresh.container.starts).toHaveLength(0);

    const { object, container, waiting } = await startedBefore();
    await object.exec("true");
    await object.wake();
    await Promise.all(waiting);
    expect(container.starts).toHaveLength(1);
  });

  it("is the start that follows, not one beside it", async () => {
    const { object, container } = await startedBefore();
    await object.wake();
    await object.startWithPackages(KEY);
    await object.wake();
    expect(container.starts).toHaveLength(1);
    expect(container.running).toBe(true);
  });

  it("gives way to a start with other packages", async () => {
    const other = "c".repeat(64);
    const { object, container, records } = await startedBefore();
    await records.write(other, record("snapshot-2"));
    await object.wake();
    await object.startWithPackages(other);
    expect(container.starts.at(-1)).toMatchObject({
      containerSnapshot: { id: "snapshot-2" },
    });
    expect(container.running).toBe(true);
    // Once a start has it, the container is that start's.
    const starts = container.starts.length;
    await object.startWithPackages(KEY);
    expect(container.starts).toHaveLength(starts);
  });

  it("fails nobody when it cannot start, and the start asks again", async () => {
    const { object, container, waiting } = await startedBefore();
    container.refuse = () =>
      "maximum number of running container instances exceeded";
    await object.wake();
    await Promise.all(waiting);
    container.refuse = () => null;
    await object.startWithPackages(KEY);
    expect(container.running).toBe(true);
  });
});

describe("a stop while the container is starting", () => {
  /** Holds every command until released, as a container still booting does. */
  const booting = (container: FakeContainer) => {
    let reached!: () => void;
    const asked = new Promise<void>((resolve) => (reached = resolve));
    container.answer = () => {
      reached();
      return new Promise<Ran>(() => undefined);
    };
    return asked;
  };

  it("ends a start from a snapshot, starts nothing after it, and keeps the record", async () => {
    const { object, container, records } = setUp();
    await records.write(KEY, record("snapshot-1"));
    const asked = booting(container);
    const starting = object.startWithPackages(KEY);
    const ended = expect(starting).rejects.toThrow();
    await asked;
    await object.destroy();
    await ended;
    expect(container.starts).toHaveLength(1);
    expect(container.running).toBe(false);
    expect(await records.read(KEY)).toMatchObject({ id: "snapshot-1" });
  });

  it("ends a start that has not reached the container yet", async () => {
    const { object, container, bucket } = setUp();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const get = bucket.get;
    bucket.get = async (key) => {
      await held;
      return get(key);
    };
    const ended = expect(object.startWithPackages(KEY)).rejects.toThrow();
    await object.destroy();
    release();
    await ended;
    expect(container.starts).toHaveLength(0);
  });

  it("lets a start asked for after the stop begin anew", async () => {
    const { object, container } = setUp();
    const asked = booting(container);
    const ended = expect(object.exec("one")).rejects.toThrow();
    await asked;
    await object.destroy();
    container.answer = () => ({});
    expect((await object.exec("two")).success).toBe(true);
    await ended;
    expect(container.starts).toHaveLength(2);
    expect(container.running).toBe(true);
  });
});

describe("making the packages' snapshot", () => {
  const settled = (archive: string) => (argv: string[]) =>
    argv.at(-1)?.includes(".installed") ? { stdout: `${archive}\n` } : {};

  it("restores the packages in the image, keeps that, and stops", async () => {
    const { object, container, records, alarms } = setUp();
    container.answer = settled(ARCHIVE);
    await object.keepPackagesSoon(KEY);
    expect(container.starts).toHaveLength(0);
    expect(alarms).toHaveLength(1);
    await object.alarm();
    expect(container.starts).toHaveLength(1);
    expect(container.starts[0]).toMatchObject({ image: IMAGE });
    expect(packages.install.mock.calls[0]![1]).toMatchObject({
      installKey: KEY,
    });
    // Restored, never installed: no Theme script runs in what is kept.
    expect(packages.install.mock.calls[0]![2]).toMatchObject({
      install: false,
      link: false,
    });
    expect(await records.read(KEY)).toMatchObject({
      id: "snapshot-new",
      archiveSha256: ARCHIVE,
    });
    expect(container.running).toBe(false);
  });

  it("keeps nothing when the restore failed or left another archive", async () => {
    const failed = setUp();
    packages.install.mockResolvedValueOnce({ ok: false, message: "digest" });
    await failed.object.keepPackagesSoon(KEY);
    await failed.object.alarm();
    expect(failed.container.asked).not.toContain("snapshot");
    expect(failed.container.running).toBe(false);

    const other = setUp();
    other.container.answer = settled("c".repeat(64));
    await other.object.keepPackagesSoon(KEY);
    await other.object.alarm();
    expect(other.container.asked).not.toContain("snapshot");
    expect(await other.records.read(KEY)).toBeNull();
  });

  it("starts nothing when one is there already, or there is no archive", async () => {
    const present = setUp();
    await present.records.write(KEY, record("snapshot-1"));
    await present.object.keepPackagesSoon(KEY);
    await present.object.alarm();
    expect(present.container.starts).toHaveLength(0);

    packages.archive = null;
    const missing = setUp();
    await missing.object.keepPackagesSoon(KEY);
    await missing.object.alarm();
    expect(missing.container.starts).toHaveLength(0);
  });

  it("starts no container again once the job was given up", async () => {
    vi.useFakeTimers();
    const { object, container } = setUp();
    let late!: () => void;
    let session!: { exec(command: string): Promise<unknown> };
    packages.install.mockImplementation(async (given) => {
      session = given;
      await new Promise<void>((resolve) => (late = resolve));
      return { ok: true };
    });
    await object.keepPackagesSoon(KEY);
    const job = object.alarm();
    await vi.waitFor(() => expect(packages.install).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await job;
    expect(container.running).toBe(false);
    await expect(session.exec("true")).rejects.toThrow();
    late();
    await vi.advanceTimersByTimeAsync(0);
    expect(container.starts).toHaveLength(1);
    expect(container.running).toBe(false);
  });

  it("runs a failed job once, not again at every alarm", async () => {
    const { object, container } = setUp();
    container.refuse = () => "no";
    await object.keepPackagesSoon(KEY);
    await object.alarm();
    await object.alarm();
    expect(container.starts).toHaveLength(1);
  });
});

describe("a preview's own snapshot", () => {
  const MIB = 1024 * 1024;
  const CACHE = { scope: "preview-1", key: "c".repeat(64) };
  const attempt = (digit: number) =>
    `${digit}1111111-1111-4111-8111-111111111111`;
  const digest = (digit: number) => String(digit).repeat(64);
  const files = [1, 2].map((digit) => ({
    key: `theme-source/${digit}`,
    sizeBytes: 10 * MIB,
    sha256: digest(digit),
  }));
  const plan = {
    format: 1 as const,
    installKey: KEY,
    files,
    viteCache: CACHE,
  };
  const siteRecord = (
    id: string,
    held: Partial<{ installKey: string; viteCacheAttempt: string | null }> = {},
  ) => ({
    ...record(id),
    installKey: KEY,
    files: files.map((file) => file.sha256),
    viteCacheAttempt: attempt(1),
    ...held,
  });
  const storeCache = (bucket: unknown, digit: number) =>
    r2PreviewViteCacheStore(bucket).writeManifest(CACHE.scope, CACHE.key, {
      format: 1,
      attempt: attempt(digit),
      sizeBytes: 5,
      parts: [{ sha256: digest(3), sizeBytes: 5 }],
    });
  const job = async (made: ReturnType<typeof setUp>) => {
    made.container.answer = (argv) =>
      argv.at(-1)?.includes(".installed") ? { stdout: `${ARCHIVE}\n` } : {};
    await made.object.makeSiteSnapshotSoon("site-1");
    await made.object.alarm();
  };

  describe("when it starts", () => {
    it("is preferred to the packages' own", async () => {
      const { object, container, records, sites, keepPackagesSoon } = setUp();
      await records.write(KEY, record("packages"));
      await sites.write("object-1", siteRecord("site"));
      await object.startWithPackages(KEY);
      expect(container.starts).toMatchObject([
        { containerSnapshot: { id: "site" }, instance: { memoryMib: 4096 } },
      ]);
      await object.sealFileTransfers();
      expect(keepPackagesSoon).not.toHaveBeenCalled();
    });

    it("is another's, or of other packages: left alone", async () => {
      const { object, container, records, sites } = setUp();
      await records.write(KEY, record("packages"));
      await sites.write("object-2", siteRecord("other-preview"));
      await sites.write(
        "object-1",
        siteRecord("other-packages", { installKey: "d".repeat(64) }),
      );
      await object.startWithPackages(KEY);
      expect(container.starts).toMatchObject([
        { containerSnapshot: { id: "packages" } },
      ]);
    });

    it("does not start: is forgotten, and the packages' own is next", async () => {
      const { object, container, records, sites } = setUp();
      await records.write(KEY, record("packages"));
      await sites.write("object-1", siteRecord("gone"));
      container.refuse = (options) =>
        options.containerSnapshot?.id === "gone" ? "SNAPSHOT_NOT_FOUND" : null;
      await object.startWithPackages(KEY);
      expect(container.starts).toHaveLength(2);
      expect(container.starts[1]).toMatchObject({
        containerSnapshot: { id: "packages" },
      });
      expect(await sites.read("object-1")).toBeNull();
      expect(await records.read(KEY)).toMatchObject({ id: "packages" });
    });
  });

  it("shares one wait with the packages' own, and the image is next", async () => {
    vi.useFakeTimers();
    const { object, container, records, sites } = setUp();
    await records.write(KEY, record("packages"));
    await sites.write("object-1", siteRecord("site"));
    // Snapshots that never come up, and an image that does.
    container.answer = () =>
      container.starts.at(-1)?.containerSnapshot
        ? new Promise<Ran>(() => undefined)
        : {};
    const starting = object.startWithPackages(KEY);
    await vi.waitFor(() => expect(container.starts).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await starting;
    expect(container.starts).toMatchObject([
      { containerSnapshot: { id: "site" } },
      { image: IMAGE },
    ]);
    // Never tried, so nothing is known against it.
    expect(await records.read(KEY)).toMatchObject({ id: "packages" });
  });

  it("does not take a newer record away with the one that did not start", async () => {
    const { object, container, sites } = setUp();
    await sites.write("object-1", siteRecord("old"));
    container.refuse = (options) => {
      if (!options.containerSnapshot) return null;
      void sites.write("object-1", siteRecord("new"));
      return "SNAPSHOT_NOT_FOUND";
    };
    await object.startWithPackages(KEY);
    expect(await sites.read("object-1")).toMatchObject({ id: "new" });
  });

  describe("when it is made", () => {
    it("is asked of an object of its own, with what the start read", async () => {
      const made = setUp();
      await made.object.keepSiteSoon(plan);
      await Promise.all(made.waiting);
      expect(await made.sites.readPlan("object-1")).toEqual(plan);
      expect(made.named).toEqual(["site-object-1"]);
      expect(made.makeSiteSnapshotSoon.mock.calls).toEqual([["object-1"]]);
      expect(made.container.starts).toHaveLength(0);
    });

    it("holds the packages, the files by digest and the Vite cache, and names them", async () => {
      vi.useFakeTimers();
      const made = setUp();
      await made.records.write(KEY, record("packages"));
      await made.sites.writePlan("site-1", {
        ...plan,
        // The same bytes in two places are held once.
        files: [...files, files[0]!],
      });
      await storeCache(made.bucket, 1);
      const before = Date.now();
      await job(made);
      expect(made.alarms[0]).toBe(before + 3 * 60_000);
      expect(made.container.starts).toMatchObject([
        { containerSnapshot: { id: "packages" } },
      ]);
      expect(pull.mock.calls.map(([, asked]) => asked)).toEqual([
        {
          files: files.map((file) => ({
            ...file,
            path: `/opt/morph-site/files/${file.sha256}`,
          })),
        },
        {
          archive: {
            directory: `/opt/morph-site/vite/${attempt(1)}`,
            compression: "gzip",
            parts: [
              {
                key: `theme-preview-cache/v1/preview-1/${CACHE.key}/${attempt(1)}/part-00000`,
                sizeBytes: 5,
                sha256: digest(3),
              },
            ],
          },
        },
      ]);
      expect(await made.sites.read("site-1")).toEqual({
        ...siteRecord("snapshot-new"),
        sizeBytes: 1000,
        createdAt: expect.any(String),
      });
      // The shared one never holds what was written beside Theme code.
      expect(await made.records.read(KEY)).toMatchObject({ id: "packages" });
      expect(made.container.running).toBe(false);
    });

    it("is not made again while it has what a start reads, or all but a little", async () => {
      const made = setUp();
      await made.sites.write("site-1", siteRecord("site"));
      await storeCache(made.bucket, 1);
      await made.sites.writePlan("site-1", {
        ...plan,
        files: [...files, { ...files[0]!, sizeBytes: MIB, sha256: digest(4) }],
      });
      await job(made);
      expect(made.container.starts).toHaveLength(0);
    });

    it.each([
      ["another save of the Vite cache", 2, plan],
      [
        "many new files",
        1,
        {
          ...plan,
          files: [
            ...files,
            { ...files[0]!, sizeBytes: 16 * MIB, sha256: digest(4) },
          ],
        },
      ],
      ["other packages", 1, { ...plan, installKey: "e".repeat(64) }],
    ])("is made again for %s", async (_what, cache, wanted) => {
      const made = setUp();
      await made.sites.write("site-1", siteRecord("site"));
      await storeCache(made.bucket, cache);
      await made.sites.writePlan("site-1", wanted);
      await job(made);
      expect(await made.sites.read("site-1")).toMatchObject({
        id: "snapshot-new",
        installKey: wanted.installKey,
      });
    });

    it("is not kept where a file could not be read", async () => {
      const made = setUp();
      await made.sites.writePlan("site-1", plan);
      pull.mockResolvedValue(false);
      await job(made);
      expect(made.container.asked).not.toContain("snapshot");
      expect(made.container.running).toBe(false);
      expect(await made.sites.read("site-1")).toBeNull();
    });
  });
});

describe("stopping a container nobody uses", () => {
  it("stops it once its sleep time passed without use, and not before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const { object, container, alarms } = setUp();
    await object.setSleepAfter("5m");
    await object.exec("true");
    vi.setSystemTime(1_000_000 + 299_000);
    await object.alarm();
    expect(container.running).toBe(true);
    expect(alarms.at(-1)).toBe(1_000_000 + 299_000 + 60_000);
    vi.setSystemTime(1_000_000 + 300_000);
    await object.alarm();
    expect(container.running).toBe(false);
  });

  describe("whose memory ran out", () => {
    const killed = (container: FakeContainer, count: number) => {
      container.answer = (argv) =>
        argv.at(-1)?.includes("oom_kill") ? { stdout: `${count}\n` } : {};
    };

    it("stops one a snapshot started, and gives the next the image's memory", async () => {
      const { object, container, records } = setUp();
      await records.write(KEY, record("packages"));
      await object.startWithPackages(KEY);
      killed(container, 0);
      await object.alarm();
      expect(container.running).toBe(true);
      killed(container, 1);
      await object.alarm();
      expect(container.running).toBe(false);
      await object.startWithPackages(KEY);
      expect(container.starts).toMatchObject([
        { instance: { memoryMib: 4096 } },
        {
          containerSnapshot: { id: "packages" },
          instance: { memoryMib: 6144 },
        },
      ]);
      // It has all there is: stopping it again would help nobody.
      await object.alarm();
      expect(container.running).toBe(true);
    });

    it("leaves it alone when that cannot be told", async () => {
      const { object, container, records } = setUp();
      await records.write(KEY, record("packages"));
      await object.startWithPackages(KEY);
      container.answer = () => ({ exitCode: 1 });
      await object.alarm();
      expect(container.running).toBe(true);
    });
  });

  it("asks the platform for longer than its own limit, never for less", async () => {
    const { object, container } = setUp();
    await object.setSleepAfter("5m");
    await object.exec("true");
    expect(container.asked.at(-1)).toBe(`inactivity ${10 * 60_000}`);
  });

  // A page's own WebSocket (a chat, a live price) would otherwise keep a
  // container open for as long as someone leaves its tab open.
  describe("with a page's socket open", () => {
    const START = 1_000_000;
    const MINUTE = 60_000;
    const socket = () => {
      const listeners: Array<(event: unknown) => void> = [];
      return {
        accept() {},
        close() {},
        sent: [] as unknown[],
        send(data: unknown) {
          this.sent.push(data);
        },
        addEventListener(type: string, listener: (event: unknown) => void) {
          if (type === "message") listeners.push(listener);
        },
        message: (data: string) => listeners.forEach((l) => l({ data })),
      };
    };

    async function withSocket() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(START);
      const { object, container } = setUp();
      const { token } = await object.exposePort(PORT);
      const inside = socket();
      const browser = socket();
      vi.stubGlobal(
        "WebSocketPair",
        class {
          0 = socket();
          1 = browser;
        },
      );
      const RealResponse = Response;
      // Node's Response refuses 101; the Workers one carries a socket.
      vi.stubGlobal(
        "Response",
        class {
          constructor(body: BodyInit | null, init: ResponseInit = {}) {
            if (init.status !== 101) return new RealResponse(body, init);
            return { ...init, headers: new Headers(init.headers) } as never;
          }
        },
      );
      container.port = async () =>
        ({ status: 101, headers: new Headers(), webSocket: inside }) as never;
      await object.setSleepAfter("7m");
      const answer = await object.fetch(
        new Request("https://preview.example/live", {
          headers: {
            upgrade: "websocket",
            "x-morph-preview-grant": "grant-1",
            "x-morph-preview-host": "preview.example",
            [PREVIEW_CONTAINER_PORT_HEADER]: String(PORT),
            [PREVIEW_CONTAINER_TOKEN_HEADER]: token,
          },
        }),
      );
      expect(answer.status).toBe(101);
      return { object, container, browser, inside };
    }
    afterEach(() => void vi.unstubAllGlobals());

    it("keeps it past its sleep time, and stops it after half an hour", async () => {
      const { object, container } = await withSocket();
      vi.setSystemTime(START + 29 * MINUTE);
      await object.alarm();
      expect(container.running).toBe(true);
      vi.setSystemTime(START + 30 * MINUTE);
      await object.alarm();
      expect(container.running).toBe(false);
    });

    it("does not take what the socket carries for use", async () => {
      const { object, container, browser, inside } = await withSocket();
      vi.setSystemTime(START + 5_000);
      browser.message('{"type":"ping"}');
      await vi.waitFor(() => expect(inside.sent).toHaveLength(1));
      vi.setSystemTime(START + 30 * MINUTE);
      await object.alarm();
      expect(container.running).toBe(false);
    });

    it("counts again from what an author does", async () => {
      const { object, container } = await withSocket();
      vi.setSystemTime(START + 20 * MINUTE);
      await object.exec("true");
      vi.setSystemTime(START + 49 * MINUTE);
      await object.alarm();
      expect(container.running).toBe(true);
    });
  });
});

describe("a command that never answers", () => {
  // Seen in CI on 2026-12-23: `cat` of a 1 MB file stopped half way and ended
  // only when the request behind it was given up, 48 and 118 seconds later.
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const never = () => new Promise<Ran>(() => {});

  it("is asked once more, and answers", async () => {
    const { container, object } = setUp({ running: true });
    let asked = 0;
    container.answer = () => (++asked === 1 ? never() : { stdout: "held" });
    const read = object.readFile("/tmp/file");
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(read).resolves.toEqual({ content: "held" });
    expect(container.commands).toHaveLength(2);
  });

  it("fails the caller when it stalls again, instead of holding it", async () => {
    const { container, object } = setUp({ running: true });
    container.answer = never;
    const written = object.writeFile("/tmp/file", "text").catch(String);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await written).toContain("did not answer");
    expect(container.commands).toHaveLength(2);
  });

  it("is never started twice when it starts a process", async () => {
    const { container, object } = setUp({ running: true });
    container.answer = never;
    const started = object.startProcess("vite").catch(String);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await started).toContain("did not answer");
    expect(container.commands).toHaveLength(1);
  });

  it("ends soon after the time its caller gave it", async () => {
    const { container, object } = setUp({ running: true });
    container.answer = never;
    const ran = object.exec("true", { timeout: 60_000 }).catch(String);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(await ran).toContain("did not answer");
    expect(container.commands).toHaveLength(1);
  });

  it("is not repeated for a command that failed", async () => {
    const { container, object } = setUp({ running: true });
    container.answer = () => ({ exitCode: 1, stderr: "no such file" });
    await expect(object.readFile("/tmp/file")).rejects.toThrow("no such file");
    expect(container.commands).toHaveLength(1);
  });
});

describe("a container's exposed port", () => {
  const request = (token: string, headers: Record<string, string> = {}) =>
    new Request("https://preview.example/a/b?c=1", {
      headers: {
        [PREVIEW_CONTAINER_PORT_HEADER]: String(PORT),
        [PREVIEW_CONTAINER_TOKEN_HEADER]: token,
        ...headers,
      },
    });

  it("reaches the dev server as localhost, without the token", async () => {
    const { object, container } = setUp();
    const { token } = await object.exposePort(PORT);
    let seen!: Request;
    container.port = async (forwarded) => {
      seen = forwarded;
      return new Response("served");
    };
    const response = await object.fetch(request(token));
    expect(await response.text()).toBe("served");
    expect(seen.url).toBe("http://localhost:5173/a/b?c=1");
    expect(seen.headers.get(PREVIEW_CONTAINER_TOKEN_HEADER)).toBeNull();
    expect(seen.headers.get(PREVIEW_CONTAINER_PORT_HEADER)).toBeNull();
    expect(seen.headers.get("x-forwarded-host")).toBe("preview.example");
  });

  it("refuses a wrong token, a missing one and a port nobody exposed", async () => {
    const { object, container } = setUp();
    container.port = async () => {
      throw new Error("must not be reached");
    };
    const { token } = await object.exposePort(PORT);
    const wrong = token.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    for (const asked of [
      request(wrong),
      request(""),
      request(token, { [PREVIEW_CONTAINER_PORT_HEADER]: "5174" }),
    ]) {
      const response = await object.fetch(asked);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: "INVALID_TOKEN" });
    }
  });

  it("answers stale, and starts nothing, for a container that stopped or is another", async () => {
    const { object, container } = setUp();
    const { token } = await object.exposePort(PORT);
    container.stop();
    const stopped = await object.fetch(request(token));
    expect(stopped.status).toBe(410);
    expect(await stopped.json()).toMatchObject({ code: "STALE_PREVIEW_URL" });
    expect(container.starts).toHaveLength(1);
    expect(await object.getExposedPorts()).toEqual([]);

    // Started again, but its dev server was not: the port is not this one's.
    await object.exec("true");
    expect((await object.fetch(request(token))).status).toBe(410);
    expect(await object.getExposedPorts()).toEqual([]);

    // Exposed again, the address is the same as before.
    expect(await object.exposePort(PORT)).toEqual({ port: PORT, token });
    expect((await object.fetch(request(token))).status).toBe(200);
  });

  it("answers in the SDK's words where the proxy reads them", async () => {
    const { object, container } = setUp();
    const { token } = await object.exposePort(PORT);
    container.port = async () => {
      throw new Error("connection refused");
    };
    const unreachable = await object.fetch(request(token));
    expect(unreachable.status).toBe(502);
    expect(await unreachable.text()).toBe(
      "Could not reach port 5173 in the container",
    );
    container.port = async () => {
      throw new Error("Network connection lost.");
    };
    const lost = await object.fetch(request(token));
    expect(lost.status).toBe(500);
    expect(await lost.text()).toBe(
      "Container suddenly disconnected, try again",
    );
  });

  it("answers stale while the next container is still starting", async () => {
    const { object, container } = setUp();
    const { token } = await object.exposePort(PORT);
    container.stop();
    let release!: (ran: Ran) => void;
    const reached = new Promise<void>((resolve) => {
      container.answer = () => {
        resolve();
        return new Promise<Ran>((answer) => (release = answer));
      };
    });
    const starting = object.mkdir("/workspace");
    await reached;
    expect(container.running).toBe(true);
    expect((await object.fetch(request(token))).status).toBe(410);
    expect(await object.getExposedPorts()).toEqual([]);
    container.answer = () => ({});
    release({});
    await starting;
  });

  it("hands on a redirect instead of following it", async () => {
    const { object, container } = setUp();
    const { token } = await object.exposePort(PORT);
    container.port = async (forwarded) => {
      expect(forwarded.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { location: "/x" } });
    };
    expect((await object.fetch(request(token))).status).toBe(302);
  });
});

describe("what the container may reach", () => {
  const PLACE = "http://transfer.invalid";
  it("refuses a request, named after the container the interception was set for", async () => {
    const resolveFileTransfer = vi.fn(async () => null);
    const egress = new PreviewContainerEgress(
      { props: { containerId: "object-1" } } as never,
      {
        PreviewContainer: {
          idFromString: (id: string) => id,
          get: () => ({ resolveFileTransfer }),
        },
      } as never,
    );
    for (const url of [`${PLACE}/`, "https://api.example.com/v1"]) {
      const response = await egress.fetch(new Request(url));
      expect(response.status).toBe(403);
      expect(response.headers.get(PREVIEW_EGRESS_HEADER)).toBeTruthy();
    }
  });
});

describe("the Worker's configuration for it", () => {
  const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8")).value;

  it("binds it, creates it in a migration of its own, and lets it manage its containers", () => {
    expect(config.durable_objects.bindings).toContainEqual({
      name: "PreviewContainer",
      class_name: "PreviewContainer",
    });
    expect(config.migrations.at(-1)).toEqual({
      tag: "v4",
      new_sqlite_classes: ["PreviewContainer"],
    });
    expect(
      config.containers.find(
        (container: { class_name: string }) =>
          container.class_name === "PreviewContainer",
      ),
    ).toEqual({
      class_name: "PreviewContainer",
      scheduling_policy: "durable_object",
      images: { sandbox: { dockerfile: "./Dockerfile.sandbox" } },
    });
  });

  it("exports the class and its egress from the Worker entry", () => {
    const entry = readFileSync("src/server.ts", "utf8");
    expect(entry).toMatch(
      /export \{\s*PreviewContainer,\s*PreviewContainerEgress,?\s*\}/,
    );
  });
});
