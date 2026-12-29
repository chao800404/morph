// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));

import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxSession,
} from "./cloudflare-sandbox-vite-theme-build-runner";
import { parseJsonc } from "../theme-framework/jsonc";
import { SANDBOX_WRITE_PART_BYTES } from "./sandbox-file-writer";
import {
  THEME_DEPENDENCY_ARCHIVE_PART_BYTES,
  THEME_INSTALL_ENVIRONMENT_KEYS,
  installThemeDependencies,
  packThemeDependencyArchiveCommand,
  runThemeRootInstallScripts,
  themeInstallEnvironment,
  themeRootScriptCommands,
  type SandboxDependencySession,
  type ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";
import { answerToolchainCommand } from "./sandbox-toolchain.test-support";
import { materializeThemeBuildInput } from "./theme-build-materializer";
import { themeBuildDeadline } from "./theme-build-deadline";
import {
  THEME_BUILD_DEPENDENCY_ROOT,
  planThemeDependencyInstall,
} from "./theme-dependency-install";
import {
  editedLockfile,
  memoryDependencyArchiveStore,
  startDependencyFixtureFiles,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";

/**
 * `installThemeDependencies` against a stand-in container: which commands it
 * runs and with what environment, when it installs and when it only
 * restores, and what it refuses. The real install in the real image is
 * sandbox-theme-deps-smoke.test.ts.
 */
const ASTRO = themeToolchainForFramework("astro");
const planned = planThemeDependencyInstall(themeDependencyFixtureFiles(), ASTRO);
if (!planned.ok || !planned.install) throw new Error("fixture does not install");
const INSTALL = planned.install;
const ROOT = INSTALL.root;

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const PART_A = new Uint8Array(Buffer.from("archive-part-a"));
const PART_B = new Uint8Array(Buffer.from("archive-part-b"));
const WHOLE = new Uint8Array(Buffer.concat([PART_A, PART_B]));

type Call = {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
};

function standIn(
  answer: (command: string) => { exitCode: number; stdout?: string; stderr?: string } | null = () => null,
  /** What this container's own pack produces: its two parts. */
  [OWN_A, OWN_B]: readonly [Uint8Array, Uint8Array] = [PART_A, PART_B],
) {
  const OWN_WHOLE = new Uint8Array(Buffer.concat([OWN_A, OWN_B]));
  const calls: Call[] = [];
  const written = new Map<string, Uint8Array>();
  const session: SandboxDependencySession = {
    async exec(command, options) {
      calls.push({
        command,
        cwd: options?.cwd,
        env: (options as { env?: Record<string, string> } | undefined)?.env,
        timeoutMs: (options as { timeoutMs?: number } | undefined)?.timeoutMs,
      });
      const custom = answer(command);
      if (custom) {
        return { success: custom.exitCode === 0, stdout: "", stderr: "", ...custom };
      }
      if (command.includes("split -b")) {
        return {
          success: true,
          exitCode: 0,
          stdout: `${sha(OWN_WHOLE)}\n${OWN_WHOLE.byteLength}\n${sha(OWN_A)} ${OWN_A.byteLength}\n${sha(OWN_B)} ${OWN_B.byteLength}\n`,
          stderr: "",
        };
      }
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    },
    async writeFile(path, content, options) {
      written.set(
        path,
        options?.encoding === "base64"
          ? new Uint8Array(Buffer.from(content, "base64"))
          : new Uint8Array(Buffer.from(content, "utf8")),
      );
    },
    async readFile(path) {
      if (path === `${ROOT}/.parts/part-00000`) return OWN_A;
      if (path === `${ROOT}/.parts/part-00001`) return { content: OWN_B };
      throw new Error(`unexpected read of ${path}`);
    },
  };
  return { session, calls, written };
}

function logs() {
  const lines: { level: string; message: string }[] = [];
  return {
    lines,
    addLog: (level: "info" | "warn" | "error", message: string) => {
      lines.push({ level, message });
    },
  };
}

/** The command that records a set, and the archive it is, in the container. */
const MARKED = /> \.morph-installed/;

/** Where a restore writes the archive: a directory of its own. */
const RESTORE_PARTS = /^\/opt\/morph-deps\/[0-9a-f]{64}\/\.pull-[0-9a-f-]{36}\/\.parts\//;
const restoredPart = (written: Map<string, Uint8Array>, name: string) =>
  [...written].find(([path]) => path.replace(RESTORE_PARTS, "") === name)?.[1];

const ran = (calls: Call[], pattern: RegExp) =>
  calls.filter((call) => pattern.test(call.command));

function storedArchive(format: 1 | 2 = 2) {
  const store = memoryDependencyArchiveStore();
  store.parts.set(`${INSTALL.installKey}/0`, PART_A);
  store.parts.set(`${INSTALL.installKey}/1`, PART_B);
  store.manifests.set(INSTALL.installKey, {
    format,
    installKey: INSTALL.installKey,
    sha256: sha(WHOLE),
    sizeBytes: WHOLE.byteLength,
    parts: [
      { sha256: sha(PART_A), sizeBytes: PART_A.byteLength },
      { sha256: sha(PART_B), sizeBytes: PART_B.byteLength },
    ],
  });
  return store;
}

/**
 * A stored archive that fails its check: a manifest that cannot be read, a
 * part that is missing or is not the part the manifest records (one build's
 * manifest over another's parts, as could be stored before 2026-12-17), or
 * a whole that is not the manifest's. A Live Preview cannot use it. A build
 * can install, so it does, and replaces the manifest it checked: otherwise
 * every build and preview of that lockfile fails for good.
 */
describe("a stored archive that fails its check", () => {
  const OTHER_ATTEMPT = "99999999-9999-4999-8999-999999999999";
  const OTHER_A = new Uint8Array(Buffer.from("other-part-a"));
  const OTHER_B = new Uint8Array(Buffer.from("other-part-b"));
  const OTHER_WHOLE = new Uint8Array(Buffer.concat([OTHER_A, OTHER_B]));
  const otherManifest = () => ({
    format: 1 as const,
    installKey: INSTALL.installKey,
    attempt: OTHER_ATTEMPT,
    sha256: sha(OTHER_WHOLE),
    sizeBytes: OTHER_WHOLE.byteLength,
    parts: [
      { sha256: sha(OTHER_A), sizeBytes: OTHER_A.byteLength },
      { sha256: sha(OTHER_B), sizeBytes: OTHER_B.byteLength },
    ],
  });

  const broken: Record<string, () => ReturnType<typeof storedArchive>> = {
    "a manifest that cannot be read": () => {
      const store = memoryDependencyArchiveStore();
      store.unreadable.add(INSTALL.installKey);
      return store;
    },
    "a missing part": () => {
      const store = storedArchive();
      store.parts.delete(`${INSTALL.installKey}/1`);
      return store;
    },
    "another archive's part": () => {
      const store = storedArchive();
      store.parts.set(`${INSTALL.installKey}/0`, OTHER_A);
      return store;
    },
  };

  it.each(Object.keys(broken))(
    "is replaced by a build, which installs again: %s",
    async (name) => {
      const store = broken[name]!();
      const { session, calls } = standIn();
      const log = logs();
      expect(
        await installThemeDependencies(session, INSTALL, {
          install: true,
          store,
          addLog: log.addLog,
        }),
      ).toEqual({ ok: true, source: "installed" });
      expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
      // The manifest that stands is this build's, of the parts it wrote.
      const standing = store.manifests.get(INSTALL.installKey)!;
      expect(standing.attempt).toMatch(/^[0-9a-f-]{36}$/);
      expect(standing.sha256).toBe(sha(WHOLE));
      expect(store.unreadable.has(INSTALL.installKey)).toBe(false);
      expect(store.parts.get(`${INSTALL.installKey}/${standing.attempt}/0`)).toEqual(PART_A);
      expect(ran(calls, MARKED).at(-1)!.command).toContain(sha(WHOLE));
      expect(log.lines.some((line) => /replac/i.test(line.message))).toBe(true);
      // And the next container restores it.
      const later = standIn();
      expect(
        await installThemeDependencies(later.session, INSTALL, {
          install: false,
          store,
          addLog: logs().addLog,
        }),
      ).toEqual({ ok: true, source: "archive" });
    },
  );

  it("is replaced when the whole is not the manifest's, as the container finds", async () => {
    const store = storedArchive();
    let unpacks = 0;
    const { session, calls } = standIn((command) => {
      if (!command.includes("tar -x")) return null;
      unpacks += 1;
      return { exitCode: 41, stderr: "MORPH_ARCHIVE_DIGEST_MISMATCH" };
    });
    expect(
      await installThemeDependencies(session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
      }),
    ).toEqual({ ok: true, source: "installed" });
    expect(unpacks).toBe(1);
    expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
    expect(store.manifests.get(INSTALL.installKey)!.attempt).toBeDefined();
  });

  it.each(Object.keys(broken))(
    "is refused by a Live Preview, which installs nothing and replaces nothing: %s",
    async (name) => {
      const store = broken[name]!();
      const before = store.manifests.get(INSTALL.installKey);
      const { session, calls } = standIn();
      const result = await installThemeDependencies(session, INSTALL, {
        install: false,
        store,
        addLog: logs().addLog,
      });
      expect(result).toMatchObject({
        ok: false,
        code: "THEME_DEPS_INTEGRITY_MISMATCH",
      });
      expect(ran(calls, /\bnpm ci\b|split -b/)).toEqual([]);
      expect(store.manifests.get(INSTALL.installKey)).toBe(before);
    },
  );

  // Two builds find the same bad archive. One replaces it first; the other's
  // replacement loses, and it checks what stands now, once.
  it("uses the archive another build replaced it with, when its own replacement loses", async () => {
    const store = broken["a missing part"]!();
    const writeManifest = store.writeManifest.bind(store);
    store.writeManifest = async (installKey, manifest, replace) => {
      // The other build's replacement lands just before this one's.
      store.parts.set(`${installKey}/${OTHER_ATTEMPT}/0`, OTHER_A);
      store.parts.set(`${installKey}/${OTHER_ATTEMPT}/1`, OTHER_B);
      store.manifests.set(installKey, otherManifest());
      return writeManifest(installKey, manifest, replace);
    };
    const { session, calls } = standIn();
    expect(
      await installThemeDependencies(session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
      }),
    ).toEqual({ ok: true, source: "archive" });
    expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
    expect(store.manifests.get(INSTALL.installKey)).toEqual(otherManifest());
    expect(ran(calls, MARKED).at(-1)!.command).toContain(sha(OTHER_WHOLE));
  });

  it("fails cleanly when what stands after its replacement lost is bad too", async () => {
    const store = broken["a missing part"]!();
    const writeManifest = store.writeManifest.bind(store);
    let writes = 0;
    store.writeManifest = async (installKey, manifest, replace) => {
      writes += 1;
      // Another manifest, and no part of it.
      store.manifests.set(installKey, otherManifest());
      return writeManifest(installKey, manifest, replace);
    };
    const { session, calls } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: true,
      store,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_DEPS_INTEGRITY_MISMATCH",
    });
    // One install, one write, no loop.
    expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
    expect(writes).toBe(1);
    expect(ran(calls, /ln -s /)).toEqual([]);
  });

  // The first writer of a key can meet the same thing: its manifest loses to
  // one that fails its check. It replaces that one, once, with its own.
  it("replaces a bad archive another build stored first with this build's own", async () => {
    const store = memoryDependencyArchiveStore();
    const writeManifest = store.writeManifest.bind(store);
    let writes = 0;
    store.writeManifest = async (installKey, manifest, replace) => {
      writes += 1;
      if (writes === 1) store.manifests.set(installKey, otherManifest());
      return writeManifest(installKey, manifest, replace);
    };
    const { session, calls } = standIn();
    expect(
      await installThemeDependencies(session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
      }),
    ).toEqual({ ok: true, source: "archive" });
    expect(writes).toBe(2);
    expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
    const standing = store.manifests.get(INSTALL.installKey)!;
    expect(standing.sha256).toBe(sha(WHOLE));
    // Its own set went when the bad archive was tried, so it is unpacked
    // again from the parts it stored. The disk never holds two sets.
    expect(ran(calls, /tar -x/).at(-1)!.command).toContain(sha(WHOLE));
    const cleared = calls.findIndex(({ command }) => /^rm -rf \S+\/\.morph-installed \S+\/node_modules$/.test(command));
    expect(cleared).toBeGreaterThan(-1);
    expect(cleared).toBeLessThan(calls.findIndex(({ command }) => /tar -x/.test(command)));
  });
});

