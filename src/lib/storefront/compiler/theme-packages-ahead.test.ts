// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));

import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import type { CloudflareSandboxSession } from "./cloudflare-sandbox-vite-theme-build-runner";
import { answerToolchainCommand } from "./sandbox-toolchain.test-support";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  memoryDependencyArchiveStore,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";
import { installThemePackagesAhead } from "./theme-packages-ahead";

const TOOLCHAIN = themeToolchainForFramework("astro");
const planned = planThemeDependencyInstall(
  themeDependencyFixtureFiles(),
  TOOLCHAIN,
);
if (!planned.ok || !planned.install)
  throw new Error("fixture does not install");
const INSTALL = planned.install;
const KEY = INSTALL.installKey;
const PART = new Uint8Array(Buffer.from("the packed set"));
const DIGEST = createHash("sha256").update(PART).digest("hex");

/** A build container; `npm` is what its `npm ci` does. */
function container(
  npm: (
    stopped: Promise<never>,
  ) => Promise<{ exitCode: number }> = async () => ({
    exitCode: 0,
  }),
) {
  const events: string[] = [];
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("the container is gone"));
  });
  stopped.catch(() => undefined);
  const session = {
    async exec(command: string) {
      const toolchain = answerToolchainCommand(command);
      if (toolchain) return toolchain;
      if (/npm ci/.test(command)) {
        events.push("npm ci");
        const { exitCode } = await npm(stopped);
        return { exitCode, success: exitCode === 0, stdout: "", stderr: "" };
      }
      if (command.includes("split -b")) events.push("pack");
      return {
        exitCode: 0,
        success: true,
        stderr: "",
        stdout: command.includes("split -b")
          ? `${DIGEST}\n${PART.byteLength}\n${DIGEST} ${PART.byteLength}\n`
          : "",
      };
    },
    async writeFile() {},
    async readFile() {
      return PART;
    },
    async sealFileTransfers() {
      events.push("seal");
    },
    async destroy() {
      events.push("destroy");
      stop();
    },
  };
  return { events, session: session as unknown as CloudflareSandboxSession };
}

function ahead(
  store: ReturnType<typeof memoryDependencyArchiveStore>,
  { session }: ReturnType<typeof container>,
  superseded: () => Promise<boolean> = async () => false,
) {
  const acquire = vi.fn(async (_id: string) => session);
  const outcome = installThemePackagesAhead({
    install: INSTALL,
    toolchain: TOOLCHAIN,
    store,
    acquire,
    superseded,
    addLog: () => undefined,
  });
  return { acquire, outcome };
}

describe("a Theme's packages, installed before a build asks", () => {
  afterEach(() => vi.useRealTimers());

  it("stores the set a build restores, and destroys its container", async () => {
    const store = memoryDependencyArchiveStore();
    const built = container();
    const { outcome, acquire } = ahead(store, built);
    expect(await outcome).toBe("stored");
    expect(store.manifests.get(KEY)?.sha256).toBe(DIGEST);
    expect(built.events).toEqual(["seal", "npm ci", "pack", "destroy"]);
    expect(store.claims.size).toBe(0);
    // One container a lockfile, by a name the platform accepts.
    expect(acquire.mock.calls[0]![0]).toMatch(/^packages-[0-9a-f]{40}$/);
  });

  it("starts no container for a set that is stored, or that is being installed", async () => {
    const stored = memoryDependencyArchiveStore();
    stored.unreadable.add(KEY);
    const first = ahead(stored, container());
    expect(await first.outcome).toBe("already-stored");
    expect(first.acquire).not.toHaveBeenCalled();

    const claimed = memoryDependencyArchiveStore();
    claimed.claims.set(KEY, "a build");
    const second = ahead(claimed, container());
    expect(await second.outcome).toBe("elsewhere");
    expect(second.acquire).not.toHaveBeenCalled();
    expect(claimed.claims.get(KEY)).toBe("a build");
  });

  it("stops at once when the author changes the packages again, and stores nothing", async () => {
    vi.useFakeTimers();
    const store = memoryDependencyArchiveStore();
    const built = container((stopped) => stopped);
    let changed = false;
    const { outcome } = ahead(store, built, async () => changed);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(built.events).toEqual(["seal", "npm ci"]);
    changed = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toBe("superseded");
    expect(built.events.slice(2)).toEqual(["destroy", "destroy"]);
    expect(store.manifests.size).toBe(0);
    expect(store.claims.size).toBe(0);
  });

  it("gives way to a build that asks while npm runs: that build is faster on its own", async () => {
    vi.useFakeTimers();
    const store = memoryDependencyArchiveStore();
    const built = container((stopped) => stopped);
    const { outcome } = ahead(store, built);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await store.claimInstall!(KEY, "a build")).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toBe("elsewhere");
    expect(built.events.slice(2)).toEqual(["destroy", "destroy"]);
    expect(store.manifests.size).toBe(0);
    expect(store.claims.get(KEY)).toBe("a build");
  });

  it("stores nothing beside a build that asked just before it would have", async () => {
    const store = memoryDependencyArchiveStore();
    const built = container(async () => {
      await store.claimInstall!(KEY, "a build");
      return { exitCode: 0 };
    });
    expect(await ahead(store, built).outcome).toBe("elsewhere");
    expect(store.parts.size).toBe(0);
    expect(store.manifests.size).toBe(0);
    expect(store.claims.get(KEY)).toBe("a build");
  });

  it("is waited for once it stores: the rest is shorter than an install", async () => {
    const store = memoryDependencyArchiveStore();
    const asked: boolean[] = [];
    const { writePart } = store;
    store.writePart = async (...part) => {
      asked.push(await store.claimInstall!(KEY, "a build"));
      return writePart(...part);
    };
    expect(await ahead(store, container()).outcome).toBe("stored");
    expect(asked).toEqual([false]);
  });

  it("lets go of the container and the claim when the install fails", async () => {
    const store = memoryDependencyArchiveStore();
    const built = container(async () => ({ exitCode: 1 }));
    expect(await ahead(store, built).outcome).toBe("failed");
    expect(built.events.at(-1)).toBe("destroy");
    expect(store.claims.size).toBe(0);
    expect(store.manifests.size).toBe(0);
  });

  it("holds the queue no longer than its limit", async () => {
    vi.useFakeTimers();
    const store = memoryDependencyArchiveStore();
    const seen: number[] = [];
    const built = container();
    const { exec } = built.session;
    built.session.exec = async (command, options) => {
      if (/npm ci/.test(command)) seen.push(options!.timeoutMs!);
      return exec.call(built.session, command, options);
    };
    expect(await ahead(store, built).outcome).toBe("stored");
    expect(seen[0]).toBeLessThanOrEqual(5 * 60_000);
  });
});