/**
 * With a second way to read the container, the archive is packed before the
 * answer and stored after it (`archive`), so a build can start meanwhile.
 */
describe("an archive stored after the install has answered", () => {
  const deferred = async (
    store: ThemeDependencyArchiveStore,
    container = standIn(),
    deadline?: ReturnType<typeof themeBuildDeadline>,
  ) => {
    const result = await installThemeDependencies(container.session, INSTALL, {
      install: true,
      store,
      addLog: logs().addLog,
      openSecondReader: async () => container.session,
      deadline,
    });
    if (!result.ok || !result.archive) throw new Error("the archive was not deferred");
    return { ...container, archive: result.archive };
  };

  it("answers with the set packed and linked, and the store told of nothing yet", async () => {
    const store = memoryDependencyArchiveStore();
    const { writePart } = store;
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    store.writePart = async (...args) => {
      await opened;
      return writePart(...args);
    };
    const { calls, archive } = await deferred(store);
    expect(ran(calls, /split -b/)).toHaveLength(1);
    expect(ran(calls, /ln -s .*\/workspace\/node_modules/)).toHaveLength(1);
    expect(store.manifests.size).toBe(0);
    open();
    expect(await archive.settled).toEqual({ ok: true });
    expect(store.manifests.get(INSTALL.installKey)!.sha256).toBe(sha(WHOLE));
    // The Theme's code runs by now, in the session the commands share.
    expect(ran(calls, MARKED)).toEqual([]);
  });

  it("answers a store that fails, and a part changed since it was packed, as the archive's failure", async () => {
    const failing = memoryDependencyArchiveStore();
    failing.writePart = async () => {
      throw new Error("R2 answered 503");
    };
    expect(await (await deferred(failing)).archive.settled).toMatchObject({
      ok: false,
      code: "THEME_DEPS_ARCHIVE_FAILED",
    });

    const store = memoryDependencyArchiveStore();
    const container = standIn();
    container.session.readFile = async () => new Uint8Array(PART_A.byteLength);
    expect(await (await deferred(store, container)).archive.settled).toMatchObject({
      ok: false,
      code: "THEME_DEPS_ARCHIVE_FAILED",
    });
    expect(store.manifests.size).toBe(0);
  });

  it("says when another build's archive stands, whose set this container does not hold", async () => {
    const store = memoryDependencyArchiveStore();
    const { writeManifest } = store;
    store.writeManifest = async (installKey, manifest, replace) => {
      store.manifests.set(installKey, {
        ...manifest,
        attempt: "99999999-9999-4999-8999-999999999999",
      });
      return writeManifest(installKey, manifest, replace);
    };
    expect(await (await deferred(store)).archive.settled).toEqual({
      ok: false,
      superseded: true,
    });
  });

  it("stops when it is told to, storing no manifest", async () => {
    const store = memoryDependencyArchiveStore();
    const { writePart } = store;
    const held: Array<() => void> = [];
    store.writePart = async (...args) => {
      await new Promise<void>((resolve) => held.push(resolve));
      return writePart(...args);
    };
    const { archive } = await deferred(store);
    archive.abandon();
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    held.forEach((resolve) => resolve());
    expect((await archive.settled).ok).toBe(false);
    expect(store.manifests.size).toBe(0);
  });

  it("ends as the deadline when the build's time runs out first", async () => {
    let now = 1_000;
    const deadline = themeBuildDeadline(2_000, () => now);
    const store = memoryDependencyArchiveStore();
    const { writePart } = store;
    store.writePart = async (...args) => {
      await writePart(...args);
      now = 3_000;
    };
    expect(await (await deferred(store, standIn(), deadline)).archive.settled).toMatchObject({
      ok: false,
      code: "THEME_BUILD_DEADLINE_EXCEEDED",
    });
    expect(store.manifests.size).toBe(0);
  });

  it("is stored first after all where no second reader opens, or a bad archive is replaced", async () => {
    const store = memoryDependencyArchiveStore();
    const { session } = standIn();
    expect(
      await installThemeDependencies(session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
        openSecondReader: async () => {
          throw new Error("no second session");
        },
      }),
    ).toEqual({ ok: true, source: "installed" });
    expect(store.manifests.size).toBe(1);

    const bad = memoryDependencyArchiveStore();
    bad.unreadable.add(INSTALL.installKey);
    const other = standIn();
    expect(
      await installThemeDependencies(other.session, INSTALL, {
        install: true,
        store: bad,
        addLog: logs().addLog,
        openSecondReader: async () => other.session,
      }),
    ).toEqual({ ok: true, source: "installed" });
  });
});

/** The store failing is the store's failure, reported, never an exception. */
describe("one install of a lockfile at a time", () => {
  const OTHER = "another-installer";
  /** An install that finds `OTHER` at it, on a clock the test moves. */
  const installing = async (stillRunning?: () => Promise<boolean>) => {
    vi.useFakeTimers();
    const store = memoryDependencyArchiveStore();
    store.claims.set(INSTALL.installKey, OTHER);
    const container = standIn();
    const work = installThemeDependencies(container.session, INSTALL, {
      install: true,
      store,
      addLog: logs().addLog,
      stillRunning,
    });
    work.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ran(container.calls, /npm ci/)).toHaveLength(0);
    return { store, container, work };
  };
  afterEach(() => vi.useRealTimers());

  it("waits for the one at it and takes the set it stored, installing nothing", async () => {
    const stored = storedArchive();
    const { store, container, work } = await installing();
    for (const [key, bytes] of stored.parts) store.parts.set(key, bytes);
    for (const [key, manifest] of stored.manifests) store.manifests.set(key, manifest);
    store.claims.clear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await work).toMatchObject({ ok: true, source: "archive" });
    expect(ran(container.calls, /npm ci/)).toHaveLength(0);
  });

  it("takes over at once from an install that yields to a build", async () => {
    const store = memoryDependencyArchiveStore();
    await store.claimInstall!(INSTALL.installKey, OTHER, true);
    const container = standIn();
    const onTimings = vi.fn();
    const result = await installThemeDependencies(container.session, INSTALL, {
      install: true,
      store,
      addLog: logs().addLog,
      onTimings,
    });
    expect(result).toMatchObject({ ok: true, source: "installed" });
    expect(onTimings.mock.calls[0]![0]).toMatchObject({ waitedMs: 0 });
    expect(store.claims.size).toBe(0);
  });

  it("installs itself when the one at it gave up", async () => {
    const { store, container, work } = await installing();
    store.claims.clear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await work).toMatchObject({ ok: true, source: "installed" });
    expect(ran(container.calls, /npm ci/)).toHaveLength(1);
    expect(store.claims.size).toBe(0);
  });

  it("stops waiting for a build cancelled meanwhile, and starts its container no more", async () => {
    let running = true;
    const { store, container, work } = await installing(async () => running);
    running = false;
    const before = container.calls.length;
    store.claims.clear();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(work).rejects.toThrow("THEME_DEPS_INSTALL_ABANDONED");
    expect(container.calls).toHaveLength(before);
    expect(store.claims.size).toBe(0);
  });

  it("waits only so long, then installs beside it", async () => {
    const { store, container, work } = await installing();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await work).toMatchObject({ ok: true, source: "installed" });
    expect(ran(container.calls, /npm ci/)).toHaveLength(1);
    // Not its own to end.
    expect(store.claims.get(INSTALL.installKey)).toBe(OTHER);
  });

  it("says it is at it from before npm runs until the archive is stored, also when it fails", async () => {
    const store = memoryDependencyArchiveStore();
    const during: boolean[] = [];
    const container = standIn((command) => {
      if (/npm ci/.test(command)) during.push(store.claims.has(INSTALL.installKey));
      return null;
    });
    const result = await installThemeDependencies(container.session, INSTALL, {
      install: true,
      store,
      addLog: logs().addLog,
      openSecondReader: async () => container.session,
    });
    if (!result.ok || !result.archive) throw new Error("the archive was not deferred");
    expect(during).toEqual([true]);
    expect(await result.archive.settled).toEqual({ ok: true });
    expect(store.claims.size).toBe(0);

    const failing = memoryDependencyArchiveStore();
    const refused = await installThemeDependencies(
      standIn((command) => (/npm ci/.test(command) ? { exitCode: 1 } : null)).session,
      INSTALL,
      { install: true, store: failing, addLog: logs().addLog },
    );
    expect(refused.ok).toBe(false);
    expect(failing.claims.size).toBe(0);
  });

  it("installs as before where the claim cannot be asked", async () => {
    const store = memoryDependencyArchiveStore();
    store.claimInstall = async () => {
      throw new Error("R2 is down");
    };
    const result = await installThemeDependencies(standIn().session, INSTALL, {
      install: true,
      store,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({ ok: true, source: "installed" });
  });

  it("is never asked by a Live Preview, which installs nothing", async () => {
    const store = memoryDependencyArchiveStore();
    store.claimInstall = vi.fn();
    const result = await installThemeDependencies(standIn().session, INSTALL, {
      install: false,
      store,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_NOT_INSTALLED" });
    expect(store.claimInstall).not.toHaveBeenCalled();
  });
});

describe("a dependency archive store that cannot be read", () => {
  it.each([true, false])(
    "is an archive failure when the manifest cannot be asked for (install: %s)",
    async (install) => {
      const store = memoryDependencyArchiveStore();
      store.readManifest = async () => {
        throw new Error("R2 answered 503");
      };
      const { session, calls } = standIn();
      const result = await installThemeDependencies(session, INSTALL, {
        install,
        store,
        addLog: logs().addLog,
      });
      expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_ARCHIVE_FAILED" });
      if (!result.ok) expect(result.message).toContain("R2 answered 503");
      expect(ran(calls, /\bnpm ci\b/)).toEqual([]);
    },
  );

  it.each([true, false])(
    "is an archive failure when a part cannot be read, and replaces nothing (install: %s)",
    async (install) => {
      const store = storedArchive();
      const before = store.manifests.get(INSTALL.installKey);
      store.readPart = async () => {
        throw new Error("R2 answered 503");
      };
      const { session, calls } = standIn();
      const result = await installThemeDependencies(session, INSTALL, {
        install,
        store,
        addLog: logs().addLog,
      });
      expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_ARCHIVE_FAILED" });
      expect(ran(calls, /\bnpm ci\b/)).toEqual([]);
      expect(store.manifests.get(INSTALL.installKey)).toBe(before);
    },
  );
});

describe("an install inside a build's deadline", () => {
  it("gives npm ci what is left of the build, where that is less than its own time", async () => {
    const { session, calls } = standIn();
    const start = Date.now();
    await installThemeDependencies(session, INSTALL, {
      install: true,
      store: memoryDependencyArchiveStore(),
      addLog: logs().addLog,
      deadline: themeBuildDeadline(start + 100_000),
    });
    const install = ran(calls, /\bnpm ci\b/)[0]!;
    expect(install.timeoutMs).toBeGreaterThan(90_000);
    expect(install.timeoutMs).toBeLessThanOrEqual(100_000);
  });

  it("is refused under the deadline's own code once the deadline has passed, running nothing more", async () => {
    const { session, calls } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: true,
      store: memoryDependencyArchiveStore(),
      addLog: logs().addLog,
      deadline: themeBuildDeadline(Date.now() - 1),
    });
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_BUILD_DEADLINE_EXCEEDED",
    });
    expect(ran(calls, /\bnpm ci\b/)).toEqual([]);
  });

  it("reports a step that ran out of the build's time as the deadline, not as its own failure", async () => {
    let now = 0;
    const deadline = themeBuildDeadline(100_000, () => now);
    const { session } = standIn((command) => {
      if (!/\bnpm ci\b/.test(command)) return null;
      now = 100_000;
      return { exitCode: 124, stderr: "timed out" };
    });
    expect(
      await installThemeDependencies(session, INSTALL, {
        install: true,
        store: memoryDependencyArchiveStore(),
        addLog: logs().addLog,
        deadline,
      }),
    ).toMatchObject({ ok: false, code: "THEME_BUILD_DEADLINE_EXCEEDED" });
  });
});

describe("installing a Theme's packages in a build container", () => {
  it("installs the frozen lockfile, archives the set, and links the workspace", async () => {
    const { session, calls, written } = standIn();
    const store = memoryDependencyArchiveStore();
    const log = logs();
    const result = await installThemeDependencies(session, INSTALL, {
      install: true,
      store,
      addLog: log.addLog,
    });
    expect(result).toEqual({ ok: true, source: "installed" });

    // What the install read: the manifest without scripts, and the lockfile.
    const manifest = JSON.parse(
      Buffer.from(written.get(`${ROOT}/package.json`)!).toString("utf8"),
    );
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.dependencies.ms).toBe("2.1.3");
    expect(
      Buffer.from(written.get(`${ROOT}/package-lock.json`)!).toString("utf8"),
    ).toBe(INSTALL.lockfile);

    const installs = ran(calls, /\bnpm ci\b/);
    expect(installs).toHaveLength(1);
    expect(installs[0]!.cwd).toBe(ROOT);
    expect(installs[0]!.command).not.toContain("--ignore-scripts");
    expect(installs[0]!.command).not.toContain("--legacy-peer-deps");

    // The archive: both parts under this attempt's own prefix, then the
    // manifest that records them and names the attempt.
    const attempt = store.manifests.get(INSTALL.installKey)?.attempt;
    expect(attempt).toMatch(/^[0-9a-f-]{36}$/);
    expect([...store.parts.keys()].sort()).toEqual([
      `${INSTALL.installKey}/${attempt}/0`,
      `${INSTALL.installKey}/${attempt}/1`,
    ]);
    expect(store.manifests.get(INSTALL.installKey)).toEqual({
      format: 2,
      installKey: INSTALL.installKey,
      attempt,
      sha256: sha(WHOLE),
      sizeBytes: WHOLE.byteLength,
      parts: [
        { sha256: sha(PART_A), sizeBytes: PART_A.byteLength },
        { sha256: sha(PART_B), sizeBytes: PART_B.byteLength },
      ],
    });
    expect(calls.at(-1)!.command).toBe(
      `mkdir -p /workspace && rm -rf /workspace/node_modules && ln -s ${ROOT}/node_modules /workspace/node_modules`,
    );
  });

  it("gives every command the fixed environment and nothing else", async () => {
    const { session, calls } = standIn();
    await installThemeDependencies(session, INSTALL, {
      install: true,
      store: memoryDependencyArchiveStore(),
      addLog: logs().addLog,
    });
    await runThemeRootInstallScripts(session, INSTALL, {
      cwd: "/workspace",
      addLog: logs().addLog,
    });
    expect(calls.length).toBeGreaterThan(5);
    for (const call of calls) {
      expect(Object.keys(call.env ?? {}).sort(), call.command).toEqual([
        ...THEME_INSTALL_ENVIRONMENT_KEYS,
      ]);
      for (const value of Object.values(call.env ?? {})) {
        expect(value).not.toMatch(/token|secret|key|password/i);
      }
    }
  });

  it("names the .npmrc key to set when npm's strict peer check refuses the lockfile, and does not guess", async () => {
    const { session, calls } = standIn((command) =>
      /\bnpm ci\b/.test(command)
        ? { exitCode: 1, stdout: "npm error code ERESOLVE\nnpm error ERESOLVE could not resolve" }
        : null,
    );
    const result = await installThemeDependencies(session, INSTALL, {
      install: true,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_PEER_CONFLICT" });
    if (!result.ok) expect(result.message).toContain("legacy-peer-deps=true");
    expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
  });

  it("fills in the toolchain's packages after the install, only when the plan says so, and never over a package of the Theme's", async () => {
    const plain = standIn();
    await installThemeDependencies(plain.session, INSTALL, {
      install: true,
      addLog: logs().addLog,
    });
    expect(ran(plain.calls, /cp -a/)).toEqual([]);

    const { session, calls } = standIn();
    const result = await installThemeDependencies(
      session,
      { ...INSTALL, supplyFrom: ASTRO.root },
      { install: true, addLog: logs().addLog },
    );
    expect(result).toMatchObject({ ok: true });
    const fill = ran(calls, /cp -a/);
    expect(fill).toHaveLength(1);
    expect(fill[0]!.command).toContain(`cd ${ASTRO.root}/node_modules`);
    expect(fill[0]!.command).toContain(`if [ ! -e "${ROOT}/node_modules/$p" ]`);
    const order = calls.map((call) => call.command);
    expect(order.findIndex((c) => /\bnpm ci\b/.test(c))).toBeLessThan(
      order.findIndex((c) => /cp -a/.test(c)),
    );
    expect(order.findIndex((c) => /cp -a/.test(c))).toBeLessThan(
      order.findIndex((c) => c.includes('> .morph-installed')),
    );

    const elsewhere = await installThemeDependencies(
      standIn().session,
      { ...INSTALL, supplyFrom: "/opt/morph-deps/../etc" },
      { install: true, addLog: logs().addLog },
    );
    expect(elsewhere).toMatchObject({ ok: false, code: "THEME_DEPS_INSTALL_FAILED" });
  });

  it("installs with the flags the Theme's .npmrc asked for, and only those Morph honours", async () => {
    const withNpmrc = planThemeDependencyInstall(
      [
        ...themeDependencyFixtureFiles(),
        { path: ".npmrc", content: "legacy-peer-deps=true\nengine-strict=true\n" },
      ],
      ASTRO,
    );
    if (!withNpmrc.ok || !withNpmrc.install) throw new Error("not planned");
    const { session, calls, written } = standIn();
    await installThemeDependencies(session, withNpmrc.install, {
      install: true,
      addLog: logs().addLog,
    });
    expect(ran(calls, /\bnpm ci\b/).map((call) => call.command)).toEqual([
      "rm -rf .morph-installed node_modules && npm ci --engine-strict --legacy-peer-deps --no-audit --no-fund 2>&1",
    ]);
    // The file itself is never written into the container.
    expect([...written.keys()].some((path) => path.endsWith(".npmrc"))).toBe(false);
    const forged = standIn();
    await installThemeDependencies(
      forged.session,
      { ...INSTALL, npmFlags: ["--registry=https://example.com", "--legacy-peer-deps"] },
      { install: true, addLog: logs().addLog },
    );
    expect(ran(forged.calls, /\bnpm ci\b/)[0]!.command).toBe(
      "rm -rf .morph-installed node_modules && npm ci --legacy-peer-deps --no-audit --no-fund 2>&1",
    );
  });

  it("names a lockfile npm finds out of sync", async () => {
    const { session } = standIn((command) =>
      /\bnpm ci\b/.test(command)
        ? {
            exitCode: 1,
            stdout:
              "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
          }
        : null,
    );
    const result = await installThemeDependencies(session, INSTALL, {
      install: true,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_DEPS_LOCKFILE_OUT_OF_SYNC",
    });
  });

  it("fails the build, with npm's own words, when the install fails", async () => {
    const { session, calls } = standIn((command) =>
      /\bnpm ci\b/.test(command)
        ? { exitCode: 1, stdout: "npm error code E404\nnpm error 404 Not Found" }
        : null,
    );
    const result = await installThemeDependencies(session, INSTALL, {
      install: true,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_INSTALL_FAILED" });
    if (!result.ok) expect(result.message).toContain("E404");
    expect(ran(calls, /ln -s /)).toEqual([]);
  });

  // 103 parts stored one after another took 115 s of a build (staging,
  // 2026-12-23).
  describe("an archive of many parts", () => {
    const PARTS = Array.from({ length: 11 }, (_, index) =>
      new Uint8Array(Buffer.from(`archive-part-${index}`)),
    );
    const packing = () => {
      const whole = new Uint8Array(Buffer.concat(PARTS));
      const { session, calls } = standIn((command) =>
        command.includes("split -b")
          ? {
              exitCode: 0,
              stdout: [sha(whole), whole.byteLength, ...PARTS.map((part) => `${sha(part)} ${part.byteLength}`)].join("\n"),
            }
          : null,
      );
      const read = vi.fn(async (path: string) => PARTS[Number(path.slice(-5))]!);
      return { session: { ...session, readFile: read }, calls, read };
    };

    it("is stored a bounded number of parts at a time, the manifest last", async () => {
      const { session } = packing();
      const store = memoryDependencyArchiveStore();
      const events: string[] = [];
      const { writePart, writeManifest } = store;
      let active = 0;
      let peak = 0;
      store.writePart = async (key, attempt, index, bytes) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, index % 4 === 0 ? 6 : 1));
        await writePart(key, attempt, index, bytes);
        active -= 1;
        events.push("part");
      };
      store.writeManifest = async (...args) => {
        events.push("manifest");
        return writeManifest(...args);
      };
      const result = await installThemeDependencies(session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
      });
      expect(result).toEqual({ ok: true, source: "installed" });
      expect(peak).toBe(4);
      expect(events).toEqual([...PARTS.map(() => "part"), "manifest"]);
      const manifest = store.manifests.get(INSTALL.installKey)!;
      expect(manifest.parts.map((part) => part.sha256)).toEqual(PARTS.map(sha));
      PARTS.forEach((part, index) => {
        expect(store.parts.get(`${INSTALL.installKey}/${manifest.attempt}/${index}`)).toEqual(part);
      });
    });

    it("stops at a part that fails, and clears the parts only once nothing is read", async () => {
      const { session, calls, read } = packing();
      const store = memoryDependencyArchiveStore();
      let active = 0;
      let activeAtCleanup: number | null = null;
      store.writePart = async (_key, _attempt, index) => {
        active += 1;
        await new Promise((resolve) => setTimeout(resolve, index === 1 ? 1 : 8));
        active -= 1;
        if (index === 1) throw new Error("R2 answered 503");
      };
      const exec = session.exec;
      session.exec = async (command, options) => {
        if (command === "rm -rf .parts") activeAtCleanup = active;
        return exec(command, options);
      };
      const result = await installThemeDependencies(session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
      });
      expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_ARCHIVE_FAILED" });
      expect(activeAtCleanup).toBe(0);
      expect(read.mock.calls.length).toBeLessThan(PARTS.length);
      expect(store.manifests.size).toBe(0);
      expect(ran(calls, MARKED)).toEqual([]);
    });
  });

  // The bundler writes the path of a package into what it builds, and names
  // files by their content. With the lockfile's digest in that path, adding
  // a package nothing uses renamed 624 files (staging, 2026-12-23).
  describe("a build's own directory", () => {
    const inBuild = { ...INSTALL, root: THEME_BUILD_DEPENDENCY_ROOT };

    it("copies only the build attachment and reuses the same archive for preview", async () => {
      const store = storedArchive();
      for (const install of [true, false]) {
        const { session, calls } = standIn();
        const result = await installThemeDependencies(session, install ? inBuild : INSTALL, {
          install, store, physicalModules: true, addLog: logs().addLog,
        });
        expect(result).toEqual({ ok: true, source: "archive" });
        expect(ran(calls, /npm ci/)).toHaveLength(0);
        expect(calls.at(-1)!.command).toContain(
          install ? `cp -a ${THEME_BUILD_DEPENDENCY_ROOT}/node_modules /workspace/node_modules`
            : `ln -s ${INSTALL.root}/node_modules /workspace/node_modules`,
        );
      }
    });

    it("keeps isolated pnpm Astro component paths under the Vite root", async () => {
      const { session, calls } = standIn();
      const result = await installThemeDependencies(session, {
        ...inBuild,
        manager: {
          name: "pnpm", version: "10.34.5", lockfilePath: "pnpm-lock.yaml",
          files: [], settings: [],
        },
        supplyFrom: ASTRO.root,
      }, { install: true, addLog: logs().addLog });
      expect(result).toMatchObject({ ok: true });
      expect(calls.at(-1)!.command).toContain(
        `cp -a ${THEME_BUILD_DEPENDENCY_ROOT}/node_modules /workspace/node_modules`,
      );
    });

    it("is the same for every lockfile, and holds the set whose key it records", async () => {
      expect(THEME_BUILD_DEPENDENCY_ROOT).toBe("/opt/morph-deps/build");
      const { session, calls } = standIn((command) =>
        command.includes("cat ") && command.includes(".morph-installed 2>")
          ? { exitCode: 0, stdout: `${"b".repeat(64)}\n${sha(WHOLE)}` }
          : null,
      );
      session.readFile = async (path) =>
        path.endsWith("part-00000") ? PART_A : PART_B;
      const result = await installThemeDependencies(session, inBuild, {
        install: true,
        store: memoryDependencyArchiveStore(),
        addLog: logs().addLog,
      });
      // Another lockfile's set is there: not this one's, so it is replaced.
      expect(result).toEqual({ ok: true, source: "installed" });
      const installs = ran(calls, /\bnpm ci\b/);
      expect(installs).toHaveLength(1);
      expect(installs[0]!.command).toMatch(/^rm -rf \.morph-installed node_modules && /);
      expect(installs[0]!.cwd).toBe(THEME_BUILD_DEPENDENCY_ROOT);
      expect(calls.at(-1)!.command).toContain(
        `ln -s ${THEME_BUILD_DEPENDENCY_ROOT}/node_modules /workspace/node_modules`,
      );
    });

    it("is refused to a Live Preview, whose starts share a container", async () => {
      const { session, calls } = standIn();
      expect(
        await installThemeDependencies(session, inBuild, {
          install: false,
          store: storedArchive(),
          addLog: logs().addLog,
        }),
      ).toMatchObject({ ok: false, code: "THEME_DEPS_ROOT_INVALID" });
      expect(calls).toEqual([]);
    });

    // An install script may write down where its package is. A set installed
    // under one name is restored under the other, so each finds the other's.
    it("answers to the name the set has elsewhere, both ways", async () => {
      const building = standIn();
      building.session.readFile = async (path) =>
        path.endsWith("part-00000") ? PART_A : PART_B;
      await installThemeDependencies(building.session, inBuild, {
        install: true,
        store: memoryDependencyArchiveStore(),
        addLog: logs().addLog,
      });
      expect(building.calls[0]!.command).toContain(
        `ln -sfn ${THEME_BUILD_DEPENDENCY_ROOT} ${ROOT}`,
      );
      const previewing = standIn();
      await installThemeDependencies(previewing.session, INSTALL, {
        install: false,
        store: storedArchive(),
        addLog: logs().addLog,
        link: false,
      });
      expect(previewing.calls[0]!.command).toContain(
        `ln -sfn ${ROOT} ${THEME_BUILD_DEPENDENCY_ROOT}`,
      );
    });
  });

  // A build that used packages no archive records would publish what the
  // next preview or build cannot be shown to have: it fails instead (lead
  // decision, 2026-12-17).
  describe("when the archive cannot be stored", () => {
    const failingStore = (fail: "writePart" | "writeManifest") => {
      const store = memoryDependencyArchiveStore();
      store[fail] = async () => {
        throw new Error("R2 answered 503");
      };
      return store;
    };

    it.each(["writePart", "writeManifest"] as const)(
      "fails the build when %s fails, naming the cause, and links nothing",
      async (fail) => {
        const { session, calls } = standIn();
        const log = logs();
        const result = await installThemeDependencies(session, INSTALL, {
          install: true,
          store: failingStore(fail),
          addLog: log.addLog,
        });
        expect(result).toMatchObject({
          ok: false,
          code: "THEME_DEPS_ARCHIVE_FAILED",
        });
        if (!result.ok) expect(result.message).toContain("R2 answered 503");
        expect(log.lines.at(-1)).toMatchObject({ level: "error" });
        expect(ran(calls, /ln -s /)).toEqual([]);
        // Not recorded as installed: a later build in this container must
        // not read the set as whole and skip the archive.
        expect(ran(calls, MARKED)).toEqual([]);
      },
    );

    it("fails the build when the container cannot pack the set", async () => {
      const { session, calls } = standIn((command) =>
        command.includes("split -b")
          ? { exitCode: 1, stderr: "tar could not pack node_modules" }
          : null,
      );
      const result = await installThemeDependencies(session, INSTALL, {
        install: true,
        store: memoryDependencyArchiveStore(),
        addLog: logs().addLog,
      });
      expect(result).toMatchObject({
        ok: false,
        code: "THEME_DEPS_ARCHIVE_FAILED",
      });
      expect(ran(calls, MARKED)).toEqual([]);
      expect(ran(calls, /ln -s /)).toEqual([]);
    });

    it("records the install only once the archive's manifest is stored", async () => {
      const { session, calls } = standIn();
      const store = memoryDependencyArchiveStore();
      let markedBeforeManifest: boolean | null = null;
      const writeManifest = store.writeManifest.bind(store);
      store.writeManifest = async (installKey, manifest) => {
        markedBeforeManifest = ran(calls, MARKED).length > 0;
        return writeManifest(installKey, manifest);
      };
      expect(
        await installThemeDependencies(session, INSTALL, {
          install: true,
          store,
          addLog: logs().addLog,
        }),
      ).toEqual({ ok: true, source: "installed" });
      expect(markedBeforeManifest).toBe(false);
      expect(ran(calls, MARKED)).toHaveLength(1);
    });

    // A container that holds the set (an earlier build's, whose archive did
    // not reach the store) with no archive stored: stored now, or the build
    // fails; never a build on packages no archive records.
    it("archives a set the container already holds when the store has none, and fails if it cannot", async () => {
      const held = (command: string) =>
        command.includes(".morph-installed") && command.includes("cat ")
          ? { exitCode: 0, stdout: INSTALL.installKey }
          : null;
      const storing = standIn(held);
      const store = memoryDependencyArchiveStore();
      expect(
        await installThemeDependencies(storing.session, INSTALL, {
          install: true,
          store,
          addLog: logs().addLog,
        }),
      ).toEqual({ ok: true, source: "container" });
      expect(ran(storing.calls, /\bnpm ci\b/)).toEqual([]);
      expect(store.manifests.has(INSTALL.installKey)).toBe(true);

      const failing = standIn(held);
      expect(
        await installThemeDependencies(failing.session, INSTALL, {
          install: true,
          store: failingStore("writeManifest"),
          addLog: logs().addLog,
        }),
      ).toMatchObject({ ok: false, code: "THEME_DEPS_ARCHIVE_FAILED" });
      expect(ran(failing.calls, /ln -s /)).toEqual([]);

      // With the archive the held set was recorded against stored, the set
      // is used as it is: nothing packed, nothing restored.
      const matching = standIn((command) =>
        command.includes(".morph-installed") && command.includes("cat ")
          ? { exitCode: 0, stdout: `${INSTALL.installKey}\n${sha(WHOLE)}` }
          : null,
      );
      expect(
        await installThemeDependencies(matching.session, INSTALL, {
          install: true,
          store: storedArchive(),
          addLog: logs().addLog,
        }),
      ).toEqual({ ok: true, source: "container" });
      expect(ran(matching.calls, /split -b|tar -xzf/)).toEqual([]);
    });

    // A manifest merely being there is not enough: the set a container
    // holds must be the one the stored archive unpacks to. Held against
    // another archive, or against none it recorded, it is replaced by the
    // stored one, so the build runs on what a preview will restore.
    it.each([
      ["recorded against another archive", `\n${"0".repeat(64)}`],
      ["recorded against no archive", ""],
    ])("replaces a held set %s with the stored archive", async (_name, recorded) => {
      const { session, calls, written } = standIn((command) =>
        command.includes(".morph-installed") && command.includes("cat ")
          ? { exitCode: 0, stdout: `${INSTALL.installKey}${recorded}` }
          : null,
      );
      expect(
        await installThemeDependencies(session, INSTALL, {
          install: true,
          store: storedArchive(),
          addLog: logs().addLog,
        }),
      ).toEqual({ ok: true, source: "archive" });
      expect(ran(calls, /split -b|\bnpm ci\b/)).toEqual([]);
      const unpack = ran(calls, /tar -x/);
      expect(unpack).toHaveLength(1);
      expect(unpack[0]!.command).toContain(sha(WHOLE));
      expect(restoredPart(written, "part-00000")).toEqual(PART_A);
    });

    // Two builds of one lockfile at once. Their archives are not the same
    // bytes (tar records times; a postinstall writes what it likes), and
    // parts at fixed keys under one manifest could end up as one build's
    // manifest over the other's parts, refused by every later restore.
    // The claim keeps them apart while it can be asked; it cannot here.
    it("two builds storing the same set at once leave one whole archive, and both run on it", async () => {
      const OTHER_A = new Uint8Array(Buffer.from("other-build-part-a"));
      const OTHER_B = new Uint8Array(Buffer.from("other-build-part-b"));
      const OTHER_WHOLE = new Uint8Array(Buffer.concat([OTHER_A, OTHER_B]));
      const store = memoryDependencyArchiveStore();
      store.claimInstall = undefined;
      // The first build is held after its first part until the second build
      // has stored everything; then it writes its second part and manifest.
      let release!: () => void;
      const secondDone = new Promise<void>((resolve) => (release = resolve));
      let firstWrites = 0;
      const first = standIn();
      const firstStore: typeof store = {
        ...store,
        manifests: store.manifests,
        parts: store.parts,
        async writePart(installKey, attempt, index, bytes) {
          firstWrites += 1;
          if (firstWrites === 2) await secondDone;
          return store.writePart(installKey, attempt, index, bytes);
        },
      };
      const firstRun = installThemeDependencies(first.session, INSTALL, {
        install: true,
        store: firstStore,
        addLog: logs().addLog,
      });
      const second = standIn(undefined, [OTHER_A, OTHER_B]);
      const secondResult = await installThemeDependencies(second.session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
      });
      release();
      const firstResult = await firstRun;

      // The manifest that stands is the second build's, with its own parts.
      const standing = store.manifests.get(INSTALL.installKey)!;
      expect(standing.sha256).toBe(sha(OTHER_WHOLE));
      expect(await store.readPart(INSTALL.installKey, 0, standing.attempt)).toEqual(OTHER_A);
      expect(await store.readPart(INSTALL.installKey, 1, standing.attempt)).toEqual(OTHER_B);

      // Both builds answer ok. The one whose manifest lost runs on the
      // archive that stands: restored into its container, digest checked.
      expect(secondResult).toEqual({ ok: true, source: "installed" });
      expect(firstResult).toEqual({ ok: true, source: "archive" });
      const unpack = ran(first.calls, /tar -x/);
      expect(unpack).toHaveLength(1);
      expect(unpack[0]!.command).toContain(sha(OTHER_WHOLE));
      expect(restoredPart(first.written, "part-00000")).toEqual(OTHER_A);
      expect(restoredPart(first.written, "part-00001")).toEqual(OTHER_B);
      // Each container records the archive its set is.
      for (const calls of [first.calls, second.calls]) {
        expect(ran(calls, MARKED).at(-1)!.command).toContain(sha(OTHER_WHOLE));
      }

      // A later container restores it.
      const later = standIn();
      expect(
        await installThemeDependencies(later.session, INSTALL, {
          install: false,
          store,
          addLog: logs().addLog,
          link: false,
        }),
      ).toEqual({ ok: true, source: "archive" });
      expect(restoredPart(later.written, "part-00001")).toEqual(OTHER_B);
    });
  });

  describe("a set stored before archives were zstd", () => {
    const install = (
      store: ReturnType<typeof storedArchive>,
      container = standIn(undefined, [NEW_A, NEW_B]),
      options: Partial<Parameters<typeof installThemeDependencies>[2]> = {},
    ) =>
      installThemeDependencies(container.session, INSTALL, {
        install: true,
        store,
        addLog: logs().addLog,
        ...options,
      });
    const NEW_A = new Uint8Array(Buffer.from("zstd-part-a"));
    const NEW_B = new Uint8Array(Buffer.from("zstd-part-b"));
    const NEW_WHOLE = new Uint8Array(Buffer.concat([NEW_A, NEW_B]));

    it("is unpacked as gzip, and stored again as zstd by the build that restored it", async () => {
      const store = storedArchive(1);
      const container = standIn(undefined, [NEW_A, NEW_B]);
      expect(await install(store, container)).toEqual({ ok: true, source: "archive" });
      expect(ran(container.calls, /tar -x/)[0]!.command).toContain("tar -xzf");
      expect(ran(container.calls, /\bnpm ci\b/)).toEqual([]);
      const standing = store.manifests.get(INSTALL.installKey)!;
      expect(standing).toMatchObject({ format: 2, sha256: sha(NEW_WHOLE) });
      expect(ran(container.calls, MARKED).at(-1)!.command).toContain(sha(NEW_WHOLE));
      // Once: the next build finds nothing to store again.
      const later = standIn();
      expect(await install(store, later)).toEqual({ ok: true, source: "archive" });
      expect(ran(later.calls, /split -b/)).toEqual([]);
      expect(ran(later.calls, /tar -x/)[0]!.command).not.toContain("tar -xzf");
    });

    it("keeps its archive, and the build goes on, when it cannot be stored again", async () => {
      const store = storedArchive(1);
      const container = standIn((command) =>
        command.includes("split -b") ? { exitCode: 1, stderr: "no space" } : null,
      );
      expect(await install(store, container)).toEqual({ ok: true, source: "archive" });
      expect(store.manifests.get(INSTALL.installKey)).toMatchObject({
        format: 1,
        sha256: sha(WHOLE),
      });
      expect(ran(container.calls, MARKED).at(-1)!.command).toContain(sha(WHOLE));
    });

    it("stops at its own limit when storing is slow, and the build goes on", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const store = storedArchive(1);
        const writePart = store.writePart.bind(store);
        store.writePart = async (...part) => {
          vi.setSystemTime(Date.now() + 5 * 60_000);
          return writePart(...part);
        };
        const container = standIn(undefined, [NEW_A, NEW_B]);
        const deadline = themeBuildDeadline(Date.now() + 12 * 60_000);
        expect(await install(store, container, { deadline })).toEqual({
          ok: true,
          source: "archive",
        });
        expect(store.manifests.get(INSTALL.installKey)!.format).toBe(1);
        expect(ran(container.calls, /split -b/)[0]!.command).toMatch(/^timeout -k 5 \d+ sh -c '/);
        expect(ran(container.calls, /^rm -rf \.parts/)).not.toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves what another build stored meanwhile", async () => {
      const store = storedArchive(1);
      const writeManifest = store.writeManifest.bind(store);
      store.writeManifest = async (key, manifest, replace) => {
        store.manifests.set(key, { ...manifest, attempt: "99999999-9999-4999-8999-999999999999" });
        store.writeManifest = writeManifest;
        return writeManifest(key, manifest, replace && { etag: "gone" });
      };
      const container = standIn(undefined, [NEW_A, NEW_B]);
      expect(await install(store, container)).toEqual({ ok: true, source: "archive" });
      expect(store.manifests.get(INSTALL.installKey)!.attempt).toBe(
        "99999999-9999-4999-8999-999999999999",
      );
      expect(ran(container.calls, MARKED).at(-1)!.command).toContain(sha(WHOLE));
    });

    it("is not stored again by a Live Preview, nor by a build short of time", async () => {
      for (const options of [
        { install: false, link: false },
        { deadline: themeBuildDeadline(Date.now() + 5 * 60_000) },
      ]) {
        const store = storedArchive(1);
        const container = standIn();
        expect(await install(store, container, options)).toEqual({
          ok: true,
          source: "archive",
        });
        expect(ran(container.calls, /split -b/)).toEqual([]);
        expect(store.manifests.get(INSTALL.installKey)!.format).toBe(1);
      }
    });
  });

  it("refuses a dependency directory it did not name", async () => {
    const { session, calls } = standIn();
    const result = await installThemeDependencies(
      session,
      { ...INSTALL, root: "/workspace" },
      { install: true, addLog: logs().addLog },
    );
    expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_ROOT_INVALID" });
    expect(calls).toEqual([]);
  });
});

describe("a container without a network gets the set the build side produced", () => {
  it("restores the stored archive, checked part by part, and installs nothing", async () => {
    const { session, calls, written } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store: storedArchive(),
      addLog: logs().addLog,
      link: false,
    });
    expect(result).toEqual({ ok: true, source: "archive" });
    expect(restoredPart(written, "part-00000")).toEqual(PART_A);
    expect(restoredPart(written, "part-00001")).toEqual(PART_B);
    const unpack = ran(calls, /tar -x/);
    expect(unpack).toHaveLength(1);
    // The whole archive is checked in the container before it is unpacked.
    expect(unpack[0]!.command).toContain(sha(WHOLE));
    expect(unpack[0]!.command.indexOf("sha256sum")).toBeLessThan(
      unpack[0]!.command.indexOf("createZstdDecompress"),
    );
    expect(ran(calls, /\bnpm\b/)).toEqual([]);
    // The caller links the workspace itself.
    expect(ran(calls, /ln -s /)).toEqual([]);
  });

  it("is refused, and fetches nothing, when no archive is stored", async () => {
    const { session, calls } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store: memoryDependencyArchiveStore(),
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({ ok: false, code: "THEME_DEPS_NOT_INSTALLED" });
    expect(ran(calls, /\bnpm\b|curl|wget|git /)).toEqual([]);
    expect(ran(calls, /ln -s /)).toEqual([]);
  });

  it("refuses an archive whose part is not the one its manifest records", async () => {
    const store = storedArchive();
    store.parts.set(
      `${INSTALL.installKey}/1`,
      new Uint8Array(Buffer.from("archive-part-X")),
    );
    const { session, calls } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store,
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_DEPS_INTEGRITY_MISMATCH",
    });
    expect(ran(calls, /tar -x/)).toEqual([]);
    expect(ran(calls, /ln -s /)).toEqual([]);
  });

  it("refuses an archive the container did not receive whole", async () => {
    const { session, calls } = standIn((command) =>
      command.includes("tar -x")
        ? { exitCode: 41, stderr: "MORPH_ARCHIVE_DIGEST_MISMATCH" }
        : null,
    );
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store: storedArchive(),
      addLog: logs().addLog,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_DEPS_INTEGRITY_MISMATCH",
    });
    expect(ran(calls, /ln -s /)).toEqual([]);
  });

  it("uses the set a container already holds", async () => {
    const { session, calls } = standIn((command) =>
      command.includes(".morph-installed 2>/dev/null")
        ? { exitCode: 0, stdout: INSTALL.installKey }
        : null,
    );
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      addLog: logs().addLog,
    });
    expect(result).toEqual({ ok: true, source: "container" });
    expect(ran(calls, /\bnpm\b|tar /)).toEqual([]);
  });
});

describe("a dependency archive's parts", () => {
  it("are each what one write into a container carries, from the writer's own number", async () => {
    expect(THEME_DEPENDENCY_ARCHIVE_PART_BYTES).toBe(SANDBOX_WRITE_PART_BYTES);
    const { session, calls } = standIn();
    await installThemeDependencies(session, INSTALL, {
      install: true,
      store: memoryDependencyArchiveStore(),
      addLog: logs().addLog,
    });
    const packed = ran(calls, /split -b/);
    expect(packed).toHaveLength(1);
    expect(packed[0]!.command).toContain(
      `split -b ${SANDBOX_WRITE_PART_BYTES} `,
    );
  });

  it("are cut from tar's own output, so the whole archive is never a file beside them", () => {
    const command = packThemeDependencyArchiveCommand();
    expect(command).toMatch(/\{ tar -cf - node_modules .*\} \| \{ node .*\} \| split -b/);
    expect(command).not.toMatch(/> ?\.archive( |;|$)/);
  });

  it("of an archive stored in larger parts are written in pieces no write exceeds, in the part's place", async () => {
    // As an archive stored before the part size followed the writer's limit.
    const large = new Uint8Array(randomBytes(4 * 1024 * 1024));
    const last = new Uint8Array(Buffer.from("the-last-part"));
    const whole = new Uint8Array(Buffer.concat([large, last]));
    const store = memoryDependencyArchiveStore();
    store.parts.set(`${INSTALL.installKey}/0`, large);
    store.parts.set(`${INSTALL.installKey}/1`, last);
    store.manifests.set(INSTALL.installKey, {
      format: 1,
      installKey: INSTALL.installKey,
      sha256: sha(whole),
      sizeBytes: whole.byteLength,
      parts: [
        { sha256: sha(large), sizeBytes: large.byteLength },
        { sha256: sha(last), sizeBytes: last.byteLength },
      ],
    });
    const { session, calls, written } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store,
      addLog: logs().addLog,
      link: false,
    });
    expect(result).toEqual({ ok: true, source: "archive" });
    const parts = [...written.entries()]
      .filter(([path]) => RESTORE_PARTS.test(path))
      // Byte order, as the container's join reads them (LC_ALL=C).
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    expect(parts.length).toBe(3);
    for (const [path, bytes] of parts) {
      expect(bytes.byteLength, path).toBeLessThanOrEqual(
        SANDBOX_WRITE_PART_BYTES,
      );
    }
    expect(
      sha(new Uint8Array(Buffer.concat(parts.map(([, bytes]) => bytes)))),
    ).toBe(sha(whole));
    const unpack = ran(calls, /tar -x/);
    expect(unpack).toHaveLength(1);
    expect(unpack[0]!.command).toContain("LC_ALL=C");
    expect(unpack[0]!.command).toContain(sha(whole));
  });

  // The Sandbox SDK writes a command into the session's one long-lived
  // shell, so `set -e`, `exit` and `cd` in a command are the session's from
  // then on: after `set -e`, the next command that fails ends the shell
  // (found 2026-12-16: a build's first prerender pass, which fails by
  // design, ended the session of every Theme that installs its own packages).
  it("never change the session's shell: its options, its directory, or whether it lives", async () => {
    const changesShell = /(^|[;\n&|]\s*)(set -[a-z]|exit\b|cd\s|export\s)/;
    const inSubshell = /^\(\s[\s\S]*\s\)$/;
    const check = (calls: Call[]) => {
      for (const { command } of calls) {
        if (changesShell.test(command)) {
          expect(command, command.slice(0, 80)).toMatch(inSubshell);
        }
      }
    };
    // An install that also takes the adapter from the toolchain, archived.
    const installing = standIn();
    expect(
      await installThemeDependencies(
        installing.session,
        { ...INSTALL, supplyFrom: ASTRO.root },
        { install: true, store: memoryDependencyArchiveStore(), addLog: logs().addLog },
      ),
    ).toMatchObject({ ok: true, source: "installed" });
    expect(ran(installing.calls, /split -b/)).toHaveLength(1);
    expect(ran(installing.calls, /cp -a/)).toHaveLength(1);
    check(installing.calls);
    // A restore from the stored archive, as a Live Preview makes.
    const restoring = standIn();
    expect(
      await installThemeDependencies(restoring.session, INSTALL, {
        install: false,
        store: storedArchive(),
        addLog: logs().addLog,
        link: false,
      }),
    ).toMatchObject({ ok: true, source: "archive" });
    expect(ran(restoring.calls, /tar -x/)).toHaveLength(1);
    check(restoring.calls);
  });

  // The same, by a real shell that reads its commands as the session's does.
  describe.skipIf(process.platform !== "linux")("in a shell that outlives the command", () => {
    const session = (cwd: string, command: string) =>
      spawnSync("bash", ["--norc"], {
        cwd,
        encoding: "utf8",
        input: `${command}\nfalse\necho "SURVIVED:$PWD"\n`,
      });

    it("a later failing command does not end the shell after a pack", () => {
      const dir = mkdtempSync(join(tmpdir(), "morph-deps-session-"));
      try {
        mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
        writeFileSync(join(dir, "node_modules/pkg/index.bin"), randomBytes(9000));
        const result = session(dir, packThemeDependencyArchiveCommand(4096));
        expect(result.stdout, result.stderr).toContain(`SURVIVED:${dir}`);
        expect(readdirSync(join(dir, ".parts")).length).toBeGreaterThan(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("a pack that fails does not end the shell either", () => {
      const dir = mkdtempSync(join(tmpdir(), "morph-deps-session-"));
      try {
        // No node_modules: tar fails, and the command answers 1.
        const result = session(dir, packThemeDependencyArchiveCommand(4096));
        expect(result.stderr).toContain("tar could not pack node_modules");
        expect(result.stdout, result.stderr).toContain(`SURVIVED:${dir}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // GNU split, sha256sum and stat, as the Sandbox image has them.
  describe.skipIf(process.platform !== "linux")("packed by a real shell", () => {
    const pack = (cwd: string) =>
      spawnSync("sh", ["-c", packThemeDependencyArchiveCommand(4096)], {
        cwd,
        encoding: "utf8",
      });

    it("reports the digest, size and parts of an archive that unpacks to the same files", () => {
      const dir = mkdtempSync(join(tmpdir(), "morph-deps-pack-"));
      try {
        mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
        const body = randomBytes(40_000);
        writeFileSync(join(dir, "node_modules/pkg/index.bin"), body);
        const packed = pack(dir);
        expect(packed.status, packed.stderr).toBe(0);
        const lines = packed.stdout.trim().split("\n");
        const names = readdirSync(join(dir, ".parts")).sort();
        expect(names.length).toBeGreaterThan(1);
        expect(readdirSync(dir).sort()).toEqual([".parts", "node_modules"]);
        const bytes = names.map((name) => readFileSync(join(dir, ".parts", name)));
        const whole = Buffer.concat(bytes);
        expect(lines[0]).toBe(sha(new Uint8Array(whole)));
        expect(Number.parseInt(lines[1]!, 10)).toBe(whole.byteLength);
        expect(lines.slice(2)).toEqual(
          bytes.map((part) => `${sha(new Uint8Array(part))} ${part.byteLength}`),
        );
        for (const part of bytes) expect(part.byteLength).toBeLessThanOrEqual(4096);
        mkdirSync(join(dir, "out"));
        execFileSync("tar", ["-xf", "-", "-C", join(dir, "out")], {
          input: zstdDecompressSync(whole),
        });
        expect(
          readFileSync(join(dir, "out/node_modules/pkg/index.bin")).equals(body),
        ).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails, prints no listing and leaves no part when tar fails", () => {
      const dir = mkdtempSync(join(tmpdir(), "morph-deps-pack-"));
      try {
        // No node_modules: tar fails after split has started.
        const packed = pack(dir);
        expect(packed.status).not.toBe(0);
        expect(packed.stdout.trim()).toBe("");
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("the build container's disk", () => {
  const sandbox = (
    parseJsonc(readFileSync("wrangler.jsonc", "utf8")) as {
      containers: {
        class_name: string;
        instance_type: { vcpu: number; memory_mib: number; disk_mb: number };
      }[];
    }
  ).containers.find((container) => container.class_name === "Sandbox")!;

  it("holds the largest install measured with room to spare, within what its memory allows", () => {
    const { memory_mib, disk_mb } = sandbox.instance_type;
    // 2026-12-16, at 1 vCPU / 3 GiB: image, a 1.1 GB installed set, its
    // archive and the build peaked at 3.65 GB while the archive was still
    // written whole beside its parts (321 MB more than now).
    const MEASURED_PEAK_MB = 3650;
    expect(disk_mb).toBeGreaterThanOrEqual(Math.ceil(MEASURED_PEAK_MB * 1.5));
    // Cloudflare's custom instance types: at most 2 GB of disk per GiB of
    // memory, and 20 GB for an instance.
    expect(disk_mb).toBeLessThanOrEqual((memory_mib / 1024) * 2000);
    expect(disk_mb).toBeLessThanOrEqual(20_000);
  });
});

describe("the Theme's own root scripts", () => {
  it.each(["predev", "prebuild"] as const)("runs only %s after install, without implicit extra hooks", async (assetPhase) => {
    const { session, calls } = standIn(() => null);
    const result = await runThemeRootInstallScripts(
      session,
      { root: ROOT, rootScripts: ["prepare"], assetScripts: ["predev", "prebuild"] },
      { cwd: "/workspace", addLog: logs().addLog, assetPhase },
    );
    expect(result.ok).toBe(true);
    expect(calls.map(call => call.command)).toEqual([
      "npm run prepare 2>&1",
      "npm --ignore-scripts run " + assetPhase + " 2>&1",
    ]);
  });

  // `"postinstall": "pnpm cf-typegen"`: the script names the manager that
  // installed the project, and a preview has no network to fetch it from.
  it("find the package manager the set was installed with", async () => {
    const manager = {
      name: "pnpm" as const, version: "10.30.3", lockfilePath: "pnpm-lock.yaml",
      files: [], settings: [],
    };
    const { session, calls } = standIn(() => null);
    const withScripts = { ...INSTALL, manager, rootScripts: ["postinstall"] };
    await installThemeDependencies(session, withScripts, {
      install: true,
      addLog: logs().addLog,
    });
    const kept = calls.findIndex((call) =>
      call.command.includes("mv .npm-cache/manager/node_modules node_modules/.morph-manager;"),
    );
    expect(kept).toBeGreaterThan(0);
    expect(calls[kept]!.command).toMatch(/rm -rf \.npm-cache/);
    await runThemeRootInstallScripts(session, withScripts, {
      cwd: "/workspace",
      addLog: logs().addLog,
    });
    expect(calls.at(-1)!.command).toBe(
      `PATH="${ROOT}/node_modules/.morph-manager/.bin:$PATH" pnpm_config_verify_deps_before_run=false npm run postinstall 2>&1`,
    );
  });

  it("run in the workspace, in npm's order, and a failure is the build's", async () => {
    const { session, calls } = standIn((command) =>
      command.startsWith("npm run prepare") ? { exitCode: 1, stdout: "boom" } : null,
    );
    const result = await runThemeRootInstallScripts(
      session,
      { root: ROOT, rootScripts: ["postinstall", "prepare"] },
      { cwd: "/workspace", addLog: logs().addLog },
    );
    expect(calls.map((call) => [call.command, call.cwd])).toEqual([
      ["npm run postinstall 2>&1", "/workspace"],
      ["npm run prepare 2>&1", "/workspace"],
    ]);
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_DEPS_ROOT_SCRIPT_FAILED",
    });
    if (!result.ok) expect(result.message).toContain("boom");
  });

  // `npm run install` runs preinstall and postinstall around it, and
  // `npm run prepare` its own pair: asked for event by event, those four ran
  // twice (2026-12-17 review). Each is asked for once.
  it("asks npm once for a script and the pre and post scripts npm runs around it", () => {
    const commands = (events: readonly string[]) =>
      themeRootScriptCommands(events).map((step) => [step.command, step.events]);
    expect(
      commands([
        "preinstall",
        "install",
        "postinstall",
        "prepublish",
        "preprepare",
        "prepare",
        "postprepare",
      ]),
    ).toEqual([
      ["npm run install 2>&1", ["preinstall", "install", "postinstall"]],
      ["npm run prepublish 2>&1", ["prepublish"]],
      ["npm run prepare 2>&1", ["preprepare", "prepare", "postprepare"]],
    ]);
    // Without the script in the middle, nothing runs the pair for it.
    expect(commands(["preinstall", "postinstall", "postprepare"])).toEqual([
      ["npm run preinstall 2>&1", ["preinstall"]],
      ["npm run postinstall 2>&1", ["postinstall"]],
      ["npm run postprepare 2>&1", ["postprepare"]],
    ]);
    expect(commands(["install", "preprepare", "prepare"])).toEqual([
      ["npm run install 2>&1", ["install"]],
      ["npm run prepare 2>&1", ["preprepare", "prepare"]],
    ]);
    // Only npm's own events, whatever a caller hands in.
    expect(commands(["postinstall; rm -rf /", "build", "postinstall"])).toEqual([
      ["npm run postinstall 2>&1", ["postinstall"]],
    ]);
  });

  it("names every script a failed command ran, and logs each one that ran", async () => {
    const failing = standIn((command) =>
      command.startsWith("npm run install") ? { exitCode: 1, stdout: "boom" } : null,
    );
    const failed = await runThemeRootInstallScripts(
      failing.session,
      { root: ROOT, rootScripts: ["preinstall", "install", "postinstall"] },
      { cwd: "/workspace", addLog: logs().addLog },
    );
    expect(failing.calls.map((call) => call.command)).toEqual(["npm run install 2>&1"]);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.message).toContain('"preinstall", "install", "postinstall"');
    }

    const passing = standIn();
    const log = logs();
    expect(
      await runThemeRootInstallScripts(
        passing.session,
        { root: ROOT, rootScripts: ["preinstall", "install", "postinstall"] },
        { cwd: "/workspace", addLog: log.addLog },
      ),
    ).toEqual({ ok: true });
    expect(log.lines.map((line) => line.message)).toEqual([
      'Ran the Theme\'s "preinstall" script.',
      'Ran the Theme\'s "install" script.',
      'Ran the Theme\'s "postinstall" script.',
    ]);
  });

  // By npm itself: what the commands above make it run, in a real package.
  describe.skipIf(process.platform === "win32")("run by npm", () => {
    const EVENTS = [
      "preinstall",
      "install",
      "postinstall",
      "prepublish",
      "preprepare",
      "prepare",
      "postprepare",
    ] as const;
    const runIn = (declared: readonly string[]) => {
      const dir = mkdtempSync(join(tmpdir(), "morph-deps-scripts-"));
      try {
        writeFileSync(
          join(dir, "package.json"),
          JSON.stringify({
            name: "morph-root-scripts",
            version: "1.0.0",
            private: true,
            scripts: Object.fromEntries(
              declared.map((event) => [event, `echo ${event} >> ran.log`]),
            ),
          }),
        );
        // As the plan hands them over: npm's events the Theme declares, in
        // npm's order.
        const rootScripts = EVENTS.filter((event) => declared.includes(event));
        for (const step of themeRootScriptCommands(rootScripts)) {
          const result = spawnSync("sh", ["-c", step.command], {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...themeInstallEnvironment(join(dir, ".deps")),
              PATH: process.env.PATH ?? "",
            },
          });
          expect(result.status, `${step.command}\n${result.stdout}`).toBe(0);
        }
        return readFileSync(join(dir, "ran.log"), "utf8").trim().split("\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("each declared script runs exactly once, in the order npm ci runs them", () => {
      expect(runIn(EVENTS)).toEqual([...EVENTS]);
    }, 60_000);

    it.each([
      [["preinstall", "postinstall"]],
      [["postinstall"]],
      [["install", "prepare"]],
      [["preprepare", "postprepare", "prepublish"]],
    ])("%j: each once, in npm's order", (declared) => {
      expect(runIn(declared)).toEqual(
        EVENTS.filter((event) => declared.includes(event)),
      );
    }, 60_000);
  });
});

describe("the Sandbox runner's build of a Theme with its own lockfile", () => {
  const BUILD_ID = "0b1c2d3e-0000-4000-8000-00000000d3e5";

  function input(
    files = themeDependencyFixtureFiles(),
    framework: "astro" | "tanstack-start" = "astro",
  ) {
    return materializeThemeBuildInput({
      build: {
        id: BUILD_ID,
        storefrontId: "store",
        themeId: "theme",
        sourceRevisionId: "rev",
        status: "queued",
        inputHash: null,
        compilerId: null,
        compilerVersion: null,
        contentPublicationId: null,
        framework,
        inputHashFormat: 2,
        toolchainId: themeToolchainForFramework(framework).id,
      } as StorefrontThemeBuildDTO,
      revision: {
        id: "rev",
        storefrontId: "store",
        themeId: "theme",
        revisionNumber: 1,
        snapshot: files,
      } as unknown as StorefrontThemeRevisionDTO,
      astroThemes: true,
      nativeStartBuild: true,
    });
  }

  async function run(
    options: {
      framework?: "astro" | "tanstack-start";
      files?: { path: string; content: string }[];
      dependencyArchiveStore?: ThemeDependencyArchiveStore;
      deadlineMs?: number;
      /** A container whose files can be read while a command runs. */
      secondSession?: boolean;
      /** Runs while the build command does; the build then fails or not. */
      building?: () => Promise<void>;
      /** In place of the build command and all that follows it. */
      built?: () => Promise<{ success: boolean; errorMessage?: string }>;
      /** Told of each step in the order it happened. */
      event?: (name: string) => void;
    } = {},
  ) {
    const calls: Call[] = [];
    const ids: string[] = [];
    const sessions = new Set<string>();
    let destroyed = 0;
    const session = {
      ...(options.secondSession
        ? {
            async createSession({ id }: { id: string }) {
              sessions.add(id);
            },
          }
        : {}),
      async exec(
        command: string,
        execOptions?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
      ) {
        calls.push({
          command,
          cwd: execOptions?.cwd,
          env: execOptions?.env,
          timeoutMs: execOptions?.timeoutMs,
        });
        const toolchain = answerToolchainCommand(command);
        if (toolchain) return toolchain;
        if (options.secondSession && command.includes("split -b")) {
          return {
            success: true,
            exitCode: 0,
            stdout: `${sha(WHOLE)}\n${WHOLE.byteLength}\n${sha(PART_A)} ${PART_A.byteLength}\n${sha(PART_B)} ${PART_B.byteLength}\n`,
            stderr: "",
          };
        }
        // The build itself: stop there, the commands before it are the test.
        if (/\/node_modules\/\.bin\/(astro|vite) /.test(command)) {
          options.event?.("build started");
          await options.building?.();
          options.event?.("build ended");
          return { success: false, exitCode: 1, stdout: "", stderr: "stopped by the test" };
        }
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      },
      async writeFile() {},
      async mkdir() {},
      async readFile(path: string, readOptions?: { sessionId?: string }) {
        const part = { "part-00000": PART_A, "part-00001": PART_B }[path.slice(-10)];
        // The build's own session answers nothing while its command runs.
        if (part && readOptions?.sessionId && sessions.has(readOptions.sessionId)) {
          return part;
        }
        throw new Error("nothing is read before the build");
      },
      async destroy() {
        destroyed += 1;
        options.event?.("destroyed");
      },
    } as unknown as CloudflareSandboxSession;
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      astroThemes: true,
      sandboxProvider: {
        async getSandbox(id) {
          ids.push(id);
          return session;
        },
      },
      ...(options.dependencyArchiveStore
        ? { dependencyArchiveStore: options.dependencyArchiveStore }
        : {}),
      ...(options.deadlineMs !== undefined
        ? { deadlineMs: options.deadlineMs }
        : {}),
    });
    if (options.built) {
      vi.spyOn(
        runner as unknown as { runNativeBuild: () => Promise<unknown> },
        "runNativeBuild",
      ).mockImplementation(options.built);
    }
    const result = await runner.run(input(options.files, options.framework));
    return { result, calls, ids, destroyed };
  }

  it("ends a build that has run out of its whole time under the deadline's code, and destroys its container", async () => {
    const { result, calls, destroyed } = await run({ deadlineMs: 0 });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toMatch(/^THEME_BUILD_DEADLINE_EXCEEDED: /);
      expect(result.diagnosticsJson).toMatchObject({
        stage: "build-deadline",
        // Then what the step that ran out said.
        errors: [{ code: "THEME_BUILD_DEADLINE_EXCEEDED" }, {}],
      });
    }
    expect(calls.some((call) => /\bnpm ci\b/.test(call.command))).toBe(false);
    expect(destroyed).toBe(1);
  });

  it("gives the install and the build command no more than what is left of the build", async () => {
    const { calls } = await run({ deadlineMs: 200_000 });
    for (const pattern of [/\bnpm ci\b/, /\/node_modules\/\.bin\/astro /]) {
      const call = calls.find((candidate) => pattern.test(candidate.command))!;
      expect(call.timeoutMs, call.command).toBeGreaterThan(0);
      expect(call.timeoutMs, call.command).toBeLessThanOrEqual(200_000);
    }
  });

  it("fails, and builds nothing, when the installed set's archive cannot be stored", async () => {
    const store = memoryDependencyArchiveStore();
    store.writePart = async () => {
      throw new Error("R2 answered 503");
    };
    store.writeManifest = async () => {
      throw new Error("R2 answered 503");
    };
    const { result, calls } = await run({ dependencyArchiveStore: store });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toMatch(/^THEME_DEPS_ARCHIVE_FAILED: /);
      expect(result.diagnosticsJson).toMatchObject({
        stage: "theme-dependencies",
        errors: [{ code: "THEME_DEPS_ARCHIVE_FAILED" }],
      });
    }
    const order = calls.map((call) => call.command);
    expect(order.some((command) => /\bnpm ci\b/.test(command))).toBe(true);
    expect(order.some((command) => command.includes("/node_modules/.bin/astro "))).toBe(false);
    expect(order.some((command) => command.startsWith("npm run "))).toBe(false);
  });

  /**
   * The archive leaves the container while the build runs: it was packed,
   * and each part's digest taken, before any of the Theme's own code ran.
   */
  describe("storing the archive while it builds", () => {
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };

    it("starts the build before the archive is stored, and still stores it", async () => {
      const store = memoryDependencyArchiveStore();
      const { writePart } = store;
      const building = gate();
      const events: string[] = [];
      store.writePart = async (...args) => {
        await building.opened;
        await writePart(...args);
        events.push("part stored");
      };
      const { result, calls } = await run({
        dependencyArchiveStore: store,
        secondSession: true,
        building: async () => building.open(),
        event: (name) => events.push(name),
      });
      expect(events[0]).toBe("build started");
      expect(events.at(-1)).toBe("destroyed");
      // This build failed on its own; its packages are kept all the same.
      expect(result.success).toBe(false);
      if (!result.success) expect(result.errorMessage).toContain("stopped by the test");
      expect(store.manifests.get(INSTALL.installKey)!.sha256).toBe(sha(WHOLE));
      const order = calls.map((call) => call.command);
      expect(order.findIndex((command) => command.includes("split -b"))).toBeLessThan(
        order.findIndex((command) => command.startsWith("npm run ")),
      );
    });

    it("fails a build that succeeded, when the archive could not be stored", async () => {
      const store = memoryDependencyArchiveStore();
      store.writePart = async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("R2 answered 503");
      };
      const { result, destroyed } = await run({
        dependencyArchiveStore: store,
        secondSession: true,
        built: async () => ({ success: true }),
      });
      expect(result).toMatchObject({
        success: false,
        diagnosticsJson: {
          stage: "theme-dependencies",
          errors: [{ code: "THEME_DEPS_ARCHIVE_FAILED" }],
        },
      });
      expect(destroyed).toBe(1);
    });

    it("builds again on the archive another build stored first", async () => {
      const store = memoryDependencyArchiveStore();
      const { writeManifest } = store;
      store.writeManifest = async (installKey, manifest, replace) => {
        // The other build's, of the same packages, lands just before.
        const attempt = "99999999-9999-4999-8999-999999999999";
        manifest.parts.forEach((_, index) =>
          store.parts.set(
            `${installKey}/${attempt}/${index}`,
            store.parts.get(`${installKey}/${manifest.attempt}/${index}`)!,
          ),
        );
        store.manifests.set(installKey, { ...manifest, attempt });
        return writeManifest(installKey, manifest, replace);
      };
      let builds = 0;
      const { result, calls, destroyed } = await run({
        dependencyArchiveStore: store,
        secondSession: true,
        built: async () => {
          builds += 1;
          return { success: true };
        },
      });
      expect(result.success).toBe(true);
      expect(builds).toBe(2);
      expect(ran(calls, /\bnpm ci\b/)).toHaveLength(1);
      expect(ran(calls, /tar -x/)).toHaveLength(1);
      // The first container; the second is the result's to release.
      expect(destroyed).toBe(1);
    });

    it("waits for what is still being read before it destroys the container", async () => {
      const store = memoryDependencyArchiveStore();
      const events: string[] = [];
      store.writePart = async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push("part ended");
        throw new Error("R2 answered 503");
      };
      await run({
        dependencyArchiveStore: store,
        secondSession: true,
        event: (name) => events.push(name),
      });
      expect(events.filter((name) => name === "part ended")).toHaveLength(2);
      expect(events.at(-1)).toBe("destroyed");
    });
  });

  it("says in the build log which package brings a Vite of its own", async () => {
    const { result } = await run({
      files: themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          lock.packages["node_modules/ms/node_modules/vite"] = {
            version: "7.3.5",
            resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
            integrity: "sha512-AAAA",
          };
        }),
      }),
    });
    const warned = (result.logs ?? []).filter(
      (line) => line.level === "warn" && line.message.includes("vite 7.3.5"),
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]!.message).toContain('"ms"');
  });

  it.each([
    ["direct", true],
    ["visitor", true],
    ["unrelated", false],
    ["comment", false],
  ] as const)("chooses the build layout for a lifecycle symlink check (%s)", async (mode, reject) => {
    const files = themeDependencyFixtureFiles();
    const guard = 'if (lstatSync(path).isSymbolicLink()) throw new Error("linked")';
    files.find((file) => file.path === "tools/postinstall.mjs")!.content = [
      'import { lstatSync } from "node:fs";',
      'const rootPath = "node_modules";',
      mode === "visitor" ? `const walk = (path) => { ${guard} }; walk(join(root, "node_modules"));`
        : mode === "comment" ? "// " + guard
        : mode === "unrelated" ? guard.replace("(path)", '("other")') : guard.replace("(path)", "(rootPath)"),
    ].join("\n");
    const { calls } = await run({ files });
    const commands = calls.map((call) => call.command);
    const attach = commands.findIndex((cmd) =>
      cmd.includes(`${reject ? "cp -a" : "ln -s"} ${THEME_BUILD_DEPENDENCY_ROOT}/node_modules /workspace/node_modules`));
    expect(attach).toBeGreaterThan(0);
    expect(commands.findIndex((cmd) => cmd.startsWith("npm run postinstall"))).toBeGreaterThan(attach);
    const bin = reject ? "/workspace" : THEME_BUILD_DEPENDENCY_ROOT;
    expect(commands.some((cmd) => cmd.startsWith(`${bin}/node_modules/.bin/astro build `))).toBe(true);
  });

  it("installs in the build's own container, then runs the Theme's scripts and its own Astro", async () => {
    const { result, calls, ids, destroyed } = await run();
    expect(result.success).toBe(false);
    // One container, named by the build id and never by a deployment's.
    expect(ids).toEqual([BUILD_ID]);
    expect(destroyed).toBe(1);

    const order = calls.map((call) => call.command);
    const at = (pattern: RegExp) => order.findIndex((command) => pattern.test(command));
    const manifestCheck = at(/^sha256sum .*toolchain\.manifest\.json$/);
    const installed = at(/\bnpm ci\b/);
    const linked = at(new RegExp(`ln -s ${THEME_BUILD_DEPENDENCY_ROOT}/node_modules /workspace/node_modules`));
    const postinstall = at(/^npm run postinstall/);
    const built = at(new RegExp(`^${THEME_BUILD_DEPENDENCY_ROOT}/node_modules/\\.bin/astro build `));
    expect(manifestCheck).toBeGreaterThanOrEqual(0);
    expect(installed).toBeGreaterThan(manifestCheck);
    expect(linked).toBeGreaterThan(installed);
    expect(postinstall).toBeGreaterThan(linked);
    expect(built).toBeGreaterThan(postinstall);
    // Never linked to the image's toolchain, and never built with its binary.
    expect(order.some((command) => command.includes(`ln -s ${ASTRO.root}/node_modules`))).toBe(false);
    expect(order.some((command) => command.startsWith(`${ASTRO.root}/node_modules/.bin/astro`))).toBe(false);
  });

  it("builds a TanStack Start Theme with its own packages and their Vite", async () => {
    const start = themeToolchainForFramework("tanstack-start");
    const { calls } = await run({
      files: startDependencyFixtureFiles(),
      framework: "tanstack-start",
    });
    const order = calls.map((call) => call.command);
    const at = (pattern: RegExp) => order.findIndex((command) => pattern.test(command));
    const installed = at(/\bnpm ci\b/);
    const linked = at(new RegExp(`ln -s ${THEME_BUILD_DEPENDENCY_ROOT}/node_modules /workspace/node_modules`));
    const built = at(new RegExp(`${THEME_BUILD_DEPENDENCY_ROOT}/node_modules/\\.bin/vite build `));
    expect(installed).toBeGreaterThanOrEqual(0);
    expect(linked).toBeGreaterThan(installed);
    expect(built).toBeGreaterThan(linked);
    expect(order.some((command) => command.includes(`${start.root}/node_modules/.bin/vite`))).toBe(false);
  });

  it("builds a Start Theme whose lockfile cannot be used on the toolchain, as before, and says why when that fails", async () => {
    const start = themeToolchainForFramework("tanstack-start");
    const { result, calls } = await run({
      files: startDependencyFixtureFiles({ lockfile: null }),
      framework: "tanstack-start",
    });
    const order = calls.map((call) => call.command);
    expect(order.some((command) => /\bnpm ci\b/.test(command))).toBe(false);
    expect(order.some((command) => command.includes(`${start.root}/node_modules/.bin/vite build `))).toBe(true);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errorMessage).toContain("stopped by the test");
    expect(result.errorMessage).toContain("THEME_DEPS_LOCKFILE_MISSING");
    expect(result.errorMessage).toContain("nanoid, zustand");
    expect((result.logs ?? []).map((line) => line.message).join("\n")).toContain(
      "THEME_DEPS_LOCKFILE_MISSING",
    );
  });

  it("hands no command of the build a credential", async () => {
    const { calls } = await run();
    const names = new Set(calls.flatMap((call) => Object.keys(call.env ?? {})));
    for (const name of names) {
      expect(name, name).not.toMatch(
        /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|ACCOUNT|BETTER_AUTH|DATABASE|R2_/i,
      );
    }
    // The one CLOUDFLARE_* name a build may carry is a file path of its own.
    expect([...names].filter((name) => name.startsWith("CLOUDFLARE_"))).toEqual([
      "CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH",
    ]);
    for (const call of calls) {
      for (const value of Object.values(call.env ?? {})) {
        expect(value).not.toMatch(/token|secret|password/i);
      }
    }
  });

  it("refuses a lockfile against the platform's pinned set before any container starts", async () => {
    const ids: string[] = [];
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      astroThemes: true,
      sandboxProvider: {
        async getSandbox(id) {
          ids.push(id);
          throw new Error("no container may start");
        },
      },
    });
    const good = input();
    const lock = JSON.parse(
      good.files.find((file) => file.path === "package-lock.json")!.content,
    );
    lock.packages["node_modules/astro"].version = "7.3.5";
    const result = await runner.run({
      ...good,
      files: good.files.map((file) =>
        file.path === "package-lock.json"
          ? { ...file, content: JSON.stringify(lock) }
          : file,
      ),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toMatch(/^UNSUPPORTED_THEME_TOOLCHAIN: /);
      expect(result.diagnosticsJson?.stage).toBe("theme-dependencies");
    }
    expect(ids).toEqual([]);
  });
});

describe("concurrent dependency archive restore", () => {
  it("reads and writes multiple archive parts concurrently and verifies sha256 in a single pass before untar", async () => {
    const parts = Array.from({ length: 6 }, (_, index) =>
      new Uint8Array(Buffer.from(`part-${index}-payload`)),
    );
    const whole = new Uint8Array(Buffer.concat(parts));
    let inFlight = 0;
    let maxInFlight = 0;
    const base = memoryDependencyArchiveStore();
    const store: ThemeDependencyArchiveStore = {
      ...base,
      async readManifest() {
        return {
          etag: "etag-1",
          manifest: {
            format: 1,
            installKey: INSTALL.installKey,
            sha256: sha(whole),
            sizeBytes: whole.byteLength,
            parts: parts.map((bytes) => ({
              sha256: sha(bytes),
              sizeBytes: bytes.byteLength,
            })),
          },
        };
      },
      async readPart(_installKey, index) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        try {
          return parts[index]!;
        } finally {
          inFlight -= 1;
        }
      },
    };
    const { session, calls, written } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store,
      addLog: () => {},
    });
    expect(result).toEqual({ ok: true, source: "archive" });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(written.size).toBe(6);
    const unpackCall = calls.find((c) => c.command.includes("tar -x"));
    expect(unpackCall).toBeDefined();
    expect(unpackCall!.command).toContain("tee .archive | sha256sum");
    expect(unpackCall!.command.indexOf(sha(whole))).toBeLessThan(
      unpackCall!.command.indexOf("tar -xzf .archive;"),
    );
  });

  it("refuses a corrupted part digest without unpacking", async () => {
    const parts = Array.from({ length: 4 }, (_, index) =>
      new Uint8Array(Buffer.from(`part-${index}-payload`)),
    );
    const whole = new Uint8Array(Buffer.concat(parts));
    const store: ThemeDependencyArchiveStore = {
      ...memoryDependencyArchiveStore(),
      async readManifest() {
        return {
          etag: "etag-1",
          manifest: {
            format: 1,
            installKey: INSTALL.installKey,
            sha256: sha(whole),
            sizeBytes: whole.byteLength,
            parts: parts.map((bytes) => ({
              sha256: sha(bytes),
              sizeBytes: bytes.byteLength,
            })),
          },
        };
      },
      async readPart(_installKey, index) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return index === 1 ? new Uint8Array(Buffer.from("corrupted-part-data")) : parts[index]!;
      },
    };
    const { session, calls } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store,
      addLog: () => {},
    });
    expect(result).toMatchObject({
      ok: false,
      code: "THEME_DEPS_INTEGRITY_MISMATCH",
    });
    expect(calls.some((c) => c.command.includes("tar -x"))).toBe(false);
  });

  it("reports which dependency source was used and where restore time went", async () => {
    const parts = [new Uint8Array(Buffer.from("metric-a")), new Uint8Array(Buffer.from("metric-b"))];
    const whole = new Uint8Array(Buffer.concat(parts));
    const base = memoryDependencyArchiveStore();
    base.parts.set(`${INSTALL.installKey}/0`, parts[0]!);
    base.parts.set(`${INSTALL.installKey}/1`, parts[1]!);
    const store: ThemeDependencyArchiveStore = {
      ...base,
      async readManifest() {
        return {
          etag: "etag-metrics",
          manifest: {
            format: 1,
            installKey: INSTALL.installKey,
            sha256: sha(whole),
            sizeBytes: whole.byteLength,
            parts: parts.map((bytes) => ({ sha256: sha(bytes), sizeBytes: bytes.byteLength })),
          },
        };
      },
    };
    let captured: any;
    const { session } = standIn();
    const result = await installThemeDependencies(session, INSTALL, {
      install: false,
      store,
      addLog: () => {},
      onTimings: (timings) => { captured = timings; },
    });
    expect(result).toEqual({ ok: true, source: "archive" });
    expect(captured).toMatchObject({
      installKey: INSTALL.installKey,
      install: false,
      ok: true,
      source: "archive",
      restoreCalls: 1,
      restoreParts: parts.length,
    });
    expect(captured.totalMs).toBeGreaterThanOrEqual(0);
    expect(captured.manifestLookupMs).toBeGreaterThanOrEqual(0);
    expect(captured.restoreReadCumulativeMs).toBeGreaterThanOrEqual(0);
    expect(captured.restoreWriteCumulativeMs).toBeGreaterThanOrEqual(0);
    expect(captured.restoreUnpackMs).toBeGreaterThanOrEqual(0);
    expect(captured.restoreMs).toBeGreaterThanOrEqual(0);
  });
});
