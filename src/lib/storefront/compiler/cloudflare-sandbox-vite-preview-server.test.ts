// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREVIEW_IDLE_BACKGROUND_MS } from "@/routes/_editor/-components/preview-idle-guard";
import { parseSleepAfterMs } from "@/server/preview-idle";
import type { PreviewViteCacheSavePlan } from "./preview-vite-cache";
import type { PreviewSitePlan } from "./r2-preview-package-snapshots";
import {
  countedSandbox,
  sandboxPackAware,
} from "./sandbox-file-sink.test-support";
import {
  routeRecordAnswerFor,
  routeRecordKindAnswer,
  routeRecordTextAnswer,
} from "../theme-framework/route-manifest-record.test-support";
import {
  managedAstroRouteGeneratorVersion,
  MANAGED_START_ROUTE_CONFIG,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
  ROUTE_MANIFEST_HOOKS_PATH,
  ROUTE_MANIFEST_READ_TIMEOUT_MS,
  ROUTE_MANIFEST_RECORD_PATH,
  routeRecordReadCommand,
} from "../theme-framework/route-manifest-container";
import { astroRouteManifest } from "../theme-framework/route-manifest-astro-capture";
import { routeManifestInputDigest } from "../theme-framework/route-manifest";
import {
  NATIVE_PREVIEW_CONFIG_PATH,
  NATIVE_PREVIEW_NODE_OPTIONS,
  NATIVE_PREVIEW_STAGE,
  NATIVE_PREVIEW_WRANGLER_PATH,
} from "../theme-framework/tanstack-start-native-preview";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { isDirtyWorkspaceMarker } from "./theme-workspace-path";
import { THEME_PREVIEW_BRIDGE_CAPABILITIES } from "./theme-preview-bridge-entry";
import { planFencedStart, planFencedWrite } from "./preview-write-fence";
import {
  applyPreviewFenceRequest,
  extractInlineFenceRequest,
  type PreviewContentRequest,
  PREVIEW_FENCE_LEDGER_PATH,
  PREVIEW_START_STAGING_PREFIX,
  runFencedWriteInSandbox,
  type FenceIo,
  type FenceSandbox,
  type FencedWriteRequest,
} from "./preview-write-fence-sandbox";
import {
  CloudflareSandboxVitePreviewServer,
  THEME_PREVIEW_SERVER_PORT,
  THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
  THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
  type PreviewServerProvider,
  type PreviewServerSession,
} from "./cloudflare-sandbox-vite-preview-server";
import {
  checkPreviewStartAttempt,
  claimPreviewStartAttempt,
  endPreviewStartAttempts,
  PREVIEW_START_ATTEMPT_STORAGE_KEY,
} from "./preview-start-attempt-guard";
import {
  START_TOOLCHAIN,
  answerToolchainCommand,
} from "./sandbox-toolchain.test-support";
import { astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import { enterPreviewStart } from "./preview-server-observation";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  editedLockfile,
  memoryDependencyArchiveStore,
  startDependencyFixtureFiles,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";

type Harness = {
  session: PreviewServerSession;
  written: Map<string, string>;
  encodings: Map<string, string>;
  writePaths: string[];
  deletedPaths: string[];
  /** Dev servers launched: a refused serve gate launches none. */
  commands: string[];
  /** Serve-gated launches the ledger refused (`gatedServeCommand`). */
  gated: string[];
  /** Symlinks the fence made in the container: link path to target. */
  links: Map<string, string>;
  /** Every link the fence was asked to make, in order. */
  linkOps: Array<{ link: string; target: string }>;
  envs: Array<Record<string, string> | undefined>;
  cwds: Array<string | undefined>;
  exposed: Array<{ port: number; hostname: string }>;
  unexposed: number[];
  killed: Array<string | undefined>;
  destroyed: number;
  sleepAfter: Array<string | number>;
  waitedPorts: Array<{ port: number; path?: string }>;
};

function parseFenceCommand(
  command: string,
  written: ReadonlyMap<string, string>,
): {
  /** Null for a run whose script travelled in the command (`node -e`). */
  scriptPath: string | null;
  requestPath: string | null;
  request: FencedWriteRequest | PreviewContentRequest;
} | null {
  // The script in the command and the request as base64 of its JSON: no
  // file is written for the run (runFencedWriteInSandbox's one-exec form).
  const inlineExec = /^node -e '(?:[^']|'\\'')*' '([A-Za-z0-9+/=]+)'$/s.exec(
    command,
  );
  if (inlineExec) {
    return {
      scriptPath: null,
      requestPath: null,
      request: JSON.parse(
        Buffer.from(inlineExec[1]!, "base64").toString("utf8"),
      ) as FencedWriteRequest | PreviewContentRequest,
    };
  }
  const withRequestFile = /^node (\S+) (\S+)$/.exec(command);
  if (withRequestFile) {
    const raw = written.get(withRequestFile[2]!);
    if (raw === undefined) return null;
    return {
      scriptPath: withRequestFile[1]!,
      requestPath: withRequestFile[2]!,
      request: JSON.parse(raw) as FencedWriteRequest | PreviewContentRequest,
    };
  }
  const inlineOnly = /^node (\S+)$/.exec(command);
  if (!inlineOnly) return null;
  const scriptSource = written.get(inlineOnly[1]!);
  if (!scriptSource) return null;
  const request = extractInlineFenceRequest(scriptSource);
  if (!request) return null;
  return {
    scriptPath: inlineOnly[1]!,
    requestPath: null,
    request,
  };
}

const createSession = (
  behaviour: "ready" | "log-ready" | "silent" | "exit" = "ready",
): Harness => {
  const written = new Map<string, string>();
  /** The `encoding` each write was given: "base64" for bytes. */
  const encodings = new Map<string, string>();
  const writePaths: string[] = [];
  const deletedPaths: string[] = [];
  const commands: string[] = [];
  const gated: string[] = [];
  const links = new Map<string, string>();
  const linkOps: Array<{ link: string; target: string }> = [];
  const envs: Array<Record<string, string> | undefined> = [];
  const cwds: Array<string | undefined> = [];
  const exposed: Array<{ port: number; hostname: string }> = [];
  const unexposed: number[] = [];
  const killed: Array<string | undefined> = [];
  const sleepAfter: Array<string | number> = [];
  const waitedPorts: Array<{ port: number; path?: string }> = [];
  let destroyed = 0;

  // The container's disk, over the same map: `exec` applies a fenced request
  // with `applyFencedRequest` itself, the source the container runs.
  const io: FenceIo = {
    readText: (file) => written.get(file) ?? null,
    writeText(file, content) {
      writePaths.push(file);
      written.set(file, content);
    },
    moveFile(from, to) {
      const content = written.get(from);
      if (content === undefined) throw new Error(`ENOENT: ${from}`);
      written.delete(from);
      writePaths.push(to);
      written.set(to, content);
    },
    removeFile(file) {
      if (written.delete(file)) deletedPaths.push(file);
    },
    removeTree(dir) {
      for (const file of [...written.keys()]) {
        if (file.startsWith(`${dir}/`)) written.delete(file);
      }
    },
    within(root, relative) {
      const resolved = path.posix.resolve(root, relative);
      if (!resolved.startsWith(`${root}/`)) {
        throw new Error(`PREVIEW_FENCE_PATH_ESCAPE: ${relative}`);
      }
      return resolved;
    },
    replaceLink(target, link) {
      linkOps.push({ link, target });
      links.set(link, target);
    },
  };

  /**
   * One run of the fence script: its request applied under "the lock" by
   * the same dispatch the script runs (`applyPreviewFenceRequest`), and the
   * script and request files removed, as the script removes them.
   */
  const runFenceScript = (
    fenced: NonNullable<ReturnType<typeof parseFenceCommand>>,
  ) => {
    const { scriptPath, requestPath, request } = fenced;
    if (scriptPath) written.delete(scriptPath);
    if (requestPath) written.delete(requestPath);
    return applyPreviewFenceRequest(
      { ...io, renameInto: (from, to) => io.moveFile(from, to) },
      PREVIEW_FENCE_LEDGER_PATH,
      request,
      { planFencedWrite, planFencedStart },
    );
  };

  const session: PreviewServerSession = {
    async mkdir() {},
    async writeFile(path, content, options) {
      writePaths.push(path);
      written.set(path, String(content));
      if (options?.encoding) encodings.set(path, options.encoding);
    },
    async readFile(path) {
      if (!written.has(path)) throw new Error("ENOENT");
      return { content: written.get(path)! };
    },
    async listFiles() {
      return {
        success: true,
        files: Array.from(written.keys(), (absolutePath) => ({
          absolutePath,
          type: "file" as const,
        })),
      };
    },
    async deleteFile(path) {
      deletedPaths.push(path);
      written.delete(path);
    },
    async startProcess(command, options) {
      // A guarded start launches its dev server through the serve gate
      // (`gatedServeCommand`): the shell runs the fence script, and execs
      // the dev server only if the ledger still names this start's claim.
      // A refused gate exits; no dev server runs, so it is not a command.
      const gate = /^sh -c 'node (\S+) (\S+) && exec (.+)'$/.exec(command);
      if (gate) {
        const standing = runFenceScript(
          parseFenceCommand(`node ${gate[1]!} ${gate[2]!}`, written)!,
        ) as {
          ownership?: string;
        };
        if (standing.ownership !== "owner") {
          gated.push(command);
          return {
            id: `gated-${gated.length}`,
            waitForPort: async () => {
              throw new Error("Process exited before the port was ready.");
            },
          };
        }
      }
      commands.push(command);
      envs.push(options?.env);
      cwds.push(options?.cwd);
      return {
        id: "proc-1",
        ...(behaviour === "log-ready"
          ? {}
          : {
              waitForPort: async (
                port: number,
                options?: { path?: string },
              ) => {
                waitedPorts.push({ port, path: options?.path });
                if (behaviour === "ready") return;
                if (behaviour === "exit") {
                  throw new Error("Process exited before the port was ready.");
                }
                await new Promise(() => {});
              },
            }),
      };
    },
    async exposePort(port, options) {
      exposed.push({ port, hostname: options.hostname });
      return { url: `https://${port}-sbx-tok.${options.hostname}` };
    },
    async unexposePort(port) {
      unexposed.push(port);
    },
    async killProcess(id) {
      killed.push(id);
    },
    async setSleepAfter(value) {
      sleepAfter.push(value);
    },
    async destroy() {
      destroyed += 1;
    },
    async exec(command) {
      if (command.includes("morph-preview-request-trace.txt")) {
        // No Vite of this container has written one.
        return {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: "gzip: the record: No such file or directory",
        };
      }
      // The image's answer to the toolchain check (theme-toolchains.ts).
      const toolchainAnswer = answerToolchainCommand(command);
      if (toolchainAnswer) return toolchainAnswer;
      const removal = /^rm -rf (\S+)$/.exec(command);
      if (removal) {
        io.removeTree(removal[1]!);
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }
      const updateCheckSeed =
        /^mkdir -p \/tmp\/update-check && printf '%s' '([^']+)' \| tee (.+) >\/dev\/null$/.exec(
          command,
        );
      if (updateCheckSeed) {
        for (const target of updateCheckSeed[2]!.trim().split(/\s+/)) {
          written.set(target, updateCheckSeed[1]!);
        }
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }
      const fenced = parseFenceCommand(command, written);
      if (!fenced) throw new Error(`Unexpected command: ${command}`);
      const result = runFenceScript(fenced);
      return {
        success: true,
        exitCode: 0,
        stdout: JSON.stringify(result),
        stderr: "",
      };
    },
  };

  return {
    session,
    cwds,
    gated,
    links,
    linkOps,
    written,
    encodings,
    writePaths,
    deletedPaths,
    commands,
    envs,
    exposed,
    unexposed,
    killed,
    sleepAfter,
    waitedPorts,
    get destroyed() {
      return destroyed;
    },
  } as Harness;
};

/**
 * What landed in the workspace, in order. The container's own files — the
 * fence script, its request, the ledger, a start's staging — are not the
 * workspace, and the tests below are about the workspace.
 */
const workspaceWrites = (harness: Harness) =>
  harness.writePaths.filter((file) => file.startsWith("/workspace/"));

const THEME = [
  {
    path: "src/routes/__root.tsx",
    content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
  },
  {
    path: "src/components/Hero.tsx",
    content: `export const contentFields = { heading: { type: "text" } } as const;\nexport default function Hero({ heading }: { heading?: string }) { return <h1>{heading}</h1>; }\n`,
  },
  {
    path: "src/pages/index.tsx",
    content: `import Hero from "../components/Hero";\nexport default () => <Hero heading="Hi" />;\n`,
  },
];

const startWith = (
  harness: Harness,
  overrides: Partial<
    Parameters<CloudflareSandboxVitePreviewServer["start"]>[0]
  > = {},
  options: ConstructorParameters<
    typeof CloudflareSandboxVitePreviewServer
  >[0] = {},
) => {
  const server = new CloudflareSandboxVitePreviewServer({
    sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
    sandboxBinding: {},
    ...options,
  });
  return server.start({
    previewId: "preview-1",
    files: THEME,
    entry: "src/pages/index.tsx",
    previewHostname: "preview.example.com",
    platformHostEnv: { PUBLIC_URL: "https://admin.example.net" },
    ...overrides,
  });
};

describe("CloudflareSandboxVitePreviewServer", () => {
  it("writes a binary file kept under src/ into the workspace as its bytes", async () => {
    // docs/astro-theme-plan.md 5.2.5: the same by-reference path as public/.
    const harness = createSession("ready");
    const hero = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 250, 251]);
    // Its real digest: the container holds what it lays out to it.
    const digest = createHash("sha256").update(hero).digest("hex");
    const result = await startWith(harness, {
      files: [
        ...THEME,
        { path: "src/assets/hero.png", binary: { digest, sizeBytes: hero.byteLength } },
      ] as never,
      loadBinary: async (ref) => {
        if (ref.digest !== digest) throw new Error("unknown blob");
        return hero;
      },
    });
    expect(result.ok).toBe(true);
    // Staged, then moved into place by the fenced start; it arrives as the
    // base64 of its bytes, never as text.
    expect(harness.written.get("/workspace/src/assets/hero.png")).toBe(
      Buffer.from(hero).toString("base64"),
    );
    const stagedAs = [...harness.encodings.entries()].filter(([, encoding]) => encoding === "base64");
    expect(stagedAs.length).toBeGreaterThan(0);
  });

  describe("where the container may read its own files", () => {
    const hero = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    const digest = createHash("sha256").update(hero).digest("hex");
    const files = [
      ...THEME,
      { path: "public/hero.png", binary: { digest, sizeBytes: hero.byteLength } },
    ] as never;
    /** Runs the pull's plan on the harness's disk; `token` null refuses it. */
    const withTransfers = (harness: Harness, token: string | null) => {
      const events: string[] = [];
      const plans: { files: { path: string }[] }[] = [];
      const base = sandboxPackAware(harness.session, { text: true });
      const session = {
        ...base,
        openFileTransfer: async (listed: readonly { key: string }[]) => {
          events.push(`open ${listed.map((file) => file.key).join()}`);
          return token;
        },
        sealFileTransfers: async () => void events.push("seal"),
        exec: async (command: string) => {
          const pull = /^node \/tmp\/morph-pull-\S+ (\S+)$/.exec(command);
          if (!pull) return base.exec(command);
          const plan = JSON.parse(harness.written.get(pull[1]!)!);
          plans.push(plan);
          for (const file of plan.files) {
            harness.written.set(file.path, Buffer.from(hero).toString("base64"));
          }
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        },
        startProcess: async (...args: Parameters<PreviewServerSession["startProcess"]>) => {
          events.push("serve");
          return base.startProcess(...args);
        },
      } as PreviewServerSession;
      return {
        events,
        plans,
        options: {
          sandboxProvider: { getSandbox: async () => session },
          sourceBlobKey: (key: string) => `theme-source/${key}`,
        },
      };
    };

    it("has it read the binaries, and closes that before the dev server starts", async () => {
      const harness = createSession("ready");
      const { events, plans, options } = withTransfers(harness, "a".repeat(64));
      const loadBinary = vi.fn(async () => hero);
      const result = await startWith(harness, { files, loadBinary }, options);
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(events).toEqual([`open theme-source/${digest}`, "seal", "serve"]);
      expect(plans[0]!.files[0]!.path.startsWith(PREVIEW_START_STAGING_PREFIX)).toBe(true);
      expect(plans[0]).toMatchObject({ kept: "/opt/morph-site/files" });
      expect(loadBinary).not.toHaveBeenCalled();
      expect(harness.written.get("/workspace/public/hero.png")).toBe(
        Buffer.from(hero).toString("base64"),
      );
      expect(harness.written.has("/workspace/src/components/Hero.tsx")).toBe(true);
    });

    it("writes them as before where no transfer opens", async () => {
      const harness = createSession("ready");
      const { events, options } = withTransfers(harness, null);
      const loadBinary = vi.fn(async () => hero);
      const result = await startWith(harness, { files, loadBinary }, options);
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(loadBinary).toHaveBeenCalledTimes(1);
      expect(events.slice(-2)).toEqual(["seal", "serve"]);
      expect(harness.written.get("/workspace/public/hero.png")).toBe(
        Buffer.from(hero).toString("base64"),
      );
    });

    it("reuses matching /workspace binaries when no transfer opens and streams only missing ones", async () => {
      const other = new Uint8Array([1, 2, 3, 4, 5]);
      const otherDigest = createHash("sha256").update(other).digest("hex");
      const twoBinaries = [
        ...THEME,
        { path: "public/hero.png", binary: { digest, sizeBytes: hero.byteLength } },
        { path: "public/other.bin", binary: { digest: otherDigest, sizeBytes: other.byteLength } },
      ] as never;
      const harness = createSession("ready");
      const base = sandboxPackAware(harness.session, { text: true });
      const events: string[] = [];
      const session = {
        ...base,
        openFileTransfer: async () => null,
        sealFileTransfers: async () => void events.push("seal"),
        exec: async (command: string) => {
          const reuse = /^node \/tmp\/morph-reuse-\S+ (\S+)$/.exec(command);
          if (!reuse) return base.exec(command);
          const plan = JSON.parse(harness.written.get(reuse[1]!)!) as Array<{
            from: string;
            path: string;
          }>;
          const reused: string[] = [];
          for (const item of plan) {
            if (item.from === "/workspace/public/hero.png") {
              harness.written.set(item.path, Buffer.from(hero).toString("base64"));
              reused.push(item.path);
            }
          }
          events.push(`reuse:${reused.length}/${plan.length}`);
          return {
            success: true,
            exitCode: 0,
            stdout: JSON.stringify({ reused }),
            stderr: "",
          };
        },
        startProcess: async (...args: Parameters<PreviewServerSession["startProcess"]>) => {
          events.push("serve");
          return base.startProcess(...args);
        },
      } as PreviewServerSession;
      const loadBinary = vi.fn(async (ref: { digest: string }) => {
        if (ref.digest === otherDigest) return other;
        throw new Error(`unexpected loadBinary for ${ref.digest}`);
      });
      const result = await startWith(
        harness,
        { files: twoBinaries, loadBinary },
        {
          sandboxProvider: { getSandbox: async () => session },
          sourceBlobKey: (key: string) => `theme-source/${key}`,
        },
      );
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(events).toEqual(["reuse:1/2", "seal", "serve"]);
      expect(loadBinary).toHaveBeenCalledTimes(1);
      expect(harness.written.get("/workspace/public/hero.png")).toBe(
        Buffer.from(hero).toString("base64"),
      );
      expect(harness.written.get("/workspace/public/other.bin")).toBe(
        Buffer.from(other).toString("base64"),
      );
    });

    it("starts no dev server when the transfers could not be closed", async () => {
      const harness = createSession("ready");
      const { events, options } = withTransfers(harness, "a".repeat(64));
      const provider = options.sandboxProvider;
      const session = await provider.getSandbox();
      const failing = {
        ...session,
        sealFileTransfers: async () => {
          throw new Error("object unreachable");
        },
      } as PreviewServerSession;
      const result = await startWith(
        harness,
        { files, loadBinary: async () => hero },
        { ...options, sandboxProvider: { getSandbox: async () => failing } },
      ).catch(() => ({ ok: false as const }));
      expect(result.ok).toBe(false);
      expect(events).not.toContain("serve");
    });
  });

  it("lays out a Theme of 5000 binary files in a few hundred container calls, not a call a file", async () => {
    // A start is one invocation, with 10,000 requests to make in all; the
    // 5000 fetches of the files' bytes are already half of them.
    const harness = createSession("ready");
    const counted = countedSandbox(
      sandboxPackAware(harness.session, { text: true }),
    );
    const images = Array.from({ length: 5000 }, (_, index) => {
      const bytes = new Uint8Array(300).fill(index % 251);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0xff]);
      new DataView(bytes.buffer).setUint32(8, index);
      return {
        path: `public/images/d-${index % 400}/i-${index}.png`,
        bytes,
        digest: createHash("sha256").update(bytes).digest("hex"),
      };
    });
    const byDigest = new Map(images.map((image) => [image.digest, image.bytes]));
    let loads = 0;
    const result = await startWith(
      harness,
      {
        files: [
          ...THEME,
          ...images.map((image) => ({
            path: image.path,
            binary: { digest: image.digest, sizeBytes: image.bytes.byteLength },
          })),
        ] as never,
        loadBinary: async (ref) => {
          loads += 1;
          return byDigest.get(ref.digest)!;
        },
      },
      { sandboxProvider: { getSandbox: async () => counted.session } },
    );
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(loads).toBe(5000);
    expect(counted.total()).toBeLessThan(600);
    // Each file is in the workspace as its own bytes.
    for (const image of [images[0]!, images[2500]!, images[4999]!]) {
      expect(harness.written.get(`/workspace/${image.path}`)).toBe(
        Buffer.from(image.bytes).toString("base64"),
      );
    }
  });

  it("puts no Morph credential into the container, even if handed one", async () => {
    const harness = createSession("ready");
    const secrets = {
      BETTER_AUTH_SECRET: "better-auth-secret-value",
      THEME_PREVIEW_SECRET: "theme-preview-secret-value",
    };
    const result = await startWith(harness, {
      // A caller that hands over the whole env rather than the host vars.
      platformHostEnv: {
        PUBLIC_URL: "https://admin.example.net",
        ...secrets,
      } as never,
    });

    expect(result.ok).toBe(true);
    const crossed = JSON.stringify({
      written: [...harness.written.entries()],
      commands: harness.commands,
      envs: harness.envs,
    });
    for (const [key, value] of Object.entries(secrets)) {
      expect(crossed).not.toContain(key);
      expect(crossed).not.toContain(value);
    }
    // The processes it starts get only what they are given here.
    for (const env of harness.envs) {
      expect(Object.keys(env ?? {}).sort()).toEqual([
        "CLOUDFLARE_CF_FETCH_ENABLED",
        "NODE_ENV",
        "WRANGLER_HIDE_BANNER",
        "WRANGLER_SEND_METRICS",
      ]);
    }
  });

  it("does not start a preview in a container whose toolchain manifest is another one's", async () => {
    const harness = createSession("ready");
    const ownExec = harness.session.exec.bind(harness.session);
    (harness.session as { exec: typeof ownExec }).exec = async (command) =>
      answerToolchainCommand(command, "e".repeat(64)) ?? ownExec(command);

    const result = await startWith(harness);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("preview-toolchain");
      expect(result.errorMessage).toContain("THEME_TOOLCHAIN_MISMATCH");
    }
    // Nothing of the Theme reached the container, and no Vite was started.
    expect(workspaceWrites(harness)).toEqual([]);
    expect(
      harness.commands.some((command) => command.includes("/.bin/vite")),
    ).toBe(false);
  });

  it("starts an Astro site's own dev server, stamped, in its workspace (A6c)", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness, {
      framework: "astro",
      astroThemes: true,
      files: astroThemeFiles(),
      entry: "",
      previewContent: { templates: {}, pages: {}, contentTicket: 3 },
    });
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    const astro = themeToolchainForFramework("astro");
    expect(harness.commands).toContain(
      `${astro.root}/node_modules/.bin/astro dev --config .morph/astro.preview.config.mjs --host 0.0.0.0 --port ${THEME_PREVIEW_SERVER_PORT}`,
    );
    expect(harness.cwds.at(-1)).toBe("/workspace");
    expect(harness.envs.at(-1)).toMatchObject({
      NODE_ENV: "development",
      CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: ".morph/wrangler.preview.json",
      ASTRO_TELEMETRY_DISABLED: "1",
    });
    // Ready when the Worker answers its probe, not a page path.
    expect(harness.waitedPorts).toEqual([
      { port: THEME_PREVIEW_SERVER_PORT, path: "/_morph/preview-health" },
    ]);
    // Stamped before it started: the instance beside the lock, and on the
    // content file the Worker reads.
    const instance = harness.written.get("/tmp/morph-preview-instance");
    expect(instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      JSON.parse(harness.written.get("/workspace/.morph-preview-content.json")!),
    ).toMatchObject({ contentTicket: 3, previewInstance: instance });
  });

  // `astro dev` never runs an author's `prebuild`, so neither a form Morph does
  // not run nor a failing script may keep a preview from opening.
  it.each([
    ["an unsupported prebuild", "npm run generate", false],
    ["a prebuild script that fails", "node scripts/gen.mjs", true],
  ])("opens an Astro preview despite %s, and says so", async (_case, prebuild, runs) => {
    const harness = createSession("ready");
    const session = harness.session as { exec: PreviewServerSession["exec"] };
    const ownExec = session.exec;
    const attempted: string[] = [];
    session.exec = async (command, ...rest) => {
      if (command.includes("morph-prebuild-baseline.tar")) {
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }
      if (!command.includes("scripts/gen.mjs")) return ownExec(command, ...rest);
      attempted.push(command);
      return { success: false, exitCode: 1, stdout: "", stderr: "no network" };
    };
    const result = await startWith(harness, {
      framework: "astro",
      astroThemes: true,
      files: [
        ...astroThemeFiles().filter((file) => file.path !== "package.json"),
        {
          path: "package.json",
          content: JSON.stringify({ name: "site", type: "module", scripts: { prebuild } }),
        },
        { path: "scripts/gen.mjs", content: "process.exit(1);\n" },
      ],
      entry: "",
    });
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(attempted).toHaveLength(runs ? 1 : 0);
    expect(harness.commands.some((command) => command.includes("astro dev"))).toBe(true);
    expect(JSON.stringify(result.logs)).toContain("PREVIEW_PREBUILD_SKIPPED");
  });

  describe("a TanStack Start Theme that brings its own packages (theme-dependency-install.ts)", () => {
    const start = themeToolchainForFramework("tanstack-start");
    const files = startDependencyFixtureFiles();
    const planned = planThemeDependencyInstall(files, start);
    if (!planned.ok || !planned.install) throw new Error("fixture does not install");
    const install = planned.install;
    const input = {
      files,
      entry: "src/routes/index.tsx",
      nativeStartBuild: true,
      previewRuntime: "start" as const,
      previewContent: { templates: {}, pages: {}, contentTicket: 1 },
    };
    const holdingPackages = (harness: Harness) => {
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: typeof ownExec }).exec = async (command) =>
        command.includes(install.root)
          ? {
              success: true,
              exitCode: 0,
              stdout: command.includes(".morph-installed") ? install.installKey : "",
              stderr: "",
            }
          : ownExec(command);
    };
    const written = (harness: Harness, suffix: string) =>
      [...harness.written.entries()].find(([file]) => file.endsWith(suffix))?.[1] ?? "";
    const viteCommand = (root: string) =>
      `${root}/node_modules/.bin/vite --config .morph/vite.preview.config.ts --host 0.0.0.0 --port ${THEME_PREVIEW_SERVER_PORT} --strictPort`;

    it("runs its own Vite on the installed set, which its imports are admitted from", async () => {
      const harness = createSession("ready");
      holdingPackages(harness);
      const result = await startWith(harness, input, {
        dependencyArchiveStore: memoryDependencyArchiveStore(),
      });
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(harness.commands).toContain(viteCommand(install.root));
      expect(harness.links.get("/workspace/node_modules")).toBe(
        `${install.root}/node_modules`,
      );
      const config = written(harness, ".morph/vite.preview.config.ts");
      expect(config).toContain('"zustand"');
      expect(config).toContain('"nanoid"');
      // Vite may serve the packages it runs on, and no other set's.
      expect(config).toContain(`${install.root}/node_modules`);
      expect(config).not.toContain(start.root);
    });

    it("runs on the toolchain, as before, and says why, where the lockfile cannot be used", async () => {
      const harness = createSession("ready");
      const result = await startWith(harness, {
        ...input,
        files: startDependencyFixtureFiles({ lockfile: null }),
      });
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(harness.commands).toContain(viteCommand(start.root));
      expect(result.logs.join("\n")).toContain("THEME_DEPS_LOCKFILE_MISSING");
    });

    it("runs on the toolchain without its own Vite config: Morph's build installs nothing", async () => {
      const harness = createSession("ready");
      const result = await startWith(harness, {
        ...input,
        files: files.filter(
          (file) => file.path !== "vite.config.ts" && file.path !== "wrangler.jsonc",
        ),
      });
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(
        harness.commands.some((command) =>
          command.startsWith(`${start.root}/node_modules/.bin/vite `),
        ),
      ).toBe(true);
    });
  });

  describe("an Astro Theme that brings its own packages (theme-dependency-install.ts)", () => {
    const astro = themeToolchainForFramework("astro");
    const files = themeDependencyFixtureFiles();
    const planned = planThemeDependencyInstall(files, astro);
    if (!planned.ok || !planned.install) throw new Error("fixture does not install");
    const install = planned.install;
    const input = {
      framework: "astro" as const,
      astroThemes: true,
      files,
      entry: "",
      previewContent: { templates: {}, pages: {}, contentTicket: 1 },
    };
    /** The container's answers about the installed set, and what it was asked. */
    const withDependencies = (harness: Harness, present: boolean) => {
      const asked: Array<{ command: string; env?: Record<string, string> }> = [];
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as unknown as {
        exec: (
          command: string,
          options?: { env?: Record<string, string> },
        ) => ReturnType<typeof ownExec>;
      }).exec = async (command, options) => {
        if (
          command.includes(install.root) ||
          /^npm run [a-z]+ 2>&1$/.test(command)
        ) {
          asked.push({ command, env: options?.env });
          return {
            success: true,
            exitCode: 0,
            stdout:
              present && command.includes("cat ") && command.includes(".morph-installed")
                ? install.installKey
                : "",
            stderr: "",
          };
        }
        return ownExec(command);
      };
      return asked;
    };

    it("asks for a container that has the packages before anything else in the container", async () => {
      const harness = createSession("ready");
      withDependencies(harness, true);
      const base = sandboxPackAware(harness.session, { text: true });
      const events: string[] = [];
      const session = new Proxy(base, {
        get: (target, name) => {
          if (name === "startWithPackages") {
            return async (installKey: string) => {
              events.push(`packages ${installKey}`);
            };
          }
          const value = Reflect.get(target, name);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            events.push(String(name));
            return value.apply(target, args);
          };
        },
      });
      const result = await startWith(harness, input, {
        dependencyArchiveStore: memoryDependencyArchiveStore(),
        sandboxProvider: { getSandbox: async () => session },
      });
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      const starts = /^(exec|writeFile|mkdir|readFile|listFiles|listProcesses|startProcess)$/;
      const first = events.findIndex((event) => starts.test(event));
      expect(events.filter((event) => event.startsWith("packages "))).toEqual([
        `packages ${install.installKey}`,
      ]);
      expect(events.slice(0, first)).toContain(`packages ${install.installKey}`);
    });

    it("runs the dev server on the installed set already in the container, linked in place of the toolchain, and installs nothing", async () => {
      const harness = createSession("ready");
      const asked = withDependencies(harness, true);
      const result = await startWith(harness, input, {
        dependencyArchiveStore: memoryDependencyArchiveStore(),
      });
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(harness.commands).toContain(
        `${install.root}/node_modules/.bin/astro dev --config .morph/astro.preview.config.mjs --host 0.0.0.0 --port ${THEME_PREVIEW_SERVER_PORT}`,
      );
      expect(harness.links.get("/workspace/node_modules")).toBe(
        `${install.root}/node_modules`,
      );
      // No install, no fetch: a preview container has no network.
      expect(asked.map((call) => call.command).join("\n")).not.toMatch(
        /\bnpm (ci|install|i)\b|curl|wget|git clone/,
      );
      // The Theme's own postinstall, in its workspace, with the fixed
      // environment and nothing else.
      const scripts = asked.filter((call) => call.command.startsWith("npm run "));
      expect(scripts.map((call) => call.command)).toEqual(["npm run postinstall 2>&1"]);
      expect(Object.keys(scripts[0]!.env ?? {}).sort()).toEqual([
        "ASTRO_TELEMETRY_DISABLED",
        "CI",
        "CLOUDFLARE_CF_FETCH_ENABLED",
        "HOME",
        "NPM_CONFIG_AUDIT",
        "NPM_CONFIG_CACHE",
        "NPM_CONFIG_FUND",
        "NPM_CONFIG_GLOBALCONFIG",
        "NPM_CONFIG_UPDATE_NOTIFIER",
        "NPM_CONFIG_USERCONFIG",
        "WRANGLER_SEND_METRICS",
      ]);
      // The import guard admits what the lockfile installs, "ms" among it.
      const integration = [...harness.written.entries()].find(([file]) =>
        file.endsWith("astro-preview-integration.mjs"),
      );
      expect(integration?.[1]).toContain('"ms"');
    });

    it("is refused, with nothing of the Theme written and no server started, when no build has stored the set yet", async () => {
      const harness = createSession("ready");
      const asked = withDependencies(harness, false);
      const result = await startWith(harness, input, {
        dependencyArchiveStore: memoryDependencyArchiveStore(),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.stage).toBe("preview-dependencies");
        expect(result.errorMessage).toContain("THEME_DEPS_NOT_INSTALLED");
      }
      expect(asked.map((call) => call.command).join("\n")).not.toMatch(
        /\bnpm (ci|install|i)\b/,
      );
      expect(workspaceWrites(harness)).toEqual([]);
      expect(harness.commands.some((command) => command.includes("astro dev"))).toBe(false);
    });

    describe("Vite's bundled dependencies, kept for a cold start", () => {
      const part = { sha256: "d".repeat(64), sizeBytes: 5 };
      const start = async (given: {
        stored: boolean;
        pulls?: boolean;
        placed?: { success: boolean; stdout: string };
        leftover?: boolean;
      }) => {
        const harness = createSession("ready");
        withDependencies(harness, false);
        const dependencyArchiveStore = memoryDependencyArchiveStore();
        const attempt = "11111111-1111-4111-8111-111111111111";
        const bytes = new TextEncoder().encode("archive");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        dependencyArchiveStore.manifests.set(install.installKey, {
          format: 1, installKey: install.installKey, attempt, sha256,
          sizeBytes: bytes.byteLength, parts: [{ sha256, sizeBytes: bytes.byteLength }],
        });
        dependencyArchiveStore.parts.set(`${install.installKey}/${attempt}/0`, bytes);
        const events: string[] = [];
        const saves: PreviewViteCacheSavePlan[] = [];
        const sites: PreviewSitePlan[] = [];
        const base = sandboxPackAware(harness.session, { text: true });
        const session = {
          ...base,
          openFileTransfer: async (listed: readonly { key: string }[]) =>
            given.pulls !== false && listed[0]?.key.startsWith("cache/") ? "a".repeat(64) : null,
          sealFileTransfers: async () => void events.push("seal"),
          savePreviewViteCacheSoon: async (plan: PreviewViteCacheSavePlan) => void saves.push(plan),
          keepSiteSoon: async (plan: PreviewSitePlan) => void sites.push(plan),
          exec: async (command: string, ...rest: []) => {
            if (command.startsWith("node /tmp/morph-pull-")) {
              events.push("pull");
              return { success: true, exitCode: 0, stdout: "", stderr: "" };
            }
            if (command.includes("/workspace/.vite")) {
              const places = command.includes("; mv ");
              events.push(places ? "place" : "look");
              const answer = places
                ? (given.placed ?? { success: true, stdout: "state-1\n" })
                : { success: !given.leftover, stdout: "" };
              return { ...answer, exitCode: answer.success ? 0 : 1, stderr: "" };
            }
            if (command.startsWith("npm run ")) events.push("root-script");
            if (command.includes("MORPH_ARCHIVE_DIGEST_MISMATCH")) {
              return { success: true, exitCode: 0, stdout: "", stderr: "" };
            }
            return base.exec(command, ...rest);
          },
          startProcess: async (...args: Parameters<PreviewServerSession["startProcess"]>) => {
            events.push("serve");
            return base.startProcess(...args);
          },
        } as PreviewServerSession;
        const read = vi.fn(async () =>
          given.stored ? { format: 1 as const, attempt, sizeBytes: 5, parts: [part] } : null,
        );
        const result = await startWith(harness, input, {
          dependencyArchiveStore,
          sandboxProvider: { getSandbox: async () => session },
          sourceBlobKey: (digest) => `theme-source/${digest}`,
          viteCacheStore: {
            read,
            partKey: (scope, key, _manifest, index) => `cache/${scope}/${key}/${index}`,
          },
        });
        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        const plans = [...harness.written]
          .filter(([path]) => /^\/tmp\/morph-pull-.*\.json$/.test(path))
          .map(([, plan]) => JSON.parse(plan));
        return { events, saves, sites, plans, read };
      };

      it("are read and unpacked before transfers close, and put in place only after", async () => {
        const { events, saves, read } = await start({ stored: true });
        expect(events).toEqual(["pull", "seal", "place", "root-script", "serve"]);
        expect(read).toHaveBeenCalledWith("preview-1", expect.stringMatching(/^[0-9a-f]{64}$/));
        expect(saves).toEqual([
          {
            scope: "preview-1",
            key: expect.stringMatching(/^[0-9a-f]{64}$/),
            directory: "/workspace/.vite",
            fingerprintPath: expect.stringMatching(/^\/workspace\//),
            fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
            restored: "state-1",
          },
        ]);
      });

      it("are taken from what the container was started with, for the very save that is stored", async () => {
        const { plans, sites, saves } = await start({ stored: true });
        expect(plans).toMatchObject([
          { archive: { kept: "/opt/morph-site/vite/11111111-1111-4111-8111-111111111111" } },
        ]);
        // What this start read is told, for the next one to start with.
        expect(sites).toEqual([
          {
            format: 1,
            installKey: install.installKey,
            files: [],
            viteCache: { scope: "preview-1", key: saves[0]!.key },
          },
        ]);
      });

      it("are made and kept where none is stored", async () => {
        const { events, saves } = await start({ stored: false });
        expect(events).toEqual(["seal", "look", "root-script", "serve"]);
        expect(saves).toMatchObject([{ restored: null }]);
      });

      it("are made again where the stored ones cannot be read or unpacked", async () => {
        expect((await start({ stored: true, pulls: false })).events).toEqual([
          "seal", "look", "root-script", "serve",
        ]);
        const broken = await start({ stored: true, placed: { success: false, stdout: "" } });
        expect(broken.events).toEqual(["pull", "seal", "place", "look", "root-script", "serve"]);
        expect(broken.saves).toMatchObject([{ restored: null }]);
      });

      it("are never kept from a directory an earlier start left", async () => {
        expect((await start({ stored: false, leftover: true })).saves).toEqual([]);
      });
    });

    it("overlaps dependency restore with cold workspace staging and cleans up staging if restore fails", async () => {
      const harness = createSession("ready");
      let restoreStarted = false;
      let stageStarted = false;
      let markStageStarted!: () => void;
      const stageSeen = new Promise<void>((resolve) => {
        markStageStarted = resolve;
      });
      const ownWriteFile = harness.session.writeFile.bind(harness.session);
      (
        harness.session as { writeFile: PreviewServerSession["writeFile"] }
      ).writeFile = async (file, content, options) => {
        if (file.startsWith(PREVIEW_START_STAGING_PREFIX) && !stageStarted) {
          stageStarted = true;
          markStageStarted();
        }
        return ownWriteFile(file, content, options);
      };
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: PreviewServerSession["exec"] }).exec = async (
        command,
      ) => {
        if (command.includes(install.root)) {
          restoreStarted = true;
          await Promise.race([
            stageSeen,
            new Promise<void>((_, reject) =>
              setTimeout(
                () => reject(new Error("stageStart did not overlap restore")),
                2_000,
              ),
            ),
          ]);
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        }
        return ownExec(command);
      };

      const result = await startWith(harness, input, {
        dependencyArchiveStore: memoryDependencyArchiveStore(),
      });
      expect(restoreStarted).toBe(true);
      expect(stageStarted).toBe(true);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.stage).toBe("preview-dependencies");
        expect(result.errorMessage).toContain("THEME_DEPS_NOT_INSTALLED");
      }
      expect(
        [...harness.written.keys()].filter((file) =>
          file.startsWith(PREVIEW_START_STAGING_PREFIX),
        ),
      ).toEqual([]);
      expect(workspaceWrites(harness)).toEqual([]);
    });

    // A saved lockfile is another installed set. The start after the build
    // that installed it must not keep the dev server of the old set: the
    // server is replaced, on the new set, linked in the old one's place
    // (2026-12-17 hardening, item 4).
    // The second case changes the set without changing any file a workspace
    // holds: `.npmrc` is source only, and its flag is part of the key.
    it.each([
      {
        change: "the lockfile",
        changedFiles: themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages["node_modules/ms/node_modules/vite"] = {
              version: "7.3.5",
              resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
              integrity: "sha512-AAAA",
            };
          }),
        }),
      },
      {
        change: "an install flag in .npmrc",
        changedFiles: [
          ...files,
          { path: ".npmrc", content: "legacy-peer-deps=true\n" },
        ],
      },
    ])("replaces a dev server already running when $change, and so the installed set, has changed", async ({ changedFiles }) => {
      const replanned = planThemeDependencyInstall(changedFiles, astro);
      if (!replanned.ok || !replanned.install) throw new Error("changed fixture does not install");
      const changed = replanned.install;
      expect(changed.installKey).not.toBe(install.installKey);

      const harness = createSession("ready");
      // The container holds both sets, each recorded under its own key.
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as unknown as {
        exec: (command: string) => ReturnType<typeof ownExec>;
      }).exec = async (command) => {
        const held = [install, changed].find((set) => command.includes(set.root));
        if (held || /^npm run [a-z]+ 2>&1$/.test(command)) {
          return {
            success: true,
            exitCode: 0,
            stdout:
              held && command.includes("cat ") && command.includes(".morph-installed")
                ? held.installKey
                : "",
            stderr: "",
          };
        }
        return ownExec(command);
      };
      const options = { dependencyArchiveStore: memoryDependencyArchiveStore() };

      const first = await startWith(harness, input, options);
      expect(first.ok, !first.ok ? first.errorMessage : "").toBe(true);
      expect(harness.commands).toHaveLength(1);
      expect(harness.commands[0]).toContain(`${install.root}/node_modules/.bin/astro dev`);

      // That server is still running when the next start arrives.
      (harness.session as { listProcesses?: unknown }).listProcesses = async () =>
        harness.killed.includes("proc-1")
          ? []
          : [{ id: "proc-1", command: harness.commands[0], status: "running" }];

      const second = await startWith(harness, { ...input, files: changedFiles }, options);
      expect(second.ok, !second.ok ? second.errorMessage : "").toBe(true);
      expect(harness.killed).toEqual(["proc-1"]);
      expect(harness.commands).toHaveLength(2);
      expect(harness.commands[1]).toContain(`${changed.root}/node_modules/.bin/astro dev`);
      expect(harness.links.get("/workspace/node_modules")).toBe(
        `${changed.root}/node_modules`,
      );
      if (second.ok) expect(second.timings.reusedProcess).toBe(false);
    });

    // The control: the same source again keeps the server it has.
    it("keeps the running dev server when the installed set is the same", async () => {
      const harness = createSession("ready");
      withDependencies(harness, true);
      const options = { dependencyArchiveStore: memoryDependencyArchiveStore() };
      expect((await startWith(harness, input, options)).ok).toBe(true);
      (harness.session as { listProcesses?: unknown }).listProcesses = async () => [
        { id: "proc-1", command: harness.commands[0], status: "running" },
      ];
      (harness.session as { getProcess?: unknown }).getProcess = async (id: string) => ({
        id,
        waitForPort: async () => {},
      });
      const second = await startWith(harness, input, options);
      expect(second.ok, !second.ok ? second.errorMessage : "").toBe(true);
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toHaveLength(1);
    });

    it("is refused before any container when the lockfile does not agree with package.json", async () => {
      const harness = createSession("ready");
      const result = await startWith(harness, {
        ...input,
        files: files.filter((file) => file.path !== "package-lock.json"),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.stage).toBe("preview-dependencies");
        expect(result.errorMessage).toContain("THEME_DEPS_LOCKFILE_MISSING");
      }
      expect(harness.writePaths).toEqual([]);
    });
  });

  it("stamps a full Start preview's server too, so a content sync can be written and confirmed", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness, {
      previewRuntime: "start",
      previewContent: { templates: {}, pages: {}, contentTicket: 3 },
    });
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    const instance = harness.written.get("/tmp/morph-preview-instance");
    expect(instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      JSON.parse(harness.written.get("/workspace/.morph-preview-content.json")!),
    ).toMatchObject({ contentTicket: 3, previewInstance: instance });
  });

  it("stamps nothing for the client-only preview, which reads no snapshot on a server", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness, {
      previewContent: { templates: {}, pages: {}, contentTicket: 3 },
    });
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(harness.written.has("/tmp/morph-preview-instance")).toBe(false);
    expect(
      JSON.parse(harness.written.get("/workspace/.morph-preview-content.json")!),
    ).not.toHaveProperty("previewInstance");
  });

  it("starts the preview with its framework's toolchain from the registry", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness)).ok).toBe(true);
    expect(
      harness.commands.some((command) =>
        command.startsWith(
          `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/`,
        ),
      ),
    ).toBe(true);
  });

  it("checks the platform health endpoint for Start readiness", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness, { previewRuntime: "start" })).ok).toBe(
      true,
    );
    expect(harness.waitedPorts).toEqual([
      { port: THEME_PREVIEW_SERVER_PORT, path: "/_morph/preview-health" },
    ]);
  });
  it("serves the Theme from its own origin once Vite reports itself ready", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.url).toBe(
      `https://${THEME_PREVIEW_SERVER_PORT}-sbx-tok.preview.example.com/__morph-theme-preview__/`,
    );
    expect(harness.exposed).toEqual([
      { port: THEME_PREVIEW_SERVER_PORT, hostname: "preview.example.com" },
    ]);
    expect(harness.destroyed).toBe(0);
    expect(harness.waitedPorts).toEqual([
      {
        port: THEME_PREVIEW_SERVER_PORT,
        path: "/__morph-theme-preview__/",
      },
    ]);
    expect(result.timings).toMatchObject({
      reusedProcess: false,
      mkdirCalls: expect.any(Number),
      writeCalls: expect.any(Number),
      viteReadyMs: expect.any(Number),
    });
  });

  it("fails cleanly without hanging when a provider lacks waitForPort", async () => {
    const harness = createSession("log-ready");
    const result = await startWith(harness);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_EXITED");
    expect(result.logs.join("\n")).toContain("waitForPort");
    expect(harness.waitedPorts).toEqual([]);
    expect(harness.killed).toEqual(["proc-1"]);
  });

  it("pins the port so the exposed URL cannot point at nothing", async () => {
    const harness = createSession("ready");
    await startWith(harness);

    expect(harness.commands[0]).toContain(
      `--port ${THEME_PREVIEW_SERVER_PORT} --strictPort`,
    );
    expect(harness.commands[0]).toContain(
      "/vite --config /workspace/vite.config.ts",
    );
  });

  it("hands the Theme's own process no Morph credential", async () => {
    const harness = createSession("ready");
    await startWith(harness);

    expect(harness.envs[0]).toEqual({
      NODE_ENV: "development",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
    });
  });

  it("turns the container-side request record on only when asked to", async () => {
    const harness = createSession("ready");
    await startWith(harness, {}, { requestTrace: true });

    // A switch, never a credential: the record writes no header or body.
    expect(harness.envs[0]).toEqual({
      NODE_ENV: "development",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
      MORPH_PREVIEW_REQUEST_TRACE: "1",
    });
  });

  it("says in its start record whether the request record was handed to Vite", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logged.push(String(line));
    });
    try {
      await startWith(createSession("ready"), {}, { requestTrace: true });
      await startWith(createSession("ready"));
    } finally {
      spy.mockRestore();
    }
    const starts = logged
      .filter((line) => line.startsWith("[preview-observe] start "))
      .map((line) => JSON.parse(line.slice("[preview-observe] start ".length)));
    expect(starts).toHaveLength(2);
    expect(starts[0].vite.requestTrace).toBe(true);
    // Off: the field is absent, so a deployment's log reads as before.
    expect("requestTrace" in starts[1].vite).toBe(false);
    // The harness's Vite writes no state file: read back as missing, and
    // only when the record was turned on.
    expect(starts[0].requestTraceStatus).toBe("missing");
    expect(starts[0].requestTraceRecord).toBe("missing");
    expect("requestTraceStatus" in starts[1]).toBe(false);
    expect("requestTraceRecord" in starts[1]).toBe(false);
  });

  it("reads back only the record's own state fields", async () => {
    const harness = createSession("ready");
    await harness.session.writeFile(
      "/tmp/morph-preview-request-trace.json",
      JSON.stringify({ pid: 7, httpServer: true, writeError: "EACCES", extra: "x" }),
    );
    const logged: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logged.push(String(line));
    });
    try {
      await startWith(harness, {}, { requestTrace: true });
    } finally {
      spy.mockRestore();
    }
    const start = logged
      .filter((line) => line.startsWith("[preview-observe] start "))
      .map((line) => JSON.parse(line.slice("[preview-observe] start ".length)))[0];
    expect(start.requestTraceStatus).toEqual({
      pid: 7,
      httpServer: true,
      writeError: "EACCES",
      capped: null,
    });
  });

  it("writes the container's request record to its log once per line, keeping only the record's fields", async () => {
    const harness = createSession("ready");
    const recordPath = "/tmp/morph-preview-request-trace.txt";
    const line = (fields: Record<string, unknown>) =>
      `MORPH_PREVIEW_REQUEST_TRACE ${JSON.stringify(fields)}\n`;
    const first =
      line({ t: "a", pid: 9, n: 1, ev: "trace-start" }) +
      line({
        t: "b",
        pid: 9,
        n: 2,
        ev: "req",
        seq: 1,
        path: "/src/a.ts?previewSession=secret",
        cookie: "session=hunter2",
      });
    await harness.session.writeFile(recordPath, first);
    // What the commands that read the record answer in a shell.
    const answers: number[] = [];
    const exec = harness.session.exec;
    (harness.session as { exec: PreviewServerSession["exec"] }).exec = async (
      command,
    ) => {
      if (!command.includes(recordPath)) return exec(command);
      const { stdout, stderr, status } = spawnSync(
        "bash",
        ["-c", command.replaceAll(recordPath, onDisk)],
        { encoding: "utf8" },
      );
      answers.push(stdout.length);
      return { success: status === 0, exitCode: status ?? -1, stdout, stderr };
    };
    const directory = mkdtempSync(join(tmpdir(), "morph-trace-record-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const onDisk = join(directory, "record.txt");
    // Text that hardly compresses: more than one answer may hold.
    const padding = Array.from({ length: 4_000 }, (_, index) =>
      line({ t: createHash("sha512").update(String(index)).digest("hex"), pid: 8, n: index + 1 }),
    ).join("");
    writeFileSync(onDisk, first);
    const logged: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((value) => {
      logged.push(String(value));
    });
    try {
      // A previewId of its own: what this isolate already logged is kept
      // per preview and process.
      await startWith(
        harness,
        { previewId: "trace-record" },
        { requestTrace: true },
      );
      writeFileSync(
        onDisk,
        first +
          line({
            t: "c",
            pid: 9,
            n: 3,
            ev: "res",
            seq: 1,
            deliveredBytes: "5",
          }),
      );
      await startWith(
        harness,
        { previewId: "trace-record" },
        { requestTrace: true },
      );
      writeFileSync(onDisk, padding);
      await startWith(
        harness,
        { previewId: "trace-record-long" },
        { requestTrace: true },
      );
    } finally {
      spy.mockRestore();
    }
    const parse = (prefix: string) =>
      logged
        .filter((value) => value.startsWith(prefix))
        .map((value) => JSON.parse(value.slice(prefix.length)));
    const traces = parse("[preview-observe] request-trace ").filter(
      (trace) => trace.previewId === "trace-record",
    );
    expect(traces.map((trace) => trace.records)).toEqual([
      [
        { t: "a", pid: 9, n: 1, ev: "trace-start" },
        { t: "b", pid: 9, n: 2, ev: "req", seq: 1, path: "/src/a.ts" },
      ],
      [{ t: "c", pid: 9, n: 3, ev: "res", seq: 1 }],
    ]);
    expect(traces[0]).toMatchObject({
      previewId: "trace-record",
      part: 1,
      parts: 1,
    });
    const starts = parse("[preview-observe] start ");
    expect(traces[0].attemptId).toBe(starts[0].attemptId);
    expect(starts.map((start) => start.requestTraceRecord)).toEqual([
      expect.objectContaining({ records: 2, logged: 2, invalid: 0 }),
      expect.objectContaining({ records: 3, logged: 1, invalid: 0 }),
      expect.objectContaining({ records: 4_000, logged: 4_000, invalid: 0 }),
    ]);
    // No command answers with much at once, however long the record is.
    expect(answers.length).toBeGreaterThan(3);
    expect(Math.max(...answers)).toBeLessThan(100_000);
    const all = logged.join("\n");
    for (const secret of ["previewSession", "hunter2", "cookie"]) {
      expect(all).not.toContain(secret);
    }
  });

  it("refuses to serve user code from any Morph host, however it is written", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness, {
      previewHostname: "Admin.Example.net.",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PLATFORM_PREVIEW_HOST");
    expect(harness.commands).toEqual([]);
  });

  it("runs on a host that shares a site with a Morph host (one domain)", async () => {
    // Was refused as SAME_SITE_PREVIEW_HOST. `admin.example.net` and a
    // preview under `preview.example.net` are different origins of one site,
    // which is allowed; only a Morph hostname itself is refused (above).
    const harness = createSession("ready");
    const result = await startWith(harness, {
      previewHostname: "preview.example.net",
    });

    expect(result.ok).toBe(true);
    expect(harness.commands.length).toBeGreaterThan(0);
  });

  it("fails closed when no preview host is configured", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness, { previewHostname: "  " });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("MISSING_PREVIEW_HOST");
    expect(harness.commands).toEqual([]);
  });

  it("lifts contentFields out of the served copy so edits keep component state", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hoistedContentFields).toContain("src/components/Hero.tsx");
    const served = harness.written.get("/workspace/src/components/Hero.tsx");
    expect(served).not.toContain("export const contentFields");
    expect(served).toContain("const contentFields");
  });

  it("removes a source file left by an older preview plan", async () => {
    const harness = createSession("ready");
    harness.written.set(
      "/workspace/src/routes/deleted.tsx",
      "export default function Deleted() {}",
    );

    expect((await startWith(harness)).ok).toBe(true);
    expect(harness.deletedPaths).toContain("/workspace/src/routes/deleted.tsx");
    expect(harness.written.has("/workspace/src/routes/deleted.tsx")).toBe(
      false,
    );
  });

  it("stops only its own Vite when it never becomes ready, and leaves the shared sandbox", async () => {
    const harness = createSession("silent");
    const result = await startWith(harness, {}, { readyTimeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
    // The process this start launched, by its id — nothing else.
    expect(harness.killed).toEqual(["proc-1"]);
    // Other tabs share this sandbox; it is not this start's to destroy.
    expect(harness.destroyed).toBe(0);
    // The next start must not trust what this one left.
    expect(
      isDirtyWorkspaceMarker(
        harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
      ),
    ).toBe(true);
  });

  it("reports an exit before readiness rather than waiting out the timeout", async () => {
    const harness = createSession("exit");
    const result = await startWith(harness, {}, { readyTimeoutMs: 10_000 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_EXITED");
    expect(harness.destroyed).toBe(0);
    expect(
      isDirtyWorkspaceMarker(
        harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
      ),
    ).toBe(true);
  });

  it("lets an idle container be reclaimed", async () => {
    const harness = createSession("ready");
    await startWith(harness, {}, { sleepAfter: "5m" });

    expect(harness.sleepAfter).toEqual(["5m"]);
  });

  it("outlasts the time an editor in the background still counts on it", async () => {
    const harness = createSession("ready");
    await startWith(harness);

    // Its last renewal can be a whole minute older than its going there.
    expect(harness.sleepAfter).toEqual(["7m"]);
    expect(parseSleepAfterMs(harness.sleepAfter[0])).toBeGreaterThan(
      PREVIEW_IDLE_BACKGROUND_MS + 60_000,
    );
  });

  it("does not attach streaming callbacks to startProcess so sleepAfter can expire", async () => {
    const harness = createSession("ready");
    const spy = vi.spyOn(harness.session, "startProcess");
    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const options = spy.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
    expect(options?.onOutput).toBeUndefined();
    expect(options?.onExit).toBeUndefined();
  });

  it("revokes the URL before it stops supervising the process", async () => {
    const harness = createSession("ready");
    const server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
      sandboxBinding: {},
    });

    const order: string[] = [];
    vi.spyOn(harness.session, "unexposePort" as never).mockImplementation(
      (async () => {
        order.push("unexpose");
      }) as never,
    );
    vi.spyOn(harness.session, "killProcess" as never).mockImplementation(
      (async () => {
        order.push("kill");
      }) as never,
    );

    await server.stop("preview-1", "proc-1");

    expect(order).toEqual(["unexpose", "kill"]);
    expect(harness.destroyed).toBe(1);
  });
});

describe("checking on a preview someone is watching", () => {
  const viteProcess = (status: string) => ({
    id: "vite",
    command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
    status,
  });

  it("reports a preview whose dev server is still up", async () => {
    const harness = createSession("silent");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => [viteProcess("running")];
    (harness.session as { getExposedPorts?: unknown }).getExposedPorts =
      async () => [
        {
          url: `https://${THEME_PREVIEW_SERVER_PORT}-sbx-tok.preview.example.com`,
          port: THEME_PREVIEW_SERVER_PORT,
          status: "active",
        },
      ];
    const server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
    });

    await expect(
      server.isServing({
        previewId: "preview-1",
        previewHostname: "preview.example.com",
      }),
    ).resolves.toBe(true);
  });

  it.each(["vite", "astro dev"])(
    "knows the Theme's own %s as the server that is running",
    async (bin) => {
      const harness = createSession("silent");
      (harness.session as { listProcesses?: unknown }).listProcesses =
        async () => [
          {
            id: "own",
            command: `/opt/morph-deps/${"a".repeat(64)}/node_modules/.bin/${bin} --config vite.preview.config.ts`,
            status: "running",
          },
        ];
      const server = new CloudflareSandboxVitePreviewServer({
        sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
      });

      await expect(
        server.isServing({
          previewId: "preview-1",
          previewHostname: "preview.example.com",
        }),
      ).resolves.toBe(true);
    },
  );

  it("does not call a preview gone just because no address is listed", async () => {
    // Measured against a local sandbox whose preview URL answered 200
    // throughout: the runtime lists no forwardable ports at all. Reading that
    // as unreachable reconnected a working preview once per renewal — worse
    // than the stale frame the check exists for.
    const harness = createSession("silent");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => [viteProcess("running")];
    (harness.session as { getExposedPorts?: unknown }).getExposedPorts =
      async () => [];
    const server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
    });

    await expect(
      server.isServing({
        previewId: "preview-1",
        previewHostname: "preview.localhost",
        expectedOrigin: `http://${THEME_PREVIEW_SERVER_PORT}-sbx-tok.preview.localhost:3000`,
      }),
    ).resolves.toBe(true);
  });

  it("reports a preview reachable at an address the editor is not framing", async () => {
    // Re-exposing mints a new address. A port is active again, but the URL the
    // author's iframe holds is dead, and only the editor knows which it has.
    const harness = createSession("silent");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => [viteProcess("running")];
    (harness.session as { getExposedPorts?: unknown }).getExposedPorts =
      async () => [
        {
          url: `https://${THEME_PREVIEW_SERVER_PORT}-fresh-token.preview.example.com`,
          port: THEME_PREVIEW_SERVER_PORT,
          status: "active",
        },
      ];
    const server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
    });

    await expect(
      server.isServing({
        previewId: "preview-1",
        previewHostname: "preview.example.com",
        expectedOrigin: `https://${THEME_PREVIEW_SERVER_PORT}-stale-token.preview.example.com`,
      }),
    ).resolves.toBe(false);

    await expect(
      server.isServing({
        previewId: "preview-1",
        previewHostname: "preview.example.com",
        expectedOrigin: `https://${THEME_PREVIEW_SERVER_PORT}-fresh-token.preview.example.com`,
      }),
    ).resolves.toBe(true);
  });

  it("reports a container that answers but no longer serves the Theme", async () => {
    // The sandbox can outlive the dev server inside it, and a preview with no
    // Vite is as gone as one with no container.
    const harness = createSession("silent");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => [viteProcess("exited")];
    const server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
    });

    await expect(
      server.isServing({
        previewId: "preview-1",
        previewHostname: "preview.example.com",
      }),
    ).resolves.toBe(false);
  });

  it("reports a sandbox that cannot be reached at all", async () => {
    // This is the case the editor cannot see for itself: the preview page is
    // still loaded in the browser and still answering its heartbeat.
    const harness = createSession("silent");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => {
        throw new Error("container is gone");
      };
    const server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
    });

    await expect(
      server.isServing({
        previewId: "preview-1",
        previewHostname: "preview.example.com",
      }),
    ).resolves.toBe(false);
  });
});

describe("asking twice for the same preview", () => {
  const withRunningVite = (harness: Harness) => {
    let running = true;
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () =>
        running
          ? [
              {
                id: "already-running",
                command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
                status: "running",
              },
            ]
          : [];
    const kill = harness.session.killProcess!.bind(harness.session);
    (
      harness.session as { killProcess: PreviewServerSession["killProcess"] }
    ).killProcess = async (id) => {
      await kill(id);
      if (id === "already-running") running = false;
    };
    return harness;
  };

  it("reuses the server already running rather than starting a second", async () => {
    // The port is pinned, so a second one cannot bind it: it would sit there
    // until the timeout, and tearing down on that timeout would take the
    // working one with it.
    const harness = createSession("ready");
    expect((await startWith(harness)).ok).toBe(true);
    withRunningVite(harness);
    const result = await startWith(harness, {}, { readyTimeoutMs: 50 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.processId).toBe("already-running");
    expect(result.timings.reusedProcess).toBe(true);
    expect(result.timings.viteReadyMs).toBe(0);
    expect(harness.commands).toHaveLength(1);
    expect(harness.destroyed).toBe(0);
  });

  it("reuses an active exposed port rather than calling exposePort again", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness)).ok).toBe(true);
    withRunningVite(harness);
    harness.exposed.length = 0;
    (harness.session as any).getExposedPorts = async () => [
      {
        port: 5173,
        url: "https://5173-existing.preview.localhost",
        status: "active",
      },
    ];
    const result = await startWith(harness, {}, { readyTimeoutMs: 50 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.url).toContain("5173-existing.preview.localhost");
    expect(harness.exposed).toEqual([]);
  });

  it("skips every workspace write when the successful plan fingerprint still matches", async () => {
    const harness = createSession("ready");
    const first = await startWith(harness);
    expect(first.ok).toBe(true);
    expect(harness.writePaths.at(-1)).toBe(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    );

    withRunningVite(harness);
    harness.writePaths.length = 0;
    const second = await startWith(harness);

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.timings.workspaceReused).toBe(true);
    expect(second.timings.workspaceMaterializeMs).toBe(0);
    expect(second.timings.writeCalls).toBe(0);
    // The marker, and the fence ledger that vouches for it (user, 11-24).
    expect(second.timings.readCalls).toBe(2);
    expect(workspaceWrites(harness)).toEqual([]);
    expect(harness.commands).toHaveLength(1);
  });

  it("materializes all files and commits a new marker when any planned byte changes", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    const oldFingerprint = harness.written.get(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    );
    harness.writePaths.length = 0;

    const result = await startWith(harness, {
      files: THEME.map((file) =>
        file.path === "src/components/Hero.tsx"
          ? { ...file, content: `${file.content}\n// changed` }
          : file,
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timings.workspaceReused).toBe(false);
    expect(result.timings.reusedProcess).toBe(false);
    expect(harness.killed).toEqual(["already-running"]);
    expect(harness.commands).toHaveLength(2);
    expect(harness.writePaths).toContain("/workspace/src/components/Hero.tsx");
    expect(harness.writePaths.at(-1)).toBe(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    );
    expect(
      harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH),
    ).not.toBe(oldFingerprint);
  });

  it("starts Vite without rewriting a matching workspace when its process stopped", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    harness.writePaths.length = 0;

    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timings.workspaceReused).toBe(true);
    expect(workspaceWrites(harness)).toEqual([]);
    expect(harness.commands).toHaveLength(2);
  });

  it("treats an unreadable fingerprint as a cache miss", async () => {
    const harness = withRunningVite(createSession("ready"));
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "not-a-valid-workspace-fingerprint",
    );

    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timings.workspaceReused).toBe(false);
    expect(harness.killed).toEqual(["already-running"]);
    expect(harness.commands).toHaveLength(1);
    expect(harness.writePaths).toContain("/workspace/src/pages/index.tsx");
    expect(harness.writePaths.at(-1)).toBe(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    );
  });

  it("does not trust a generic ready marker from an older platform bridge", async () => {
    const harness = withRunningVite(createSession("ready"));
    harness.written.set(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH, "ready");

    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timings.workspaceReused).toBe(false);
    expect(harness.killed).toEqual(["already-running"]);
    expect(harness.commands).toHaveLength(1);
    expect(harness.writePaths).toContain(
      "/workspace/src/morph/preview-bridge.ts",
    );
    expect(harness.writePaths.at(-1)).toBe(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    );
  });

  it("fails closed when the replaced Vite process does not release its port", async () => {
    const harness = withRunningVite(createSession("ready"));
    harness.written.set(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH, "dirty");
    // Model a termination request that returned while the old process was
    // still reported as running. Starting another strict-port Vite here would
    // intermittently exit with the port still occupied.
    (
      harness.session as { killProcess: PreviewServerSession["killProcess"] }
    ).killProcess = async (id) => {
      harness.killed.push(id);
    };

    const result = await startWith(
      harness,
      {},
      { readyTimeoutMs: 50, stopTimeoutMs: 20 },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("preview-server-restart");
    expect(result.errorMessage).toContain("PREVIEW_SERVER_STOP_TIMEOUT");
    expect(harness.commands).toEqual([]);
    // Fails closed without taking the shared sandbox down with it.
    expect(harness.destroyed).toBe(0);
    expect(
      isDirtyWorkspaceMarker(
        harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
      ),
    ).toBe(true);
  });

  it("leaves a Vite another request just started alone", async () => {
    const harness = withRunningVite(createSession("ready"));
    harness.written.set(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH, "dirty");
    // The first look finds the old server; by the time this start is ready to
    // replace it, another request already has.
    let looks = 0;
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => {
        looks += 1;
        return [
          {
            id: looks === 1 ? "already-running" : "someone-elses",
            command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
            status: "running",
          },
        ];
      };

    const result = await startWith(harness, {}, { readyTimeoutMs: 50 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_BUSY");
    expect(harness.killed).toEqual([]);
    expect(harness.commands).toEqual([]);
    expect(harness.destroyed).toBe(0);
    // The other request is finishing the same start; it is not undone.
    expect(
      isDirtyWorkspaceMarker(
        harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
      ),
    ).toBe(false);
  });

  it("does not stop a Vite that already stopped on its own", async () => {
    const harness = withRunningVite(createSession("ready"));
    harness.written.set(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH, "dirty");
    let looks = 0;
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => {
        looks += 1;
        return looks === 1
          ? [
              {
                id: "already-running",
                command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
                status: "running",
              },
            ]
          : [];
      };

    const result = await startWith(harness);

    expect(result.ok).toBe(true);
    expect(harness.killed).toEqual([]);
    expect(harness.commands).toHaveLength(1);
  });

  it("still starts one when the container has none", async () => {
    const harness = createSession("ready");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => [{ id: "other", command: "sleep 1", status: "running" }];

    const result = await startWith(harness);
    expect(result.ok).toBe(true);
    expect(harness.commands).toHaveLength(1);
  });

  it("starts one when the container cannot say what it is running", async () => {
    // An older container that does not answer must not leave the editor
    // without a preview.
    const harness = createSession("ready");
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => {
        throw new Error("unsupported");
      };

    expect((await startWith(harness)).ok).toBe(true);
    expect(harness.commands).toHaveLength(1);
  });
});

describe("recording what a start decided", () => {
  type Observed = { event: string; fields: Record<string, any> };
  const observe = () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    return {
      events: (): Observed[] =>
        spy.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.startsWith("[preview-observe] "))
          .map((line) => {
            const rest = line.slice("[preview-observe] ".length);
            const space = rest.indexOf(" ");
            return {
              event: rest.slice(0, space),
              fields: JSON.parse(rest.slice(space + 1)),
            };
          }),
      restore: () => spy.mockRestore(),
    };
  };
  const lastStart = (events: Observed[]) =>
    events.filter((entry) => entry.event === "start").at(-1)!.fields;

  const withRunningVite = (harness: Harness) => {
    let running = true;
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () =>
        running
          ? [
              {
                id: "already-running",
                command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
                status: "running",
              },
            ]
          : [];
    const kill = harness.session.killProcess!.bind(harness.session);
    (
      harness.session as { killProcess: PreviewServerSession["killProcess"] }
    ).killProcess = async (id) => {
      await kill(id);
      if (id === "already-running") running = false;
    };
  };

  const contentFor = (heading: string) => ({
    templates: {},
    pages: { about: { heading } as never },
  });

  it("names the files a changed start rewrote, and returns its attempt id", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);

    const log = observe();
    const result = await startWith(harness, {
      previewContent: contentFor("two"),
    });
    const start = lastStart(log.events());
    log.restore();

    expect(result.attemptId).toBe(start.attemptId);
    expect(start).toMatchObject({
      previewId: "preview-1",
      outcome: "ready",
      concurrentAtEntry: 0,
      workspace: {
        reused: false,
        // Draft content lives in its snapshot module and the data file the
        // dev server reads; the code and the Vite config do not carry it.
        change: {
          comparable: true,
          byKind: { "preview-content": 2, "theme-source": 0, platform: 0 },
          samplePaths: [
            "/workspace/.morph-preview-content.json",
            "/workspace/src/morph/preview-content-snapshot.ts",
          ],
        },
        update: "content-only",
      },
      // So the running server and every page it serves are left alone.
      vite: { action: "reused", runningProcessId: "already-running" },
      failedClosed: null,
    });
  });

  it("reads back a workspace a sync left dirty, and keeps Vite when the disk matches", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    // What an incremental sync leaves behind after writing a file the plan
    // would write the same way.
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0001",
    );
    harness.writePaths.length = 0;

    const log = observe();
    const result = await startWith(harness);
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace).toMatchObject({
      reused: false,
      previous: "dirty",
      change: { comparable: true, added: 0, removed: 0, changed: 0 },
      update: "none",
      committed: true,
    });
    expect(start.workspace.verification.read).toBeGreaterThan(0);
    expect(start.vite.action).toBe("reused");
    expect(result.ok && result.timings.reusedProcess).toBe(true);
    // Nothing rewritten: only the manifest, then the marker, committed clean.
    expect(workspaceWrites(harness)).toEqual([
      THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    ]);
    expect(
      isDirtyWorkspaceMarker(
        harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
      ),
    ).toBe(false);
  });

  it("rewrites and restarts when a sync left source the plan does not have", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    // An unsaved edit synced from a tab: on disk, but not in the saved source.
    harness.written.set(
      "/workspace/src/components/Hero.tsx",
      `${harness.written.get("/workspace/src/components/Hero.tsx")}\n// unsaved`,
    );
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0002",
    );

    const log = observe();
    await startWith(harness);
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.update).toBe("full");
    expect(start.workspace.change.byKind["theme-source"]).toBe(1);
    expect(start.vite.action).toBe("restarted");
  });

  it("treats a sync that stopped halfway as a difference, not a match", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    // The sync marked the workspace, then failed before a file was complete.
    harness.written.set("/workspace/src/components/Hero.tsx", "export default");
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0003",
    );

    const log = observe();
    await startWith(harness);
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.update).toBe("full");
    expect(start.vite.action).toBe("restarted");
    expect(harness.written.get("/workspace/src/components/Hero.tsx")).toContain(
      "export default function Hero",
    );
  });

  it("rewrites a dirty workspace that holds a file no plan accounts for", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    harness.written.set("/workspace/src/components/Stray.tsx", "export {};");
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0004",
    );

    const log = observe();
    await startWith(harness);
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.verification).toEqual({ failed: "unplanned-files" });
    expect(start.workspace.update).toBe("full");
    expect(harness.deletedPaths).toContain(
      "/workspace/src/components/Stray.tsx",
    );
  });

  it("does not commit when another writer marks the workspace while it runs", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0005",
    );
    // A sync starts while this start is reading the disk back.
    const read = harness.session.readFile!.bind(harness.session);
    (
      harness.session as { readFile: PreviewServerSession["readFile"] }
    ).readFile = async (path, options) => {
      if (path === "/workspace/src/components/Hero.tsx") {
        harness.written.set(
          THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
          "dirty:sync0006",
        );
      }
      return read(path, options);
    };

    const log = observe();
    await startWith(harness);
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.committed).toBe(false);
    // The later sync's marker stands, so the next start reads the disk again.
    expect(harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH)).toBe(
      "dirty:sync0006",
    );
  });

  it("reports the bridge of a committed workspace, with the instance unknown", async () => {
    const harness = createSession("ready");
    const result = await startWith(harness);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serving).toEqual({
      bridge: {
        buildId: expect.stringMatching(/^[0-9a-f]{64}$/),
        capabilities: [...THEME_PREVIEW_BRIDGE_CAPABILITIES],
      },
      // A container's Vite names no instance on its responses.
      instance: null,
    });
  });

  it("reports the same bridge for a matching workspace it reused", async () => {
    const harness = createSession("ready");
    const first = await startWith(harness);
    withRunningVite(harness);
    const again = await startWith(harness);
    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) return;
    expect(again.timings.workspaceReused).toBe(true);
    expect(again.serving).toEqual(first.serving);
    expect(again.serving?.instance).toBeNull();
  });

  it("reports no serving for a workspace it could not commit", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    withRunningVite(harness);
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0005",
    );
    const read = harness.session.readFile!.bind(harness.session);
    (
      harness.session as { readFile: PreviewServerSession["readFile"] }
    ).readFile = async (path, options) => {
      if (path === "/workspace/src/components/Hero.tsx") {
        harness.written.set(
          THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
          "dirty:sync0006",
        );
      }
      return read(path, options);
    };
    const log = observe();
    const result = await startWith(harness);
    const start = lastStart(log.events());
    log.restore();
    expect(start.workspace.committed).toBe(false);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Only that the workspace was written would say which bridge is there.
    expect(result.serving ?? null).toBeNull();
  });

  it("records why it failed closed", async () => {
    const harness = createSession("silent");
    const log = observe();
    const result = await startWith(harness, {}, { readyTimeoutMs: 20 });
    const events = log.events();
    log.restore();

    expect(result.ok).toBe(false);
    expect(
      events.find((entry) => entry.event === "fail-closed")?.fields,
    ).toMatchObject({ previewId: "preview-1", reason: "vite-timeout" });
    expect(lastStart(events)).toMatchObject({
      outcome: "failed",
      failedClosed: "vite-timeout",
    });
    expect(harness.destroyed).toBe(0);
  });

  it("never writes the preview address into the log", async () => {
    const harness = createSession("ready");
    const log = observe();
    await startWith(harness);
    const events = log.events();
    log.restore();

    expect(
      events.map((entry) => JSON.stringify(entry.fields)).join("\n"),
    ).not.toContain("sbx-tok");
    expect(lastStart(events).address).toMatchObject({ reused: false });
  });

  it("writes only the content snapshot when only content changed, and keeps Vite", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);
    harness.writePaths.length = 0;

    const result = await startWith(harness, {
      previewContent: contentFor("two"),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timings.reusedProcess).toBe(true);
    expect(harness.killed).toEqual([]);
    expect(harness.commands).toHaveLength(1);
    // The marker is withdrawn before the first file changes, then committed.
    expect(workspaceWrites(harness)).toEqual([
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "/workspace/src/morph/preview-content-snapshot.ts",
      "/workspace/.morph-preview-content.json",
      THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    ]);
    expect(
      harness.written.get("/workspace/src/morph/preview-content-snapshot.ts"),
    ).toContain("two");
  });

  it("after a dirty marker, writes only content when the disk shows only content changed", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      "dirty:sync0007",
    );

    const log = observe();
    await startWith(harness, { previewContent: contentFor("two") });
    const start = lastStart(log.events());
    log.restore();

    // The disk was read back, not trusted from the manifest.
    expect(start.workspace.verification.read).toBeGreaterThan(0);
    expect(start.workspace.update).toBe("content-only");
    expect(start.vite.action).toBe("reused");
  });

  /**
   * Workspace ownership (user, 2026-11-24): the next start may reuse a
   * workspace only if it can prove it was fully committed — a committed
   * marker, and a fence ledger that vouches for that same commit. Otherwise
   * it lays the workspace out again (and so restarts Vite), whatever the
   * marker and manifest say.
   */
  const ledgerVouchingFor = (
    harness: Harness,
    change: "missing" | "another" | "nothing",
  ) => {
    if (change === "missing") {
      harness.written.delete(PREVIEW_FENCE_LEDGER_PATH);
      return;
    }
    const ledger = JSON.parse(harness.written.get(PREVIEW_FENCE_LEDGER_PATH)!);
    if (change === "another") ledger.committed = "another-fingerprint";
    else delete ledger.committed;
    harness.written.set(PREVIEW_FENCE_LEDGER_PATH, JSON.stringify(ledger));
  };

  it("records in the fence ledger the commit a start made", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness)).ok).toBe(true);
    expect(
      JSON.parse(harness.written.get(PREVIEW_FENCE_LEDGER_PATH)!).committed,
    ).toBe(harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH));
  });

  it.each([
    ["is missing", "missing"],
    ["vouches for another commit", "another"],
    ["vouches for no commit", "nothing"],
  ] as const)(
    "does not reuse a committed marker when the fence ledger %s: lays the workspace out again and restarts Vite",
    async (_label, change) => {
      const harness = createSession("ready");
      expect((await startWith(harness)).ok).toBe(true);
      withRunningVite(harness);
      ledgerVouchingFor(harness, change);
      harness.writePaths.length = 0;

      const log = observe();
      const result = await startWith(harness);
      const start = lastStart(log.events());
      log.restore();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.timings.workspaceReused).toBe(false);
      expect(start.workspace.update).toBe("full");
      expect(start.vite.action).toBe("restarted");
      expect(harness.killed).toEqual(["already-running"]);
      expect(harness.writePaths).toContain("/workspace/src/pages/index.tsx");
    },
  );

  it("does not take a content-only update from a manifest the fence ledger does not vouch for", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);
    ledgerVouchingFor(harness, "nothing");

    const log = observe();
    await startWith(harness, { previewContent: contentFor("two") });
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.update).toBe("full");
    expect(start.vite.action).toBe("restarted");
  });

  it("does not trust a manifest the marker does not name", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);
    // A start wrote a new manifest and stopped before its marker: the files on
    // disk may be anywhere between the two workspaces.
    const manifest = JSON.parse(
      harness.written.get(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH)!,
    );
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
      JSON.stringify({ ...manifest, fingerprint: "a-later-start" }),
    );

    const log = observe();
    await startWith(harness, { previewContent: contentFor("two") });
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.update).toBe("full");
    expect(start.vite.action).toBe("restarted");
  });

  it("does not trust a manifest written before fingerprints were recorded", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);
    harness.written.set(
      THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
      JSON.stringify(
        JSON.parse(harness.written.get(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH)!)
          .files,
      ),
    );

    const log = observe();
    await startWith(harness, { previewContent: contentFor("two") });
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.update).toBe("full");
  });

  it("restarts when source changed, content or not", async () => {
    const harness = createSession("ready");
    await startWith(harness, { previewContent: contentFor("one") });
    withRunningVite(harness);

    const log = observe();
    await startWith(harness, {
      previewContent: contentFor("two"),
      files: THEME.map((file) =>
        file.path === "src/components/Hero.tsx"
          ? { ...file, content: `${file.content}\n// changed` }
          : file,
      ),
    });
    const start = lastStart(log.events());
    log.restore();

    expect(start.workspace.update).toBe("full");
    expect(start.vite.action).toBe("restarted");
  });

  it("keeps the manifest beside the marker across a rewrite", async () => {
    const harness = createSession("ready");
    await startWith(harness);
    expect(harness.written.has(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH)).toBe(
      true,
    );
    withRunningVite(harness);
    await startWith(harness, { previewContent: contentFor("changed") });

    expect(harness.deletedPaths).not.toContain(
      THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
    );
    // The marker is still committed last, after the manifest.
    expect(harness.writePaths.slice(-2)).toEqual([
      THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    ]);
  });
});

/**
 * A start and a sync of a newer save, in the two orders that used to rewind
 * the preview. The sync goes through `runFencedWriteInSandbox`, as
 * `applyThemePreviewFiles` sends it; the start through `start`. Both end in
 * the same container request code, under the same lock.
 */
describe("a start and a newer save's sync", () => {
  const HERO = "src/components/Hero.tsx";
  const HERO_PATH = `/workspace/${HERO}`;
  const heroAt = (content: string) =>
    THEME.map((file) => (file.path === HERO ? { ...file, content } : file));

  const sync = (harness: Harness, content: string, fence: number) =>
    runFencedWriteInSandbox(harness.session as unknown as FenceSandbox, {
      op: "write",
      root: "/workspace",
      files: [{ path: HERO, content, fence }],
      marker: {
        path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
        content: "dirty:sync",
      },
    });

  const stagingLeft = (harness: Harness) =>
    [...harness.written.keys()].filter((file) =>
      file.startsWith(PREVIEW_START_STAGING_PREFIX),
    );

  it("refuses an older start that arrives after the sync finished, and keeps the newer file", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness, { fileVersions: { [HERO]: 1 } })).ok).toBe(
      true,
    );
    expect(
      (await sync(harness, "export default () => 'v2';\n", 2)).changed,
    ).toEqual([HERO]);

    // Read before the save: the older content, at the older version.
    const result = await startWith(harness, {
      files: heroAt("export default () => 'v1 edited';\n"),
      fileVersions: { [HERO]: 1 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("preview-start-stale");
    expect(harness.written.get(HERO_PATH)).toBe("export default () => 'v2';\n");
    // Refused whole: the marker the sync left stands, nothing is staged.
    expect(harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH)).toBe(
      "dirty:sync",
    );
    expect(stagingLeft(harness)).toEqual([]);
  });

  it("refuses an older start when the sync lands while it is writing, and keeps the newer file", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness, { fileVersions: { [HERO]: 1 } })).ok).toBe(
      true,
    );

    // The newer save syncs as soon as the older start begins laying out.
    const writeFile = harness.session.writeFile.bind(harness.session);
    let synced = false;
    (
      harness.session as { writeFile: PreviewServerSession["writeFile"] }
    ).writeFile = async (file, content, options) => {
      if (!synced && file.startsWith(PREVIEW_START_STAGING_PREFIX)) {
        synced = true;
        await sync(harness, "export default () => 'v2';\n", 2);
      }
      return writeFile(file, content, options);
    };

    const result = await startWith(harness, {
      files: heroAt("export default () => 'v1 edited';\n"),
      fileVersions: { [HERO]: 1 },
    });

    expect(synced).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("preview-start-stale");
    expect(harness.written.get(HERO_PATH)).toBe("export default () => 'v2';\n");
    expect(stagingLeft(harness)).toEqual([]);
  });

  it("lets a start at the same version through, as before: the later write wins", async () => {
    const harness = createSession("ready");
    await startWith(harness, { fileVersions: { [HERO]: 1 } });
    await sync(harness, "export default () => 'tab A draft';\n", 1);

    const result = await startWith(harness, {
      files: heroAt("export default () => 'tab B draft';\n"),
      fileVersions: { [HERO]: 1 },
    });

    expect(result.ok).toBe(true);
    expect(harness.written.get(HERO_PATH)).toBe(
      "export default () => 'tab B draft';\n",
    );
  });

  it("leaves the workspace untouched when staging fails, and clears what it staged", async () => {
    const harness = createSession("ready");
    await startWith(harness, { fileVersions: { [HERO]: 1 } });
    const before = harness.written.get(HERO_PATH);
    const writeFile = harness.session.writeFile.bind(harness.session);
    let staged = 0;
    (
      harness.session as { writeFile: PreviewServerSession["writeFile"] }
    ).writeFile = async (file, content, options) => {
      if (file.startsWith(PREVIEW_START_STAGING_PREFIX) && ++staged === 1) {
        throw new Error("disk full");
      }
      return writeFile(file, content, options);
    };

    const result = await startWith(harness, {
      files: heroAt("export default () => 'v2';\n"),
      fileVersions: { [HERO]: 2 },
    });

    expect(result.ok).toBe(false);
    expect(harness.written.get(HERO_PATH)).toBe(before);
    expect(stagingLeft(harness)).toEqual([]);
  });
});

/**
 * A newer save that created a file, against a start read before it. The
 * file is not in the older start's plan, so no version names it; the
 * generation the start was read at does, in both orders.
 */
describe("a start read before a save that created a file", () => {
  const NEW = "src/components/New.tsx";
  const NEW_PATH = `/workspace/${NEW}`;
  const HERO = "src/components/Hero.tsx";

  const syncNew = (harness: Harness, generation: number) =>
    runFencedWriteInSandbox(harness.session as unknown as FenceSandbox, {
      op: "write",
      root: "/workspace",
      files: [{ path: NEW, content: "export default () => null;\n", fence: 1 }],
      generation,
      marker: {
        path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
        content: "dirty:sync",
      },
    });

  const ledger = (harness: Harness) =>
    JSON.parse(harness.written.get(PREVIEW_FENCE_LEDGER_PATH)!) as {
      files: Record<string, number>;
      readAt: Record<string, number>;
      generation: number;
    };

  // A plan that changes a file, so the start stages, writes and prunes.
  const olderPlan = () =>
    THEME.map((file) =>
      file.path === HERO
        ? { ...file, content: `${file.content}// older\n` }
        : file,
    );

  it("is refused when the sync already laid the file out, and the file stays", async () => {
    const harness = createSession("ready");
    const first = await startWith(harness, {
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });
    expect(first.ok).toBe(true);
    await syncNew(harness, 5);

    const result = await startWith(harness, {
      files: olderPlan(),
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("preview-start-stale");
    expect(result.errorMessage).toContain("source generation 5");
    expect(harness.written.get(NEW_PATH)).toBe("export default () => null;\n");
    expect(ledger(harness).generation).toBe(5);
  });

  it("is refused when the sync lands while it stages, and the file stays", async () => {
    const harness = createSession("ready");
    await startWith(harness, {
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });
    const writeFile = harness.session.writeFile.bind(harness.session);
    let synced = false;
    (
      harness.session as { writeFile: PreviewServerSession["writeFile"] }
    ).writeFile = async (file, content, options) => {
      if (!synced && file.startsWith(PREVIEW_START_STAGING_PREFIX)) {
        synced = true;
        await syncNew(harness, 5);
      }
      return writeFile(file, content, options);
    };

    const result = await startWith(harness, {
      files: olderPlan(),
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });

    expect(synced).toBe(true);
    expect(result.ok).toBe(false);
    expect(harness.written.get(NEW_PATH)).toBe("export default () => null;\n");
    expect(
      [...harness.written.keys()].filter((file) =>
        file.startsWith(PREVIEW_START_STAGING_PREFIX),
      ),
    ).toEqual([]);
  });

  it("goes through when read after the save, and records its generation", async () => {
    const harness = createSession("ready");
    await startWith(harness, {
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });
    await syncNew(harness, 5);

    const result = await startWith(harness, {
      files: [...THEME, { path: NEW, content: "export default () => null;\n" }],
      fileVersions: { [HERO]: 1, [NEW]: 1 },
      sourceGeneration: 5,
    });

    expect(result.ok).toBe(true);
    expect(ledger(harness).generation).toBe(5);
  });

  // A file deleted and made again starts over at version 1. With version 2
  // laid out, comparing versions alone refused every later start until the
  // container restarted; the start was read after the file was made again.
  it("lays out a file deleted and made again at a lower version, once read after it", async () => {
    const harness = createSession("ready");
    await startWith(harness, {
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });
    await runFencedWriteInSandbox(harness.session as unknown as FenceSandbox, {
      op: "write",
      root: "/workspace",
      files: [{ path: NEW, content: "export default () => 'v2';\n", fence: 2 }],
      generation: 5,
    });

    // Deleted (generation 6), then made again (generation 7) as version 1.
    const result = await startWith(harness, {
      files: [
        ...THEME,
        { path: NEW, content: "export default () => 'again';\n" },
      ],
      fileVersions: { [HERO]: 1, [NEW]: 1 },
      sourceGeneration: 7,
    });

    expect(result.ok).toBe(true);
    expect(harness.written.get(NEW_PATH)).toBe(
      "export default () => 'again';\n",
    );
    expect(ledger(harness).files[NEW]).toBe(1);
    expect(ledger(harness).generation).toBe(7);
  });

  it("raises nothing when its staging fails", async () => {
    const harness = createSession("ready");
    await startWith(harness, {
      fileVersions: { [HERO]: 1 },
      sourceGeneration: 4,
    });
    // What the first start committed, which the ledger vouches for (user,
    // 2026-11-24); a start that fails before its fence changes none of it.
    const firstCommit = harness.written.get(
      THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
    );
    const writeFile = harness.session.writeFile.bind(harness.session);
    (
      harness.session as { writeFile: PreviewServerSession["writeFile"] }
    ).writeFile = async (file, content, options) => {
      if (file.startsWith(PREVIEW_START_STAGING_PREFIX)) {
        throw new Error("disk full");
      }
      return writeFile(file, content, options);
    };

    const result = await startWith(harness, {
      files: olderPlan(),
      fileVersions: { [HERO]: 2 },
      sourceGeneration: 9,
    });

    expect(result.ok).toBe(false);
    expect(ledger(harness)).toEqual({
      files: { [HERO]: 1 },
      readAt: { [HERO]: 4 },
      generation: 4,
      committed: firstCommit,
    });
  });
});

/**
 * One automatic retry of a whole start after a sandbox interruption
 * (handoff/2026-11-23/preview-autoretry-design-v2.md, approved with
 * conditions on 2026-11-23/24).
 *
 * - Retried only on the one allow-listed sentence, "Sandbox operation <op>
 *   was interrupted while the runtime connection was closing", matched as
 *   the whole message after Durable Object RPC folded the SDK's class name
 *   in front of it, and only when the start's own container steps threw it
 *   (staging and materializing, or the fence script). "Container failed to
 *   start" is deliberately not on the list (user, 11-24).
 * - At most one retry. The 500 ms pause counts inside the 30 s window, and
 *   both are checked again after it.
 * - One server-side deadline for the request, shared by both attempts.
 * - The preview's Durable Object names the current start; a stopped,
 *   superseded or expired one is never sent again and its late success is
 *   never answered as ready.
 *
 * The error is the one PR #434's CI run met, in the form it reaches the
 * Worker (job log, 15:41:17.436).
 */
describe("an interrupted start: one automatic retry (design v2)", () => {
  const INTERRUPTED_MKDIR =
    "OperationInterruptedError: Sandbox operation files.mkdir was interrupted while the runtime connection was closing";
  const INTERRUPTED_FENCE =
    "OperationInterruptedError: Sandbox operation sandbox.exec was interrupted while the runtime connection was closing";

  type GuardStatus = "current" | "superseded" | "stopped" | "expired";

  /**
   * The preview Durable Object's current-start record, as the session
   * reaches it over RPC. A stand-in with the contract the transport relies
   * on; the Durable Object's own logic is tested in preview-sandbox.test.ts.
   */
  const withStartGuard = (harness: Harness, now: () => number) => {
    const guard = {
      attemptId: null as string | null,
      deadlineAt: null as number | null,
      stopped: false,
      /** The Durable Object's claim number (user, 11-24): each claim and stop raise it. */
      seq: 0,
      claims: [] as string[],
      checks: [] as Array<{ attemptId: string; next?: string }>,
    };
    const session = harness.session as unknown as Record<string, unknown>;
    session.claimPreviewStart = async (input: {
      attemptId: string;
      deadlineAt: number;
    }) => {
      guard.claims.push(input.attemptId);
      guard.attemptId = input.attemptId;
      guard.deadlineAt = input.deadlineAt;
      guard.stopped = false;
      guard.seq += 1;
      return { seq: guard.seq };
    };
    session.checkPreviewStart = async (input: {
      attemptId: string;
      next?: string;
    }): Promise<GuardStatus> => {
      guard.checks.push(input);
      if (guard.stopped) return "stopped";
      if (guard.attemptId !== input.attemptId) return "superseded";
      if (guard.deadlineAt !== null && now() >= guard.deadlineAt) {
        return "expired";
      }
      if (input.next) guard.attemptId = input.next;
      return "current";
    };
    session.endPreviewStarts = async () => {
      guard.stopped = true;
      guard.attemptId = null;
      guard.seq += 1;
    };
    return {
      guard,
      /** A newer start request for the same preview. */
      supersede: () =>
        (
          session.claimPreviewStart as (input: {
            attemptId: string;
            deadlineAt: number;
          }) => Promise<{ seq: number }>
        )({ attemptId: "newer-request", deadlineAt: now() + 180_000 }),
    };
  };

  /** Options the retry adds; cast so this block reads the same before it exists. */
  const retryOptions = (options: Record<string, unknown>) =>
    options as NonNullable<
      ConstructorParameters<typeof CloudflareSandboxVitePreviewServer>[0]
    >;

  const override = (harness: Harness, name: string, value: unknown) => {
    (harness.session as unknown as Record<string, unknown>)[name] = value;
  };

  type Setup = {
    harness: Harness;
    time: { now: () => number; advance: (ms: number) => void };
    guarded: ReturnType<typeof withStartGuard> | null;
    server: CloudflareSandboxVitePreviewServer;
  };

  const setup = (
    options: {
      /** How many of the first mkdir calls throw `message`. */
      failures?: number;
      message?: string;
      behaviour?: Parameters<typeof createSession>[0];
      guarded?: boolean;
      beforeFailure?: (ctx: Setup) => void;
      /** Its result is awaited and ignored (a claim answers `{ seq }`). */
      onPause?: (ctx: Setup) => Promise<unknown> | void;
      server?: Record<string, unknown>;
    } = {},
  ) => {
    const harness = createSession(options.behaviour ?? "ready");
    let t = 1_000_000;
    const time = { now: () => t, advance: (ms: number) => void (t += ms) };
    const guarded =
      options.guarded === false ? null : withStartGuard(harness, time.now);
    const pauses: number[] = [];
    let mkdirCalls = 0;
    const ctx = { harness, time, guarded } as Setup;
    override(harness, "mkdir", async () => {
      mkdirCalls += 1;
      if (mkdirCalls <= (options.failures ?? 0)) {
        options.beforeFailure?.(ctx);
        throw new Error(options.message ?? INTERRUPTED_MKDIR);
      }
    });
    ctx.server = new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(harness.session, { text: true }) },
      sandboxBinding: {},
      ...retryOptions({
        now: time.now,
        pause: async (ms: number) => {
          pauses.push(ms);
          await options.onPause?.(ctx);
        },
        ...options.server,
      }),
    });
    const start = (
      overrides: Partial<
        Parameters<CloudflareSandboxVitePreviewServer["start"]>[0]
      > = {},
    ) =>
      ctx.server.start({
        previewId: "preview-1",
        files: THEME,
        entry: "src/pages/index.tsx",
        previewHostname: "preview.example.com",
        platformHostEnv: { PUBLIC_URL: "https://admin.example.net" },
        ...overrides,
      });
    return {
      ...ctx,
      pauses,
      start,
      get mkdirCalls() {
        return mkdirCalls;
      },
    };
  };

  /**
   * Runs `hook` when the dev server is about to report itself ready. Its
   * result is awaited and ignored (a claim answers `{ seq }`).
   */
  const beforeReady = (
    harness: Harness,
    hook: () => Promise<unknown> | void,
  ) => {
    const startProcess = harness.session.startProcess.bind(harness.session);
    override(
      harness,
      "startProcess",
      async (...args: Parameters<PreviewServerSession["startProcess"]>) => {
        const process = await startProcess(...args);
        return {
          ...process,
          waitForPort: async (port: number, options?: { path?: string }) => {
            await hook();
            return process.waitForPort?.(port, options);
          },
        };
      },
    );
  };

  const records = async (run: () => Promise<unknown>) => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logged.push(String(line));
    });
    let result: unknown;
    try {
      result = await run();
    } finally {
      spy.mockRestore();
    }
    const events = (event: string) =>
      logged
        .filter((line) => line.startsWith(`[preview-observe] ${event} `))
        .map(
          (line) =>
            JSON.parse(
              line.slice(`[preview-observe] ${event} `.length),
            ) as Record<string, unknown>,
        );
    return {
      result: result as Awaited<ReturnType<typeof startWith>> & {
        recoveredFrom?: Record<string, unknown>;
        retryOf?: string;
      },
      starts: events("start"),
      retries: events("start-retry"),
      events,
    };
  };

  describe("what is retried", () => {
    it("runs the whole start once more when the runtime connection closed while it was staging, after a 500 ms pause", async () => {
      const s = setup({ failures: 1 });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(true);
      // Two attempts, each with its own record, and no third.
      expect(starts.map((start) => start.outcome)).toEqual(["failed", "ready"]);
      expect(starts[0]!.attemptId).not.toBe(starts[1]!.attemptId);
      expect(s.pauses).toEqual([500]);
      expect(s.harness.commands).toHaveLength(1);
    });

    it("runs it once more, too, when the fence script's run was interrupted the same way", async () => {
      const s = setup();
      const exec = s.harness.session.exec.bind(s.harness.session);
      let fenced = 0;
      override(s.harness, "exec", async (command: string) => {
        if (command.startsWith("node ") && ++fenced === 1) {
          throw new Error(INTERRUPTED_FENCE);
        }
        return exec(command);
      });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(true);
      expect(starts).toHaveLength(2);
      expect(result.recoveredFrom?.step).toBe("fence");
    });

    it("records the retry: the answer names the failed first attempt, and each start line names the other", async () => {
      const s = setup({ failures: 1 });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const [first, second] = starts;
      // The answer is the second attempt's, and says it recovered from the
      // first: acceptance evidence can tell a retried start from a clean one.
      expect(result.attemptId).toBe(second!.attemptId);
      expect(result.recoveredFrom).toEqual({
        attemptId: first!.attemptId,
        stage: "preview-server-start",
        reason: "sandbox-interrupted",
        signal: "runtime-connection-closing",
        step: "stage",
        attempts: 2,
        errorMessage: INTERRUPTED_MKDIR,
      });
      expect(first!.retry).toBe("scheduled");
      expect(second!.retryOf).toBe(first!.attemptId);
      expect(second!.attempt).toBe(2);
      // The Durable Object handed "current" from the first to the second.
      expect(s.guarded!.guard.attemptId).toBe(second!.attemptId);
    });

    it("surfaces the error when the retry is interrupted as well, without a third attempt", async () => {
      const s = setup({ failures: Number.POSITIVE_INFINITY });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-server-start");
      expect(result.errorMessage).toBe(INTERRUPTED_MKDIR);
      expect(starts.map((start) => start.outcome)).toEqual(["failed", "failed"]);
      expect(starts[0]!.retry).toBe("scheduled");
      expect(starts[1]!.retryOf).toBe(starts[0]!.attemptId);
      expect(starts[1]!.retry).toBeUndefined();
      // The final failure names the attempt it retried, and claims no recovery.
      expect(result.retryOf).toBe(starts[0]!.attemptId);
      expect(result.recoveredFrom).toBeUndefined();
      expect(s.pauses).toEqual([500]);
      // Nothing was started in a container that never held a workspace.
      expect(s.harness.commands).toHaveLength(0);
    });
  });

  describe("what is never retried", () => {
    it.each([
      [
        "the container stopped while an operation was pending (not seen on the start path yet)",
        "OperationInterruptedError: The sandbox container stopped while the operation was pending.",
      ],
      [
        "the sandbox was destroyed while the start was pending",
        "OperationInterruptedError: The sandbox was destroyed while the operation was pending.",
      ],
      [
        "the platform was updating the sandbox runtime",
        "OperationInterruptedError: Sandbox operation files.mkdir was interrupted while the platform was updating the sandbox runtime",
      ],
      [
        "the runtime connection closed unexpectedly",
        "OperationInterruptedError: Sandbox operation files.mkdir was interrupted while the runtime connection closed unexpectedly",
      ],
      ["the container failed to start (user, 11-24)", "Container failed to start."],
      [
        "the platform had no container instance for the object (user, 11-24)",
        "ContainerUnavailableError: there is no container instance that can be provided to this durable object",
      ],
      [
        "the platform's running-instance limit (user, 11-24)",
        "ContainerUnavailableError: maximum number of running container instances exceeded",
      ],
      [
        "a start timeout",
        "SANDBOX_START_TIMEOUT: the sandbox did not start within 90000 ms",
      ],
      [
        "an operation that did not finish in time",
        "Sandbox operation files.mkdir did not finish within 30000 ms",
      ],
      [
        "the sentence anywhere but at the start",
        `Theme build said: ${INTERRUPTED_MKDIR}`,
      ],
      ["the sentence with more after it", `${INTERRUPTED_MKDIR}; retry later`],
      ["the sentence without the class name", INTERRUPTED_MKDIR.slice("OperationInterruptedError: ".length)],
      ["an error that is not an interruption", "EACCES: permission denied, mkdir"],
    ])("%s", async (_name, message) => {
      const s = setup({ failures: 1, message });
      const { result, starts, retries } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errorMessage).toBe(message);
      expect(starts).toHaveLength(1);
      expect(starts[0]!.retry).toBeUndefined();
      expect(retries).toEqual([]);
      expect(s.pauses).toEqual([]);
      expect(s.mkdirCalls).toBe(1);
    });

    it("does not retry the allow-listed sentence from a step that is not the start's own staging or fence", async () => {
      const s = setup();
      override(s.harness, "exposePort", async () => {
        throw new Error(
          "OperationInterruptedError: Sandbox operation ports.expose was interrupted while the runtime connection was closing",
        );
      });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      expect(starts).toHaveLength(1);
      expect(s.pauses).toEqual([]);
    });

    it("does not retry an interruption that reached the dev server's readiness check", async () => {
      // Folded into PREVIEW_SERVER_EXITED, which a real crash also is.
      const s = setup();
      beforeReady(s.harness, () => {
        throw new Error(
          "OperationInterruptedError: Sandbox operation process.waitForPort was interrupted while the runtime connection was closing",
        );
      });
      const { result, starts } = await records(() =>
        s.start(),
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errorMessage).toContain("PREVIEW_SERVER_EXITED");
      expect(starts).toHaveLength(1);
      expect(s.pauses).toEqual([]);
    });

    it("does not retry a dev server that exited before it was ready", async () => {
      const s = setup({ behaviour: "exit", server: { readyTimeoutMs: 10_000 } });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      expect(starts).toHaveLength(1);
      expect(s.harness.commands).toHaveLength(1);
    });

    it("does not retry without the Durable Object's current-start record to check against", async () => {
      // Unknown is not "still current": the retry could restart a preview
      // someone stopped.
      const s = setup({ failures: 1, guarded: false });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      expect(starts).toHaveLength(1);
      expect(s.pauses).toEqual([]);
      expect(s.mkdirCalls).toBe(1);
    });

    it("ends with the refusal when the retry is refused as stale: a newer save stays", async () => {
      const HERO = "src/components/Hero.tsx";
      // The newer save lands while the start pauses.
      const s = setup({
        onPause: async (ctx) => {
          await runFencedWriteInSandbox(
            ctx.harness.session as unknown as FenceSandbox,
            {
              op: "write",
              root: "/workspace",
              files: [
                { path: HERO, content: "export default () => 'v2';\n", fence: 2 },
              ],
              generation: 5,
              marker: {
                path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
                content: "dirty:sync",
              },
            },
          );
        },
      });
      expect(
        (await s.start({ fileVersions: { [HERO]: 1 }, sourceGeneration: 4 }))
          .ok,
      ).toBe(true);
      let mkdirCalls = 0;
      override(s.harness, "mkdir", async () => {
        if (++mkdirCalls === 1) throw new Error(INTERRUPTED_MKDIR);
      });

      const { result, starts } = await records(() =>
        s.start({
          files: THEME.map((file) =>
            file.path === HERO ? { ...file, content: `${file.content}// older\n` } : file,
          ),
          fileVersions: { [HERO]: 1 },
          sourceGeneration: 4,
        }),
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-stale");
      expect(starts).toHaveLength(2);
      expect(s.harness.written.get(`/workspace/${HERO}`)).toBe(
        "export default () => 'v2';\n",
      );
    });
  });

  it("reports a broken route when the previous start still owns the workspace", async () => {
    const { start, pauses } = setup();
    expect((await start({ sourceGeneration: 1 })).ok).toBe(true);
    const refused = await start({
      sourceGeneration: 2,
      previewRuntime: "start",
      entry: "src/router.tsx",
      files: [
        {
          path: "morph.theme.json",
          content: JSON.stringify({ router: { framework: "tanstack-start" } }),
        },
        { path: "src/router.tsx", content: "export const getRouter = () => null;\n" },
        {
          path: "src/routes/__root.tsx",
          content:
            'import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute({});\n',
        },
        { path: "src/routes/index.tsx", content: "const" },
      ],
    });
    expect(refused).toMatchObject({
      ok: false,
      errorMessage: expect.stringMatching(/^INVALID_THEME_ROUTES: src\/routes\/index\.tsx: /),
    });
    expect(pauses).toEqual([]);
    expect((await start({ sourceGeneration: 3 })).ok).toBe(true);
  });

  describe("a stopped or superseded start", () => {
    it("is not sent again when the author stops the preview during the pause, and starts no container", async () => {
      let afterStop = { writes: 0, commands: 0, execs: 0 };
      let execs = 0;
      const s = setup({
        failures: 1,
        onPause: async (ctx) => {
          await ctx.server.stop("preview-1");
          afterStop = {
            writes: ctx.harness.writePaths.length,
            commands: ctx.harness.commands.length,
            execs,
          };
        },
      });
      const exec = s.harness.session.exec.bind(s.harness.session);
      override(s.harness, "exec", async (command: string) => {
        execs += 1;
        return exec(command);
      });
      const { result, starts, retries } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-stopped");
      expect(starts).toHaveLength(1);
      expect(retries).toEqual([
        expect.objectContaining({
          retryOf: starts[0]!.attemptId,
          outcome: "cancelled",
          reason: "stopped",
        }),
      ]);
      // Nothing touched the container after the stop.
      expect(s.mkdirCalls).toBe(1);
      expect(s.harness.writePaths).toHaveLength(afterStop.writes);
      expect(s.harness.commands).toHaveLength(afterStop.commands);
      expect(execs).toBe(afterStop.execs);
      expect(s.harness.destroyed).toBe(1);
    });

    it("is not sent again when a newer start for the same preview supersedes it during the pause", async () => {
      const s = setup({
        failures: 1,
        onPause: (ctx) => ctx.guarded!.supersede(),
      });
      const { result, starts, retries } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-superseded");
      expect(starts).toHaveLength(1);
      expect(retries[0]).toMatchObject({ outcome: "cancelled", reason: "superseded" });
      expect(s.mkdirCalls).toBe(1);
      expect(s.harness.commands).toHaveLength(0);
      // The newer request stays the current one.
      expect(s.guarded!.guard.attemptId).toBe("newer-request");
    });

    it("never answers ready for a start superseded while its dev server was starting", async () => {
      const s = setup();
      beforeReady(s.harness, () => s.guarded!.supersede());
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-superseded");
      expect(result.recoveredFrom).toBeUndefined();
      expect(starts).toHaveLength(1);
      expect(starts[0]!.outcome).toBe("failed");
      expect(s.guarded!.guard.attemptId).toBe("newer-request");
    });

    it("never answers ready for a start stopped while its dev server was starting", async () => {
      const s = setup();
      beforeReady(s.harness, () => s.server.stop("preview-1"));
      const { result } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-stopped");
    });

    it("never answers ready for a retried attempt that a newer start superseded", async () => {
      const s = setup({ failures: 1 });
      beforeReady(s.harness, () => s.guarded!.supersede());
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-superseded");
      expect(result.recoveredFrom).toBeUndefined();
      expect(result.retryOf).toBe(starts[0]!.attemptId);
      expect(starts).toHaveLength(2);
    });
  });

  describe("the shared deadline and the 30 s window", () => {
    it("sends nothing when the first attempt fails at 29.7 s and the pause takes it past 30 s", async () => {
      const s = setup({
        failures: 1,
        beforeFailure: (ctx) => ctx.time.advance(29_700),
        onPause: (ctx) => ctx.time.advance(500),
      });
      const { result, starts, retries } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      // The first attempt's own failure, as if no retry existed.
      expect(result.stage).toBe("preview-server-start");
      expect(result.errorMessage).toBe(INTERRUPTED_MKDIR);
      expect(s.pauses).toEqual([500]);
      expect(starts).toHaveLength(1);
      expect(retries[0]).toMatchObject({ outcome: "cancelled", reason: "retry-window" });
      expect(s.mkdirCalls).toBe(1);
      // The Durable Object was not asked to hand over to a second attempt.
      expect(s.guarded!.guard.checks.some((check) => check.next)).toBe(false);
    });

    it("schedules no retry at all once the 30 s window has passed", async () => {
      const s = setup({
        failures: 1,
        beforeFailure: (ctx) => ctx.time.advance(30_001),
      });
      const { starts } = await records(() => s.start());

      expect(starts).toHaveLength(1);
      expect(starts[0]!.retry).toBeUndefined();
      expect(s.pauses).toEqual([]);
    });

    it("sends nothing when the pause takes the request past its own deadline", async () => {
      const s = setup({
        failures: 1,
        server: { startDeadlineMs: 10_000 },
        beforeFailure: (ctx) => ctx.time.advance(9_800),
        onPause: (ctx) => ctx.time.advance(500),
      });
      const { result, starts, retries } = await records(() => s.start());

      expect(result.ok).toBe(false);
      expect(starts).toHaveLength(1);
      expect(retries[0]).toMatchObject({ outcome: "cancelled", reason: "deadline" });
      expect(s.mkdirCalls).toBe(1);
    });

    it("gives the second attempt only what is left of the deadline, never a full ready timeout", async () => {
      const s = setup({
        behaviour: "silent",
        failures: 1,
        server: { startDeadlineMs: 400, readyTimeoutMs: 180_000 },
        beforeFailure: (ctx) => ctx.time.advance(300),
      });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
      expect(result.errorMessage).toContain("within 100ms");
      expect(starts).toHaveLength(2);
    });

    it("never answers ready for a success that came back after the deadline", async () => {
      const s = setup({ server: { startDeadlineMs: 10_000 } });
      beforeReady(s.harness, () => s.time.advance(10_001));
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-deadline");
      expect(starts[0]).toMatchObject({
        outcome: "failed",
        stage: "preview-start-deadline",
        lateReadyTimings: {
          processLaunchMs: expect.any(Number),
          portReadyMs: expect.any(Number),
          totalMs: expect.any(Number),
          viteReadyMs: expect.any(Number),
          workspaceMs: expect.any(Number),
        },
      });
      expect(starts[0]).not.toHaveProperty("timings");
      expect(starts[0]!.outcome).toBe("failed");
    });

    it("keeps the retry inside the one start slot it entered with", async () => {
      let seen: number | null = null;
      const s = setup({
        failures: 1,
        onPause: () => {
          const other = enterPreviewStart("preview-1");
          seen = other.concurrentAtEntry;
          other.leave();
        },
      });
      const { starts } = await records(() => s.start());

      expect(seen).toBe(1);
      expect(starts.map((start) => start.concurrentAtEntry)).toEqual([0, 0]);
      const after = enterPreviewStart("preview-1");
      expect(after.concurrentAtEntry).toBe(0);
      after.leave();
    });
  });

  /**
   * Superseding is per previewId (user, 11-24): one container, and so one
   * Durable Object, per storefront + Theme + user
   * (`theme-preview-session-id.ts`). A second tab of the same author starts
   * the same previewId; another Theme or another author is another previewId.
   *
   * These run over the real current-start record
   * (`preview-start-attempt-guard.ts`), wired to the session the way
   * `PreviewSandbox` wires it to its storage, rather than over the stand-in
   * above: what is under test is that record and the start path together.
   */
  describe("another tab starts the same preview (real current-start record)", () => {
    type Stored = Map<string, unknown>;

    /** One preview's Durable Object storage, and the session's RPC methods over it. */
    const withRealStartGuard = (harness: Harness, now: () => number) => {
      const stored: Stored = new Map();
      const storage = {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => {
          stored.set(key, value);
        },
      };
      const checks: Array<{ attemptId: string; next?: string }> = [];
      override(
        harness,
        "claimPreviewStart",
        (input: { attemptId: string; deadlineAt: number }) =>
          claimPreviewStartAttempt(storage, input),
      );
      override(
        harness,
        "checkPreviewStart",
        (input: { attemptId: string; next?: string }) => {
          checks.push(input);
          return checkPreviewStartAttempt(storage, input, now());
        },
      );
      override(harness, "endPreviewStarts", () =>
        endPreviewStartAttempts(storage),
      );
      return {
        checks,
        /** The Durable Object's storage lost: its record, and its number, gone. */
        forget: () => stored.clear(),
        /** What the Durable Object holds now. */
        record: () =>
          stored.get(PREVIEW_START_ATTEMPT_STORAGE_KEY) as
            | { attemptId: string | null; deadlineAt: number | null; stopped: boolean }
            | undefined,
        /** The Durable Object's own answer for `attemptId`, now. */
        statusOf: (attemptId: string) =>
          checkPreviewStartAttempt(storage, { attemptId }, now()),
      };
    };

    type StartResult = Awaited<
      ReturnType<CloudflareSandboxVitePreviewServer["start"]>
    >;

    /** The other tab: its own request, maybe in another isolate, same container. */
    const otherTab = (
      ctx: Setup,
      getSandbox: PreviewServerProvider["getSandbox"] = async () =>
        sandboxPackAware(ctx.harness.session, { text: true }),
    ) =>
      new CloudflareSandboxVitePreviewServer({
        sandboxProvider: { getSandbox },
        sandboxBinding: {},
        ...retryOptions({ now: ctx.time.now, pause: async () => {} }),
      });

    const startInput = (previewId = "preview-1") => ({
      previewId,
      files: THEME,
      entry: "src/pages/index.tsx",
      previewHostname: "preview.example.com",
      platformHostEnv: { PUBLIC_URL: "https://admin.example.net" },
    });

    /** What the container saw up to now, to show nothing touched it later. */
    const containerSnapshot = (harness: Harness) => ({
      writes: harness.writePaths.length,
      deletes: harness.deletedPaths.length,
      commands: harness.commands.length,
      killed: harness.killed.length,
      destroyed: harness.destroyed,
      unexposed: harness.unexposed.length,
    });

    it("A in its 500 ms pause, B starts the same previewId: A sends no retry, answers superseded, and B's preview stays ready", async () => {
      let b = null as StartResult | null;
      let afterB = null as ReturnType<typeof containerSnapshot> | null;
      let mkdirAfterB = 0;
      const s = setup({
        failures: 1,
        guarded: false,
        onPause: async (ctx) => {
          b = await otherTab(ctx).start(startInput());
          afterB = containerSnapshot(ctx.harness);
          mkdirAfterB = s.mkdirCalls;
        },
      });
      const real = withRealStartGuard(s.harness, s.time.now);
      const { result: a, starts, retries } = await records(() => s.start());

      // B claimed the preview and came up.
      expect(b).not.toBeNull();
      const bResult = b!;
      expect(bResult.ok).toBe(true);
      const bAttempt = bResult.attemptId!;
      expect(bAttempt).toEqual(expect.any(String));

      // A's late answer: superseded, never ready, never recovered.
      expect(a.ok).toBe(false);
      if (a.ok) return;
      expect(a.stage).toBe("preview-start-superseded");
      expect(a.recoveredFrom).toBeUndefined();
      const aStarts = starts.filter((start) => start.attemptId !== bAttempt);
      expect(aStarts).toHaveLength(1);
      expect(a.attemptId).toBe(aStarts[0]!.attemptId);
      expect(retries).toEqual([
        expect.objectContaining({
          retryOf: aStarts[0]!.attemptId,
          outcome: "cancelled",
          reason: "superseded",
        }),
      ]);
      // A asked to hand over to its retry once, and was refused.
      expect(real.checks.filter((check) => check.next)).toHaveLength(1);

      // A did nothing in the container after B claimed it.
      expect(s.mkdirCalls).toBe(mkdirAfterB);
      expect(containerSnapshot(s.harness)).toEqual(afterB);
      expect(s.harness.killed).toEqual([]);
      expect(s.harness.destroyed).toBe(0);

      // B is still the current start, under its own deadline.
      expect(real.record()).toMatchObject({
        attemptId: bAttempt,
        stopped: false,
      });
      expect(await real.statusOf(bAttempt)).toBe("current");
      expect(await real.statusOf(a.attemptId!)).toBe("superseded");
    });

    it("A's retry is running, B starts the same previewId: A's late success answers superseded, no third attempt, and B's preview stays ready", async () => {
      let b = null as StartResult | null;
      let afterB = null as ReturnType<typeof containerSnapshot> | null;
      let mkdirAfterB = 0;
      const s = setup({ failures: 1, guarded: false });
      const real = withRealStartGuard(s.harness, s.time.now);
      let claimedDuringRetry = false;
      // The first attempt fails while staging, before any dev server: the
      // first dev server to wait for its port is the retry's.
      beforeReady(s.harness, async () => {
        if (claimedDuringRetry) return;
        claimedDuringRetry = true;
        b = await otherTab(s).start(startInput());
        afterB = containerSnapshot(s.harness);
        mkdirAfterB = s.mkdirCalls;
      });
      const { result: a, starts, retries } = await records(() => s.start());

      expect(claimedDuringRetry).toBe(true);
      const bResult = b!;
      expect(bResult.ok).toBe(true);
      const bAttempt = bResult.attemptId!;

      // A's retry came back after B claimed: superseded, never ready.
      expect(a.ok).toBe(false);
      if (a.ok) return;
      expect(a.stage).toBe("preview-start-superseded");
      expect(a.recoveredFrom).toBeUndefined();
      const aStarts = starts.filter((start) => start.attemptId !== bAttempt);
      // The first attempt and its one retry; nothing after B claimed.
      expect(aStarts).toHaveLength(2);
      expect(aStarts[1]!.retryOf).toBe(aStarts[0]!.attemptId);
      expect(aStarts[1]!.outcome).toBe("failed");
      expect(a.retryOf).toBe(aStarts[0]!.attemptId);
      expect(retries.filter((retry) => retry.outcome === "sent")).toHaveLength(1);

      // A's late answer stopped nothing and wrote nothing in B's container.
      expect(s.mkdirCalls).toBe(mkdirAfterB);
      expect(containerSnapshot(s.harness)).toEqual(afterB);
      expect(s.harness.killed).toEqual([]);
      expect(s.harness.destroyed).toBe(0);

      expect(real.record()).toMatchObject({ attemptId: bAttempt, stopped: false });
      expect(await real.statusOf(bAttempt)).toBe("current");
      expect(await real.statusOf(a.attemptId!)).toBe("superseded");
    });

    it("keeps the request's original deadline across the retry: the Durable Object's record is not renewed, and a retry ready after it is not answered", async () => {
      const t0 = 1_000_000;
      const s = setup({
        failures: 1,
        guarded: false,
        server: { startDeadlineMs: 10_000 },
        beforeFailure: (ctx) => ctx.time.advance(4_000),
      });
      const real = withRealStartGuard(s.harness, s.time.now);
      // Ready 6.5 s into the retry: inside a deadline renewed at the retry
      // (4 s + 10 s), past the request's own (10 s).
      beforeReady(s.harness, () => s.time.advance(6_500));
      const { result, starts } = await records(() => s.start());

      expect(starts).toHaveLength(2);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-deadline");
      expect(starts[1]).toMatchObject({
        outcome: "failed",
        stage: "preview-start-deadline",
        lateReadyTimings: {
          processLaunchMs: expect.any(Number),
          portReadyMs: expect.any(Number),
          totalMs: expect.any(Number),
          viteReadyMs: expect.any(Number),
          workspaceMs: expect.any(Number),
        },
      });
      expect(starts[1]).not.toHaveProperty("timings");
      expect(result.recoveredFrom).toBeUndefined();
      // The hand-over named the retry current under the first claim's deadline.
      expect(real.record()).toMatchObject({
        attemptId: starts[1]!.attemptId,
        deadlineAt: t0 + 10_000,
      });
      expect(await real.statusOf(starts[1]!.attemptId as string)).toBe(
        "expired",
      );
    });

    it("a start of another previewId during A's pause neither supersedes A nor is touched by A's retry", async () => {
      const other = createSession("ready");
      let b = null as StartResult | null;
      let otherAfterB = null as ReturnType<typeof containerSnapshot> | null;
      const s = setup({
        failures: 1,
        guarded: false,
        onPause: async (ctx) => {
          b = await otherTab(ctx, async (_binding, id) =>
            sandboxPackAware(
              id === "preview-2" ? other.session : ctx.harness.session,
              { text: true },
            ),
          ).start(startInput("preview-2"));
          otherAfterB = containerSnapshot(other);
        },
      });
      const realA = withRealStartGuard(s.harness, s.time.now);
      const realB = withRealStartGuard(other, s.time.now);
      const { result: a, starts, retries } = await records(() => s.start());

      const bResult = b!;
      expect(bResult.ok).toBe(true);
      const bAttempt = bResult.attemptId!;

      // A's retry was sent and A recovered, as if B did not exist.
      expect(a.ok).toBe(true);
      if (!a.ok) return;
      expect(a.recoveredFrom).toMatchObject({ attempts: 2 });
      const aStarts = starts.filter((start) => start.previewId === "preview-1");
      expect(aStarts).toHaveLength(2);
      expect(retries[0]).toMatchObject({ outcome: "sent" });
      expect(realA.record()).toMatchObject({ attemptId: a.attemptId });

      // B's own record and container are its own.
      expect(realB.record()).toMatchObject({ attemptId: bAttempt });
      expect(await realB.statusOf(bAttempt)).toBe("current");
      expect(containerSnapshot(other)).toEqual(otherAfterB);
      expect(other.killed).toEqual([]);
      expect(other.destroyed).toBe(0);
    });

    it("a stop of another previewId during A's pause does not stop A", async () => {
      const other = createSession("ready");
      const s = setup({
        failures: 1,
        guarded: false,
        onPause: async (ctx) => {
          await otherTab(ctx, async (_binding, id) =>
            sandboxPackAware(
              id === "preview-2" ? other.session : ctx.harness.session,
              { text: true },
            ),
          ).stop("preview-2");
        },
      });
      const realA = withRealStartGuard(s.harness, s.time.now);
      const realB = withRealStartGuard(other, s.time.now);
      const { result: a, retries } = await records(() => s.start());

      expect(a.ok).toBe(true);
      expect(retries[0]).toMatchObject({ outcome: "sent" });
      expect(realA.record()).toMatchObject({ stopped: false });
      expect(realB.record()).toMatchObject({ stopped: true });
      expect(s.harness.destroyed).toBe(0);
      expect(other.destroyed).toBe(1);
    });

    /**
     * The other tab's Theme differs from A's in one file, and neither start
     * carries versions: the fence's "equal versions pass, the later write
     * wins" would let A's late layout replace B's. Only the current-start
     * record can stop it.
     */
    const THEME_B = THEME.map((file) =>
      file.path === "src/components/Hero.tsx"
        ? { ...file, content: file.content.replace("<h1>", '<h1 data-tab="b">') }
        : file,
    );

    /** What one clean start of `files` lays out, read from a fresh container. */
    const cleanStartOf = async (files: typeof THEME) => {
      const probe = createSession("ready");
      const result = await startWith(probe, { files });
      expect(result.ok).toBe(true);
      return {
        stagingWrites: probe.writePaths.filter((file) =>
          file.startsWith(PREVIEW_START_STAGING_PREFIX),
        ).length,
        sources: new Map(
          files.map((file) => [
            `/workspace/${file.path}`,
            probe.written.get(`/workspace/${file.path}`),
          ]),
        ),
      };
    };

    it.each([
      ["between two of its staging writes", "staging"],
      ["just before its fence", "fence"],
      ["just before its startProcess", "startProcess"],
    ] as const)(
      "B claims the same previewId while A's retry is %s: A stops before its next container step, writes nothing after B's claim, answers superseded, and the workspace holds B's bytes",
      async (_label, point) => {
        const cleanA = await cleanStartOf(THEME);
        const cleanB = await cleanStartOf(THEME_B);
        // There is a staging write after the first one, and a last one.
        expect(cleanA.stagingWrites).toBeGreaterThan(1);
        expect(cleanB.sources.get("/workspace/src/components/Hero.tsx")).toContain(
          'data-tab="b"',
        );

        let retrying = false;
        let claimed = false;
        let execs = 0;
        let b = null as StartResult | null;
        const s = setup({
          failures: 1,
          guarded: false,
          onPause: () => {
            retrying = true;
          },
        });
        const real = withRealStartGuard(s.harness, s.time.now);
        /**
         * Everything the container holds or was asked to do, so far, apart
         * from A's own staging: since the workspace-ownership decision
         * (user, 2026-11-24) a superseded attempt clears its own /tmp
         * staging, and only that, so that one removal is left out here and
         * checked on its own below.
         */
        const container = () => ({
          written: new Map(
            [...s.harness.written].filter(
              ([file]) => !file.startsWith(PREVIEW_START_STAGING_PREFIX),
            ),
          ),
          writes: s.harness.writePaths.length,
          deletes: s.harness.deletedPaths.length,
          mkdirs: s.mkdirCalls,
          execs,
          commands: s.harness.commands.length,
          exposed: s.harness.exposed.length,
          unexposed: s.harness.unexposed.length,
          sleepAfter: s.harness.sleepAfter.length,
          killed: s.harness.killed.length,
          destroyed: s.harness.destroyed,
        });
        let afterB = null as ReturnType<typeof container> | null;
        const claimByB = async () => {
          claimed = true;
          b = await otherTab(s).start({ ...startInput(), files: THEME_B });
          afterB = container();
        };

        const exec = s.harness.session.exec.bind(s.harness.session);
        const ownStagingRemovals: string[] = [];
        override(
          s.harness,
          "exec",
          async (...args: Parameters<PreviewServerSession["exec"]>) => {
            if (
              claimed &&
              String(args[0]).startsWith(`rm -rf ${PREVIEW_START_STAGING_PREFIX}`)
            ) {
              ownStagingRemovals.push(String(args[0]));
            } else {
              execs += 1;
            }
            return exec(...args);
          },
        );
        const writeFile = s.harness.session.writeFile.bind(s.harness.session);
        let retryStagingWrites = 0;
        override(
          s.harness,
          "writeFile",
          async (...args: Parameters<PreviewServerSession["writeFile"]>) => {
            await writeFile(...args);
            if (
              !retrying ||
              claimed ||
              !String(args[0]).startsWith(PREVIEW_START_STAGING_PREFIX)
            ) {
              return;
            }
            retryStagingWrites += 1;
            if (
              point === "fence" &&
              retryStagingWrites === cleanA.stagingWrites
            ) {
              await claimByB();
            }
          },
        );
        // Staging files travel several to a container step (a pack), so
        // "between two staging writes" is after the first such step of the
        // retry: the stand-in sees a pack as one write per file, and a claim
        // made from one of those would be inside A's step, not after it.
        (
          s.harness.session as { afterPackStep?: () => Promise<void> }
        ).afterPackStep = async () => {
          if (point === "staging" && retrying && !claimed) await claimByB();
        };
        const setSleepAfter = s.harness.session.setSleepAfter!.bind(
          s.harness.session,
        );
        // The last container step before the dev server is started (no
        // running server to replace, no content stamp for this runtime).
        override(s.harness, "setSleepAfter", async (value: string | number) => {
          await setSleepAfter(value);
          if (point === "startProcess" && retrying && !claimed) {
            await claimByB();
          }
        });

        const { result: a, starts } = await records(() => s.start());

        expect(claimed).toBe(true);
        const bResult = b!;
        expect(bResult.ok).toBe(true);
        const bAttempt = bResult.attemptId!;

        // A answers superseded: never ready, never recovered, no third try.
        expect(a.ok).toBe(false);
        if (a.ok) return;
        expect(a.stage).toBe("preview-start-superseded");
        expect(a.recoveredFrom).toBeUndefined();
        const aStarts = starts.filter((start) => start.attemptId !== bAttempt);
        expect(aStarts).toHaveLength(2);
        expect(a.retryOf).toBe(aStarts[0]!.attemptId);

        // Nothing at all reached the container from A after B's claim, but
        // the removal of its own staging.
        expect(container()).toEqual(afterB);
        expect(ownStagingRemovals).toHaveLength(point === "startProcess" ? 0 : 1);
        expect(
          [...s.harness.written.keys()].filter((file) =>
            file.startsWith(PREVIEW_START_STAGING_PREFIX),
          ),
        ).toEqual([]);
        // B's Theme files are laid out exactly as a clean start of B's.
        for (const [file, bytes] of cleanB.sources) {
          expect(s.harness.written.get(file)).toBe(bytes);
        }
        expect(real.record()).toMatchObject({
          attemptId: bAttempt,
          stopped: false,
        });
      },
    );

    /**
     * Two tabs, first attempts only: nothing fails and nothing is retried.
     * A claims and begins; B claims the same previewId, lays out THEME_B
     * and comes up; only then does A go on. Neither start carries versions,
     * so A's fence passes as "equal versions, the later write wins" and
     * lands after B's. The current-start record is the only thing that can
     * keep A's late layout out of the workspace B is serving.
     *
     * A is held inside one of its own container calls while B runs, so
     * every later step of A (fence, expose, lifecycle, dev server) comes
     * after B's ready answer: the snapshot taken there is "everything after
     * B's claim" for /workspace and for processes.
     *
     * Committed red (user, 11-24); green since the workspace-ownership
     * decision (user, 2026-11-24): B's claim is registered in the fence
     * ledger, so A's fence is refused under the lock and writes nothing,
     * and A's dev server launch is refused by the serve gate. `commands`
     * counts dev servers launched; a launch the gate refused is in
     * `gated`.
     */
    it.each([
      ["between two of its staging writes", "staging"],
      ["just before its fence", "fence"],
      ["just before its startProcess", "startProcess"],
    ] as const)(
      "first attempts only: B claims the same previewId while A is %s, B is ready first, and A's late completion changes nothing in the workspace B serves and answers superseded",
      async (_label, point) => {
        const cleanA = await cleanStartOf(THEME);
        const cleanB = await cleanStartOf(THEME_B);
        expect(cleanA.stagingWrites).toBeGreaterThan(1);
        // The one file the two Themes differ in, as each lays it out.
        const HERO_FILE = "/workspace/src/components/Hero.tsx";
        expect(cleanB.sources.get(HERO_FILE)).toContain('data-tab="b"');
        expect(cleanA.sources.get(HERO_FILE)).not.toBe(
          cleanB.sources.get(HERO_FILE),
        );

        let claimed = false;
        let b = null as StartResult | null;
        // No failures: neither start throws, neither is retried.
        const s = setup({ failures: 0, guarded: false });
        const real = withRealStartGuard(s.harness, s.time.now);
        /**
         * What B is serving: the workspace with its marker and manifest, and
         * the container's processes, address and lifecycle. Deliberately not
         * A's own /tmp files or its fence exec: a fix that refuses A inside
         * the fence still runs that exec (see the handoff note).
         */
        const container = () => ({
          workspace: new Map(
            [...s.harness.written].filter(
              ([file]) =>
                file.startsWith("/workspace/") ||
                file === THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH ||
                file === THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
            ),
          ),
          commands: s.harness.commands.length,
          exposed: s.harness.exposed.length,
          unexposed: s.harness.unexposed.length,
          sleepAfter: s.harness.sleepAfter.length,
          killed: s.harness.killed.length,
          destroyed: s.harness.destroyed,
        });
        let afterB = null as ReturnType<typeof container> | null;
        let writePathsAtB = 0;
        let deletedPathsAtB = 0;
        const claimByB = async () => {
          claimed = true;
          b = await otherTab(s).start({ ...startInput(), files: THEME_B });
          afterB = container();
          writePathsAtB = s.harness.writePaths.length;
          deletedPathsAtB = s.harness.deletedPaths.length;
        };

        const writeFile = s.harness.session.writeFile.bind(s.harness.session);
        let aStagingWrites = 0;
        override(
          s.harness,
          "writeFile",
          async (...args: Parameters<PreviewServerSession["writeFile"]>) => {
            await writeFile(...args);
            // Before B's claim, every call is A's.
            if (
              claimed ||
              !String(args[0]).startsWith(PREVIEW_START_STAGING_PREFIX)
            ) {
              return;
            }
            aStagingWrites += 1;
            if (
              (point === "staging" && aStagingWrites === 1) ||
              (point === "fence" && aStagingWrites === cleanA.stagingWrites)
            ) {
              await claimByB();
            }
          },
        );
        const setSleepAfter = s.harness.session.setSleepAfter!.bind(
          s.harness.session,
        );
        // A's last container step before its dev server (fresh container:
        // no running server to replace, no content stamp for this runtime).
        override(s.harness, "setSleepAfter", async (value: string | number) => {
          await setSleepAfter(value);
          if (point === "startProcess" && !claimed) await claimByB();
        });

        const { result: a, starts, retries } = await records(() => s.start());

        expect(claimed).toBe(true);
        const bResult = b!;
        expect(bResult.ok).toBe(true);
        const bAttempt = bResult.attemptId!;

        // First attempts only: one start line each, no retry at all.
        expect(retries).toEqual([]);
        const aStarts = starts.filter((start) => start.attemptId !== bAttempt);
        expect(aStarts).toHaveLength(1);
        expect(a.attemptId).toBe(aStarts[0]!.attemptId);
        expect(aStarts[0]!.retryOf).toBeUndefined();

        // A answers superseded: never ready, never recovered.
        expect(a.ok).toBe(false);
        if (a.ok) return;
        expect(a.stage).toBe("preview-start-superseded");
        expect(a.recoveredFrom).toBeUndefined();

        // A wrote and deleted nothing in /workspace after B's claim, and
        // started no process.
        expect(
          s.harness.writePaths
            .slice(writePathsAtB)
            .filter((file) => file.startsWith("/workspace/")),
        ).toEqual([]);
        expect(
          s.harness.deletedPaths
            .slice(deletedPathsAtB)
            .filter((file) => file.startsWith("/workspace/")),
        ).toEqual([]);
        expect(s.harness.commands.length).toBe(afterB!.commands);
        // A reached its launch only in the last case, and the gate refused it.
        expect(s.harness.gated).toHaveLength(point === "startProcess" ? 1 : 0);
        // What B serves is as B left it: workspace, marker, manifest,
        // processes, address, lifecycle.
        expect(container()).toEqual(afterB);
        // Every Theme file in /workspace holds exactly B's bytes.
        for (const [file, bytes] of cleanB.sources) {
          expect(s.harness.written.get(file)).toBe(bytes);
        }
        expect(real.record()).toMatchObject({
          attemptId: bAttempt,
          stopped: false,
        });
        expect(await real.statusOf(bAttempt)).toBe("current");
        expect(await real.statusOf(a.attemptId!)).toBe("superseded");
      },
    );

    /**
     * The must-test case (user, 2026-11-24): B has taken over — its claim
     * is registered in the fence ledger — but has not committed its files
     * yet, and A fails at that moment. A must not mark B's workspace dirty
     * and must write nothing under /workspace; B then commits and serves its
     * own bytes.
     *
     * A has laid out and committed its own Theme and launched its dev
     * server while it still owned the workspace. B is then held inside its
     * first staging write: its claim is in the ledger by then (registered
     * before its first workspace step), and none of its files are in
     * /workspace. A fails there; only after A has answered does B go on.
     */
    it.each([
      ["its dev server exits", "vite-exit"],
      ["one of its container steps throws", "step-throws"],
    ] as const)(
      "B has taken over in the ledger but not committed, and A fails then (%s): A marks nothing, writes nothing under /workspace, and B commits and serves its own bytes",
      async (_label, how) => {
        const cleanA = await cleanStartOf(THEME);
        const cleanB = await cleanStartOf(THEME_B);
        const HERO_FILE = "/workspace/src/components/Hero.tsx";
        const s = setup({ failures: 0, guarded: false });
        const real = withRealStartGuard(s.harness, s.time.now);

        let bStarted = false;
        let bHeld = false;
        let releaseB!: () => void;
        const bRelease = new Promise<void>((resolve) => {
          releaseB = resolve;
        });
        let bAtStaging!: () => void;
        const bStaging = new Promise<void>((resolve) => {
          bAtStaging = resolve;
        });
        let bStart = null as Promise<StartResult> | null;

        const writeFile = s.harness.session.writeFile.bind(s.harness.session);
        override(
          s.harness,
          "writeFile",
          async (...args: Parameters<PreviewServerSession["writeFile"]>) => {
            if (
              bStarted &&
              !bHeld &&
              String(args[0]).startsWith(PREVIEW_START_STAGING_PREFIX)
            ) {
              bHeld = true;
              bAtStaging();
              await bRelease;
            }
            return writeFile(...args);
          },
        );

        /** What is shared: /workspace (marker and manifest included), the ledger, processes. */
        const shared = () => ({
          workspace: new Map(
            [...s.harness.written].filter(([file]) =>
              file.startsWith("/workspace/"),
            ),
          ),
          workspaceWrites: workspaceWrites(s.harness).length,
          workspaceDeletes: s.harness.deletedPaths.filter((file) =>
            file.startsWith("/workspace/"),
          ).length,
          ledger: s.harness.written.get(PREVIEW_FENCE_LEDGER_PATH),
          killed: s.harness.killed.length,
        });
        let atFailure = null as ReturnType<typeof shared> | null;
        const takeOver = async () => {
          bStarted = true;
          bStart = otherTab(s).start({ ...startInput(), files: THEME_B });
          await bStaging;
          atFailure = shared();
        };

        if (how === "vite-exit") {
          const startProcess = s.harness.session.startProcess.bind(
            s.harness.session,
          );
          let launches = 0;
          override(
            s.harness,
            "startProcess",
            async (...args: Parameters<PreviewServerSession["startProcess"]>) => {
              const process = await startProcess(...args);
              if (++launches > 1) return process;
              return {
                ...process,
                waitForPort: async () => {
                  await takeOver();
                  throw new Error("Process exited before the port was ready.");
                },
              };
            },
          );
        } else {
          const setSleepAfter = s.harness.session.setSleepAfter!.bind(
            s.harness.session,
          );
          let calls = 0;
          override(s.harness, "setSleepAfter", async (value: string | number) => {
            if (++calls > 1) return setSleepAfter(value);
            await takeOver();
            throw new Error("setSleepAfter failed: the container did not answer");
          });
        }

        let afterA = null as ReturnType<typeof shared> | null;
        let b = null as StartResult | null;
        const { result: a, starts, retries } = await records(async () => {
          const answer = await s.start();
          afterA = shared();
          // Only now does B go on.
          releaseB();
          b = await bStart!;
          return answer;
        });

        expect(atFailure).not.toBeNull();
        const at = atFailure!;
        // A owned and committed the workspace before B took over.
        expect(at.workspace.get(HERO_FILE)).toBe(cleanA.sources.get(HERO_FILE));
        const aMarker = at.workspace.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH);
        expect(aMarker).toBeDefined();
        expect(isDirtyWorkspaceMarker(aMarker ?? null)).toBe(false);
        // B's claim is in the ledger, and none of B's files are in /workspace.
        expect(JSON.parse(at.ledger!).owner).toMatchObject({
          attemptId: (real.record() as { attemptId: string }).attemptId,
        });

        // A failed while B held the ledger: no dirty marker, nothing under
        // /workspace, no ledger change, and it stopped no process.
        expect(afterA).toEqual(at);

        // A answers superseded: never ready, never retried.
        expect(a.ok).toBe(false);
        if (a.ok) return;
        expect(a.stage).toBe("preview-start-superseded");
        expect(retries).toEqual([]);

        // B then committed and serves its own bytes.
        const bResult = b!;
        expect(bResult.ok).toBe(true);
        const bAttempt = bResult.attemptId!;
        const bLine = starts.find((start) => start.attemptId === bAttempt)!;
        expect(bLine.workspace).toMatchObject({ committed: true });
        for (const [file, bytes] of cleanB.sources) {
          expect(s.harness.written.get(file)).toBe(bytes);
        }
        const bMarker = s.harness.written.get(
          THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
        );
        expect(isDirtyWorkspaceMarker(bMarker ?? null)).toBe(false);
        expect(bMarker).not.toBe(aMarker);
        expect(real.record()).toMatchObject({ attemptId: bAttempt, stopped: false });
        expect(await real.statusOf(a.attemptId!)).toBe("superseded");
      },
    );

    /** Everything shared the container holds or runs, to show a refused start changed none of it. */
    const sharedState = (harness: Harness) => ({
      written: new Map(harness.written),
      links: new Map(harness.links),
      commands: harness.commands.length,
      killed: harness.killed.length,
      exposed: harness.exposed.length,
      unexposed: harness.unexposed.length,
      sleepAfter: harness.sleepAfter.length,
      destroyed: harness.destroyed,
    });

    /**
     * Durable Object outages (follow-up, user 2026-11-24: "DO unreachable:
     * refuse the new start, and keep the existing workspace and processes
     * untouched"). Two separate cases.
     */
    it("a brief Durable Object outage refuses the start in it, touches nothing, and the next start after it succeeds", async () => {
      const s = setup({ failures: 0, guarded: false });
      withRealStartGuard(s.harness, s.time.now);
      expect((await s.start()).ok).toBe(true);
      const before = sharedState(s.harness);

      const claim = (s.harness.session as unknown as Record<string, unknown>)
        .claimPreviewStart as (input: unknown) => Promise<{ seq: number }>;
      let down = true;
      override(s.harness, "claimPreviewStart", async (input: unknown) => {
        if (down) throw new Error("Durable Object unreachable");
        return claim(input);
      });
      const { result: during, starts } = await records(() => s.start());

      expect(during.ok).toBe(false);
      if (during.ok) return;
      expect(during.stage).toBe("preview-start-unconfirmed");
      expect(starts[0]!.guarded).toBe(false);
      // The workspace, its ledger, its link and its processes, as they were.
      expect(sharedState(s.harness)).toEqual(before);

      down = false;
      const after = await s.start();
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      // The workspace the outage left alone is still the committed one.
      expect(after.timings.workspaceReused).toBe(true);
    });

    it("a lost Durable Object record (numbers restart) is refused by the live container's higher owner, untouched, until the stop and rebuild recover", async () => {
      const s = setup({ failures: 0, guarded: false });
      const real = withRealStartGuard(s.harness, s.time.now);
      // The container's ledger reaches seq 3.
      for (let round = 0; round < 3; round += 1) {
        expect((await s.start()).ok).toBe(true);
      }
      const ledgerOwner = () =>
        JSON.parse(s.harness.written.get(PREVIEW_FENCE_LEDGER_PATH)!).owner as {
          seq: number;
        };
      expect(ledgerOwner().seq).toBe(3);

      // The Durable Object's storage is lost: its numbers start again at 1.
      real.forget();
      const before = sharedState(s.harness);
      for (const expectedSeq of [1, 2]) {
        const refused = await s.start();
        expect(refused.ok).toBe(false);
        if (refused.ok) return;
        // A lower number than the live container's owner: refused at its
        // registration, before any workspace step.
        expect(refused.stage).toBe("preview-start-superseded");
        expect(ledgerOwner().seq).toBe(3);
        expect(sharedState(s.harness)).toEqual(before);
        expect((real.record() as unknown as { seq: number }).seq).toBe(expectedSeq);
      }

      // The existing stop: the Durable Object takes a number, and the
      // container is destroyed (a replacement holds no ledger).
      const destroy = s.harness.session.destroy.bind(s.harness.session);
      override(s.harness, "destroy", async () => {
        await destroy();
        s.harness.written.clear();
        s.harness.links.clear();
      });
      await s.server.stop("preview-1");

      // The rebuild: laid out whole in the new container, and ready.
      const rebuilt = await s.start();
      expect(rebuilt.ok).toBe(true);
      if (!rebuilt.ok) return;
      expect(rebuilt.timings.workspaceReused).toBe(false);
      expect(ledgerOwner().seq).toBe(4);
    });

    /**
     * Read-back pairs (follow-up, user 2026-11-24: a dirty marker keeps the
     * disk read-back, but the read-back only decides HOW to update; it never
     * decides that a start may skip its fence, its ownership or its commit).
     */
    const HERO_PATH = "src/components/Hero.tsx";
    const HERO_ON_DISK = `/workspace/${HERO_PATH}`;
    /** One dev server the container lists as running. */
    const withListedVite = (harness: Harness) => {
      let running = true;
      override(harness, "listProcesses", async () =>
        running
          ? [
              {
                id: "already-running",
                command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
                status: "running",
              },
            ]
          : [],
      );
      const kill = harness.session.killProcess!.bind(harness.session);
      override(harness, "killProcess", async (id?: string) => {
        await kill(id);
        if (id === "already-running") running = false;
      });
    };
    /** A Code Save's incremental sync, as the server function sends it. */
    const syncFile = (harness: Harness, file: string, content: string) =>
      runFencedWriteInSandbox(harness.session as unknown as FenceSandbox, {
        op: "write",
        root: "/workspace",
        files: [{ path: file, content, fence: 2 }],
        marker: {
          path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
          content: "dirty:sync",
        },
      });
    const THEME_HERO_2 = THEME.map((file) =>
      file.path === HERO_PATH
        ? { ...file, content: file.content.replace("<h1>", "<h1 data-v=\"2\">") }
        : file,
    );

    it("after a normal incremental sync, the read-back finds the disk as planned: files and dev server are reused, and the commit is made", async () => {
      const s = setup({ failures: 0, guarded: false });
      withRealStartGuard(s.harness, s.time.now);
      expect((await s.start()).ok).toBe(true);
      withListedVite(s.harness);
      // The save's sync lays the saved Hero out exactly as a start would.
      const laid = (await cleanStartOf(THEME_HERO_2)).sources.get(HERO_ON_DISK)!;
      await syncFile(s.harness, HERO_PATH, laid);
      expect(
        isDirtyWorkspaceMarker(
          s.harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
        ),
      ).toBe(true);
      const writesBefore = workspaceWrites(s.harness).length;

      const { result, starts } = await records(() =>
        s.start({ files: THEME_HERO_2 }),
      );

      expect(result.ok).toBe(true);
      expect(starts[0]!.workspace).toMatchObject({
        previous: "dirty",
        update: "none",
        committed: true,
      });
      expect(
        (starts[0]!.workspace as { verification: { read: number } }).verification
          .read,
      ).toBeGreaterThan(0);
      expect((starts[0]!.vite as { action: string }).action).toBe("reused");
      expect(s.harness.killed).toEqual([]);
      // Only the manifest, then the marker: no Theme file rewritten.
      expect(workspaceWrites(s.harness).slice(writesBefore)).toEqual([
        THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
        THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      ]);
    });

    it.each([
      ["a half-written workspace", "half-written"],
      ["files the plan does not have", "leftover"],
      ["a read-back that fails", "read-back-fails"],
    ] as const)(
      "a dirty marker over %s forces a full rebuild and a dev server restart",
      async (_label, how) => {
        const s = setup({ failures: 0, guarded: false });
        withRealStartGuard(s.harness, s.time.now);
        expect((await s.start()).ok).toBe(true);
        withListedVite(s.harness);
        const LEFTOVER = "/workspace/src/components/Leftover.tsx";
        s.harness.written.set(
          THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
          "dirty:start-halfway",
        );
        if (how === "half-written") {
          // A start stopped mid-way: one file cut short, one not there yet.
          const hero = s.harness.written.get(HERO_ON_DISK)!;
          s.harness.written.set(HERO_ON_DISK, hero.slice(0, hero.length >> 1));
          s.harness.written.delete("/workspace/src/pages/index.tsx");
        } else if (how === "leftover") {
          s.harness.written.set(LEFTOVER, "export default () => null;\n");
        } else {
          // The read-back's own listing fails; the later prune listing works.
          const list = s.harness.session.listFiles!.bind(s.harness.session);
          let listings = 0;
          override(
            s.harness,
            "listFiles",
            async (...args: Parameters<NonNullable<PreviewServerSession["listFiles"]>>) => {
              if (++listings === 1) throw new Error("listing failed");
              return list(...args);
            },
          );
        }

        const { result, starts } = await records(() => s.start());

        expect(result.ok).toBe(true);
        expect(starts[0]!.workspace).toMatchObject({
          previous: "dirty",
          update: "full",
          committed: true,
        });
        if (how === "read-back-fails") {
          expect(
            (starts[0]!.workspace as { verification: unknown }).verification,
          ).toEqual({ failed: "unlistable" });
        }
        expect((starts[0]!.vite as { action: string }).action).toBe("restarted");
        expect(s.harness.killed).toEqual(["already-running"]);
        const clean = await cleanStartOf(THEME);
        for (const [file, bytes] of clean.sources) {
          expect(s.harness.written.get(file)).toBe(bytes);
        }
        expect(s.harness.written.has(LEFTOVER)).toBe(false);
      },
    );

    it("B takes over after A's read-back began: although A's read-back matches, A commits nothing, reuses no process and is not answered ready", async () => {
      const s = setup({ failures: 0, guarded: false });
      const real = withRealStartGuard(s.harness, s.time.now);
      expect((await s.start()).ok).toBe(true);
      withListedVite(s.harness);
      // What a sync leaves after writing what the plan already has: a dirty
      // marker over a disk that matches.
      s.harness.written.set(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH, "dirty:sync");

      let armed = true;
      let b = null as StartResult | null;
      let afterB = null as ReturnType<typeof sharedState> | null;
      const read = s.harness.session.readFile!.bind(s.harness.session);
      override(
        s.harness,
        "readFile",
        async (...args: Parameters<NonNullable<PreviewServerSession["readFile"]>>) => {
          // A's read-back reads its first planned file: B claims, lays out
          // (its own read-back finds the same disk) and is ready, first.
          if (armed && String(args[0]).startsWith("/workspace/src/")) {
            armed = false;
            b = await otherTab(s).start(startInput());
            afterB = sharedState(s.harness);
          }
          return read(...args);
        },
      );
      const { result: a, starts } = await records(() => s.start());

      const bResult = b!;
      expect(bResult.ok).toBe(true);
      const aLine = starts.find((start) => start.attemptId === a.attemptId)!;
      // A's read-back matched: it would have updated nothing...
      expect(aLine.workspace).toMatchObject({ previous: "dirty", update: "none" });
      // ...and still A commits nothing, reuses no process, is not ready.
      expect((aLine.workspace as { committed?: boolean }).committed).not.toBe(true);
      expect(aLine.vite).toBeNull();
      expect(a.ok).toBe(false);
      if (a.ok) return;
      expect(a.stage).toBe("preview-start-superseded");
      expect(sharedState(s.harness)).toEqual(afterB);
      expect(
        JSON.parse(s.harness.written.get(PREVIEW_FENCE_LEDGER_PATH)!).owner,
      ).toMatchObject({ attemptId: bResult.attemptId });
      expect(real.record()).toMatchObject({ attemptId: bResult.attemptId });
    });

    /**
     * The serve gate's gap (follow-up, user 2026-11-24): the gate releases
     * the fence lock before its shell execs the dev server, so B can take
     * over in between. Modelled here with the container's processes: the
     * gate's shell is listed as running from the moment it is started, a
     * kill ends it (and reports its exit), and only a shell still alive
     * after the gap execs its dev server. The real-container half of this
     * check (how the sandbox lists and stops that shell) is the lead's to
     * run in the container E2E.
     */
    it("B takes over in the gap between A's serve gate and its exec: B's dev server serves B's bytes, and A's cleanup kills nothing of B's", async () => {
      const cleanB = await cleanStartOf(THEME_B);
      const s = setup({ failures: 0, guarded: false });
      const real = withRealStartGuard(s.harness, s.time.now);
      type Proc = {
        id: string;
        command: string;
        running: boolean;
      };
      const procs: Proc[] = [];
      const exec = s.harness.session.exec.bind(s.harness.session);
      override(s.harness, "listProcesses", async () =>
        procs
          .filter((proc) => proc.running)
          .map((proc) => ({ id: proc.id, command: proc.command, status: "running" })),
      );
      override(s.harness, "killProcess", async (id?: string) => {
        s.harness.killed.push(id);
        const proc = procs.find((entry) => entry.id === id && entry.running);
        if (proc) {
          proc.running = false;
        }
      });
      const exited = (id: string) => ({
        id,
        waitForPort: async () => {
          throw new Error("Process exited before the port was ready.");
        },
      });
      let gap = null as (() => Promise<void>) | null;
      override(
        s.harness,
        "startProcess",
        async (command: string) => {
          // The shell exists, and is listed, from here on.
          const proc: Proc = {
            id: `proc-${procs.length + 1}`,
            command,
            running: true,
          };
          procs.push(proc);
          const gate = /^sh -c 'node (\S+) (\S+) && exec (.+)'$/.exec(command);
          if (gate) {
            const run = await exec(`node ${gate[1]} ${gate[2]}`);
            if (JSON.parse(run.stdout).ownership !== "owner") {
              proc.running = false;
              return exited(proc.id);
            }
            // The gate passed and released the lock; no exec yet.
            const inGap = gap;
            gap = null;
            if (inGap) await inGap();
          }
          if (!proc.running) return exited(proc.id);
          s.harness.commands.push(command);
          return {
            id: proc.id,
            waitForPort: async () => {
              if (!proc.running) {
                throw new Error("Process exited before the port was ready.");
              }
            },
          };
        },
      );
      let b = null as StartResult | null;
      gap = async () => {
        b = await otherTab(s).start({ ...startInput(), files: THEME_B });
      };

      const { result: a } = await records(() => s.start());

      const bResult = b!;
      expect(bResult.ok).toBe(true);
      if (!bResult.ok) return;
      // B found A's shell running, replaced it, and serves its own bytes.
      expect(bResult.processId).toBe("proc-2");
      expect(procs.filter((proc) => proc.running).map((proc) => proc.id)).toEqual([
        "proc-2",
      ]);
      expect(s.harness.commands).toEqual([procs[1]!.command]);
      for (const [file, bytes] of cleanB.sources) {
        expect(s.harness.written.get(file)).toBe(bytes);
      }
      // A: superseded, and its cleanup stopped nothing (only B's kill of A's shell).
      expect(a.ok).toBe(false);
      if (a.ok) return;
      expect(a.stage).toBe("preview-start-superseded");
      expect(s.harness.killed).toEqual(["proc-1"]);
      expect(real.record()).toMatchObject({ attemptId: bResult.attemptId });
    });

    /**
     * The toolchain link (follow-up fix, user 2026-11-24): the workspace's
     * node_modules symlink (rm + ln) is made inside the fence, so a start
     * that no longer owns the workspace never touches it. A registers, then
     * B claims, lays out and is ready before A's next step.
     */
    it("B owns the workspace: A's toolchain link step neither runs nor removes B's link", async () => {
      const s = setup({ failures: 0, guarded: false });
      withRealStartGuard(s.harness, s.time.now);
      const LINK = "/workspace/node_modules";
      const exec = s.harness.session.exec.bind(s.harness.session);
      let claims = 0;
      let bDone = false;
      let b = null as StartResult | null;
      let linkOpsAtB = 0;
      const linkCommandsAfterB: string[] = [];
      override(s.harness, "exec", async (command: string) => {
        if (bDone && command.includes(LINK)) linkCommandsAfterB.push(command);
        const op = parseFenceCommand(command, s.harness.written)?.request.op;
        const answer = await exec(command);
        if (op === "claim" && ++claims === 1) {
          b = await otherTab(s).start({ ...startInput(), files: THEME_B });
          bDone = true;
          linkOpsAtB = s.harness.linkOps.length;
        }
        return answer;
      });

      const { result: a } = await records(() => s.start());

      expect(b!.ok).toBe(true);
      expect(a.ok).toBe(false);
      if (a.ok) return;
      expect(a.stage).toBe("preview-start-superseded");
      // B's start linked the workspace, inside its fence.
      expect(linkOpsAtB).toBeGreaterThan(0);
      expect(s.harness.links.get(LINK)).toBe(`${START_TOOLCHAIN.root}/node_modules`);
      // A neither sent a link command nor had the fence link anything.
      expect(linkCommandsAfterB).toEqual([]);
      expect(s.harness.linkOps).toHaveLength(linkOpsAtB);
    });
  });

  /**
   * Review 2026-11-24, findings 1 and 6. The fail-closed marker is left
   * alone only when another start owns the workspace (superseded) or the
   * preview was stopped. A retry that ran out of time, or that cannot reach
   * the Durable Object, still owns it: dirty is the safe direction, so the
   * next start rebuilds instead of trusting what this one left. Since the
   * workspace-ownership decision (user, 2026-11-24) "still owns it" is the
   * fence ledger's answer, not the refusal's kind: these retries are the
   * ledger's registered owner, so their marker goes through.
   */
  describe("the fail-closed marker, and a Durable Object that cannot be reached", () => {
    /** The workspace marker, null when none was written. */
    const marker = (harness: Harness) =>
      harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null;

    /** The session's check, made to throw once `broken()` is true. */
    const breakCheck = (harness: Harness, broken: () => boolean) => {
      const session = harness.session as unknown as Record<string, unknown>;
      const check = session.checkPreviewStart as (input: {
        attemptId: string;
        next?: string;
      }) => Promise<string>;
      override(
        harness,
        "checkPreviewStart",
        async (input: { attemptId: string; next?: string }) => {
          if (broken()) throw new Error("Durable Object unreachable");
          return check(input);
        },
      );
    };

    it("a retry whose dev server times out at the request's deadline leaves the workspace marked untrusted", async () => {
      const s = setup({
        behaviour: "silent",
        failures: 1,
        server: { startDeadlineMs: 10_000, readyTimeoutMs: 50 },
      });
      // The retry's dev server never answers; by the time its wait ends,
      // the request's deadline has passed.
      beforeReady(s.harness, () => s.time.advance(10_000));
      const { result, starts } = await records(() => s.start());

      expect(starts).toHaveLength(2);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
      // The retry's fence committed its marker; the timeout must undo that.
      expect(isDirtyWorkspaceMarker(marker(s.harness))).toBe(true);
    });

    it("a retry whose dev server exits while the Durable Object cannot be reached leaves the workspace marked untrusted", async () => {
      let unreachable = false;
      const s = setup({ behaviour: "exit", failures: 1 });
      breakCheck(s.harness, () => unreachable);
      beforeReady(s.harness, () => {
        unreachable = true;
      });
      const { result, starts } = await records(() => s.start());

      expect(starts).toHaveLength(2);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errorMessage).toContain("PREVIEW_SERVER_EXITED");
      expect(isDirtyWorkspaceMarker(marker(s.harness))).toBe(true);
    });

    it("a retry stopped at a later step by its deadline leaves the workspace marked untrusted, and starts nothing", async () => {
      let retrying = false;
      const s = setup({
        failures: 1,
        server: { startDeadlineMs: 10_000 },
        onPause: () => {
          retrying = true;
        },
      });
      // Past the deadline once the retry has fenced and exposed its port:
      // its next step is refused by the deadline, not by another start.
      const exposePort = s.harness.session.exposePort.bind(s.harness.session);
      override(
        s.harness,
        "exposePort",
        async (...args: Parameters<PreviewServerSession["exposePort"]>) => {
          const exposed = await exposePort(...args);
          if (retrying) s.time.advance(10_000);
          return exposed;
        },
      );
      const { result, starts } = await records(() => s.start());

      expect(starts).toHaveLength(2);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-deadline");
      expect(starts[1]).not.toHaveProperty("lateReadyTimings");
      expect(s.harness.commands).toHaveLength(0);
      expect(isDirtyWorkspaceMarker(marker(s.harness))).toBe(true);
    });

    it("a check that throws before the retry sends no retry, and the first failure stands", async () => {
      const s = setup({ failures: 1 });
      breakCheck(s.harness, () => true);
      const { result, starts, retries } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-server-start");
      expect(result.errorMessage).toBe(INTERRUPTED_MKDIR);
      expect(result.recoveredFrom).toBeUndefined();
      expect(starts).toHaveLength(1);
      expect(retries).toEqual([
        expect.objectContaining({
          retryOf: starts[0]!.attemptId,
          outcome: "cancelled",
          reason: "unconfirmed",
        }),
      ]);
      expect(s.pauses).toEqual([500]);
      expect(s.mkdirCalls).toBe(1);
      expect(s.harness.commands).toHaveLength(0);
    });

    /**
     * Workspace ownership (user, 2026-11-24): a claim that cannot be made
     * leaves the start without a number to register, so its ownership can
     * never be proven and it writes nothing shared. It is refused before
     * any container step, logged guarded:false, and never retried. (Before
     * that decision it ran unguarded and answered ready.)
     */
    it.each([
      ["throws", "throws"],
      ["returns no number", "no-seq"],
    ] as const)(
      "a claim that %s answers preview-start-unconfirmed and touches no container: logged guarded:false, never retried",
      async (_label, how) => {
        const s = setup({ failures: 1 });
        let execs = 0;
        const exec = s.harness.session.exec.bind(s.harness.session);
        override(s.harness, "exec", async (command: string) => {
          execs += 1;
          return exec(command);
        });
        override(s.harness, "claimPreviewStart", async () => {
          if (how === "throws") throw new Error("Durable Object unreachable");
          return undefined;
        });
        const { result, starts, retries } = await records(() => s.start());

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.stage).toBe("preview-start-unconfirmed");
        expect(starts).toHaveLength(1);
        expect(starts[0]!.guarded).toBe(false);
        expect(starts[0]!.retry).toBeUndefined();
        expect(retries).toEqual([]);
        expect(s.pauses).toEqual([]);
        expect(s.guarded!.guard.checks).toEqual([]);
        // Nothing reached the container.
        expect(s.mkdirCalls).toBe(0);
        expect(execs).toBe(0);
        expect(s.harness.writePaths).toEqual([]);
        expect(s.harness.commands).toEqual([]);
      },
    );

    it("a first attempt whose success cannot be confirmed answers preview-start-unconfirmed, never ready", async () => {
      const s = setup();
      breakCheck(s.harness, () => true);
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-unconfirmed");
      expect(result.recoveredFrom).toBeUndefined();
      expect(starts).toHaveLength(1);
      expect(starts[0]!.outcome).toBe("failed");
      expect(s.harness.commands).toHaveLength(1);
    });
  });

  /**
   * Round 3, formal 1c (handoff/2026-11-24/r3-1c-second-start-attribution.md).
   * A start that fails with "Container failed to start" has lost its
   * connection with it. The SDK's next call opens a new connection, and
   * opening one starts the container (`startContainerForRPC`). The
   * fail-closed marker write after the failure was that call: it started a
   * second container that never got a workspace or a dev server, that
   * nobody adopted or stopped, and Morph's answer waited for it (~1.36 s).
   *
   * The fence ledger already refuses to trust a workspace without a proven
   * commit, and this request's own staging went with the container, so
   * after a container-start failure the request makes no container call at
   * all, and logs that it skipped them. Still never retried (user, 11-24).
   */
  describe("after the container failed to start", () => {
    const FAILED_TO_START =
      "SandboxError: Container failed to start: Container failed to start";
    /** Every session method that reaches the container (not the Durable Object's guard). */
    const CONTAINER_CALLS = [
      "mkdir",
      "writeFile",
      "readFile",
      "listFiles",
      "deleteFile",
      "startProcess",
      "exposePort",
      "unexposePort",
      "getExposedPorts",
      "listProcesses",
      "killProcess",
      "setSleepAfter",
      "exec",
      "destroy",
    ] as const;
    type ContainerCall = (typeof CONTAINER_CALLS)[number];

    /**
     * The SDK's control connection, modelled: a container call with no live
     * connection opens one, and opening one starts the container. The first
     * call `failsHere` matches finds the container gone: the start its new
     * connection makes fails with "Container failed to start", the
     * connection is destroyed, and any later call opens another one, which
     * starts a container again.
     */
    const withContainerStarts = (
      harness: Harness,
      failsHere: (name: ContainerCall, args: unknown[]) => boolean,
      /** What the failing call throws. */
      message: string = FAILED_TO_START,
    ) => {
      const counted = { starts: 0, afterFailure: [] as string[] };
      let live = false;
      let failed = false;
      const session = harness.session as unknown as Record<string, unknown>;
      for (const name of CONTAINER_CALLS) {
        const original = session[name];
        if (typeof original !== "function") continue;
        session[name] = async (...args: unknown[]) => {
          if (failed) {
            counted.afterFailure.push(name);
          } else if (failsHere(name, args)) {
            failed = true;
            live = false;
            counted.starts += 1;
            throw new Error(message);
          }
          if (!live) {
            counted.starts += 1;
            live = true;
          }
          return (original as (...a: unknown[]) => unknown).apply(
            harness.session,
            args,
          );
        };
      }
      return counted;
    };

    /** The fence run whose request is `op`, read from the request file it was given. */
    const fenceRun =
      (harness: Harness, op: string) =>
      (name: ContainerCall, args: unknown[]) => {
        if (name !== "exec") return false;
        const fenced = parseFenceCommand(String(args[0]), harness.written);
        return fenced?.request.op === op;
      };

    it.each([
      {
        name: "on its first container call, the claim's fence run (round 3's shape)",
        guarded: true,
        failsHere: () => () => true,
        starts: 1,
      },
      {
        name: "on its first container call, unguarded",
        guarded: false,
        failsHere: () => () => true,
        starts: 1,
      },
      {
        name: "while it was staging (its own staging went with the container)",
        guarded: true,
        failsHere: () => (name: ContainerCall) => name === "mkdir",
        starts: 2,
      },
      {
        name: "on the fence run that lays the workspace out",
        guarded: true,
        failsHere: (harness: Harness) => fenceRun(harness, "start"),
        starts: 2,
      },
    ])(
      "$name: no later container call starts a container, and the skip is logged with the attemptId",
      async ({ guarded, failsHere, starts: expectedStarts }) => {
        const s = setup({ guarded });
        const counted = withContainerStarts(s.harness, failsHere(s.harness));
        const { result, starts, retries, events } = await records(() =>
          s.start(),
        );

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.stage).toBe("preview-server-start");
        expect(result.errorMessage).toBe(FAILED_TO_START);
        // Not retried: "Container failed to start" stays off the allow-list.
        expect(starts).toHaveLength(1);
        expect(starts[0]!.retry).toBeUndefined();
        expect(retries).toEqual([]);
        expect(s.pauses).toEqual([]);
        // The known hazard: nothing after the failure reaches the container,
        // so the only container starts are the ones the start itself made.
        expect(counted.afterFailure).toEqual([]);
        expect(counted.starts).toBe(expectedStarts);
        expect(s.harness.commands).toEqual([]);
        // Observable, not swallowed: one line, for this attempt.
        expect(events("post-failure-container-call-skipped")).toEqual([
          expect.objectContaining({
            attemptId: starts[0]!.attemptId,
            previewId: "preview-1",
            reason: "container-failed-to-start",
          }),
        ]);
        expect(events("fail-closed-marker")).toEqual([]);
      },
    );

    it("another failure still marks the workspace untrusted, and logs the marker's result with the attemptId", async () => {
      // Pins the other side: only a container-start failure skips the call.
      const s = setup({ failures: 1, message: "EACCES: permission denied, mkdir" });
      const { result, starts, events } = await records(() => s.start());

      expect(result.ok).toBe(false);
      expect(starts).toHaveLength(1);
      expect(events("post-failure-container-call-skipped")).toEqual([]);
      expect(events("fail-closed-marker")).toEqual([
        expect.objectContaining({
          attemptId: starts[0]!.attemptId,
          previewId: "preview-1",
          result: "marked",
        }),
      ]);
      expect(
        isDirtyWorkspaceMarker(
          s.harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ??
            null,
        ),
      ).toBe(true);
    });

    /**
     * The platform's admission refusals (handoff/2026-11-24/
     * container-unavailable-classification.md). The SDK (0.12.7-0.12.14,
     * CONTAINER_UNAVAILABLE_SIGNATURES) keeps the platform's text verbatim
     * as the message of a ContainerUnavailableError; over Durable Object RPC
     * only the message arrives, with the class name folded in front. Same
     * hazard as "Container failed to start": the failed connection is
     * destroyed and the next call opens one that starts a container. Only
     * these two whole messages are covered (user, 2026-11-24), only to skip
     * the calls after them: they are never retried.
     */
    describe("the platform refused a container (two exact admission messages)", () => {
      const NO_INSTANCE =
        "there is no container instance that can be provided to this durable object";
      const MAX_INSTANCES =
        "maximum number of running container instances exceeded";
      const REFUSALS = [
        { label: "no instance, as the SDK keeps it", message: NO_INSTANCE },
        {
          label: "no instance, the class name in front",
          message: `ContainerUnavailableError: ${NO_INSTANCE}`,
        },
        { label: "too many instances, as the SDK keeps it", message: MAX_INSTANCES },
        {
          label: "too many instances, the class name in front, capitalised",
          message:
            "ContainerUnavailableError: Maximum number of running container instances exceeded",
        },
      ];
      const POINTS = [
        {
          point: "on its first container call, guarded",
          guarded: true,
          failsHere: (_harness: Harness) => () => true,
          starts: 1,
        },
        {
          point: "on its first container call, unguarded",
          guarded: false,
          failsHere: (_harness: Harness) => () => true,
          starts: 1,
        },
        {
          point: "while it was staging",
          guarded: true,
          failsHere: (_harness: Harness) => (name: ContainerCall) =>
            name === "mkdir",
          starts: 2,
        },
        {
          point: "on the fence run that lays the workspace out",
          guarded: true,
          failsHere: (harness: Harness) => fenceRun(harness, "start"),
          starts: 2,
        },
      ];

      it.each(
        REFUSALS.flatMap((refusal) =>
          POINTS.map((point) => ({ ...refusal, ...point })),
        ),
      )(
        "$label, $point: no later container call starts a container, it is not retried, and the skip is logged",
        async ({ message, guarded, failsHere, starts: expectedStarts }) => {
          const s = setup({ guarded });
          const counted = withContainerStarts(
            s.harness,
            failsHere(s.harness),
            message,
          );
          const { result, starts, retries, events } = await records(() =>
            s.start(),
          );

          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.stage).toBe("preview-server-start");
          expect(result.errorMessage).toBe(message);
          // Never retried (user, 2026-11-24): the allow-list is unchanged.
          expect(starts).toHaveLength(1);
          expect(starts[0]!.retry).toBeUndefined();
          expect(retries).toEqual([]);
          expect(s.pauses).toEqual([]);
          // No writeFile, exec or marker write after the refusal: each would
          // open a new connection, and that starts a container.
          expect(counted.afterFailure).toEqual([]);
          expect(counted.starts).toBe(expectedStarts);
          expect(s.harness.commands).toEqual([]);
          expect(events("post-failure-container-call-skipped")).toEqual([
            expect.objectContaining({
              attemptId: starts[0]!.attemptId,
              previewId: "preview-1",
              reason: "container-admission-refused",
              skipped: ["own-staging-clean-up", "fail-closed-marker"],
            }),
          ]);
          expect(events("fail-closed-marker")).toEqual([]);
        },
      );

      it.each([
        { label: "no instance", message: NO_INSTANCE },
        {
          label: "too many instances, the class name in front",
          message: `ContainerUnavailableError: ${MAX_INSTANCES}`,
        },
      ])(
        "$label, after its fence moved files but before it committed: nothing marks the workspace, and the next start does not reuse it",
        async ({ message }) => {
          const s = setup();
          expect((await s.start()).ok).toBe(true);
          const HERO_ON_DISK = "/workspace/src/components/Hero.tsx";
          const committedHero = s.harness.written.get(HERO_ON_DISK);
          const THEME_HERO_2 = THEME.map((file) =>
            file.path === "src/components/Hero.tsx"
              ? { ...file, content: file.content.replace("<h1>", '<h1 data-v="2">') }
              : file,
          );

          // The second start's fence is cut after it dirtied the marker and
          // moved its files, before its ledger write and its commit; the
          // container is then gone and the platform refuses a new one. The
          // harness keeps the disk, the worst case: a restarted container
          // would hold an empty /workspace.
          const exec = s.harness.session.exec!.bind(s.harness.session);
          const isStartFence = fenceRun(s.harness, "start");
          let cut = false;
          const set = s.harness.written.set.bind(s.harness.written);
          s.harness.written.set = (key: string, value: string) => {
            if (cut && key === PREVIEW_FENCE_LEDGER_PATH) {
              cut = false;
              throw new Error("the container went away inside the fence");
            }
            return set(key, value);
          };
          const counted = withContainerStarts(
            s.harness,
            (name, args) => {
              if (!isStartFence(name, args)) return false;
              // The fence runs synchronously up to the cut (the harness's
              // exec has no await before it), then the call is refused.
              cut = true;
              void exec(String(args[0])).catch(() => {});
              return true;
            },
            message,
          );

          const failed = await records(() => s.start({ files: THEME_HERO_2 }));
          expect(failed.result.ok).toBe(false);
          if (failed.result.ok) return;
          expect(failed.result.errorMessage).toBe(message);
          expect(counted.afterFailure).toEqual([]);
          expect(failed.events("fail-closed-marker")).toEqual([]);
          // What the refused attempt left, unfinished: its fence's own dirty
          // marker over a workspace it half updated.
          expect(
            isDirtyWorkspaceMarker(
              s.harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ??
                null,
            ),
          ).toBe(true);
          expect(s.harness.written.get(HERO_ON_DISK)).not.toBe(committedHero);

          // Capacity again: the next start of the committed Theme.
          const { result: next, starts } = await records(() => s.start());
          expect(next.ok).toBe(true);
          if (!next.ok) return;
          expect(next.timings.workspaceReused).toBe(false);
          expect(starts[0]!.workspace).toMatchObject({
            reused: false,
            previous: "dirty",
            committed: true,
          });
          expect((starts[0]!.workspace as { update?: string }).update).not.toBe(
            "none",
          );
          // Every Theme file is a clean start's bytes.
          const probe = createSession("ready");
          expect((await startWith(probe)).ok).toBe(true);
          for (const file of THEME) {
            const onDisk = `/workspace/${file.path}`;
            expect(s.harness.written.get(onDisk)).toBe(probe.written.get(onDisk));
          }
        },
      );

      it.each([
        [
          "the HTTP-path signature, deliberately not covered",
          "there is no container instance available at this time",
        ],
        [
          "the SDK's teardown message under the same code",
          "ContainerUnavailableError: The sandbox container was unavailable: the connection was torn down before it became reachable. Retry the operation.",
        ],
        [
          "the SDK's upgrade-budget message under the same code",
          "ContainerUnavailableError: Container was unavailable after exhausting upgrade retry budget (status 503)",
        ],
        [
          "a start timeout",
          "SANDBOX_START_TIMEOUT: the sandbox did not start within 90000 ms",
        ],
        ["the sentence inside another message", `Theme build said: ${NO_INSTANCE}`],
        ["the sentence with more after it", `${MAX_INSTANCES}; retry later`],
        ["another class name in front", `SandboxError: ${NO_INSTANCE}`],
      ])(
        "%s still marks the workspace untrusted and skips nothing",
        async (_name, message) => {
          const s = setup({ failures: 1, message });
          const { result, starts, retries, events } = await records(() =>
            s.start(),
          );

          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.errorMessage).toBe(message);
          expect(starts).toHaveLength(1);
          expect(retries).toEqual([]);
          expect(events("post-failure-container-call-skipped")).toEqual([]);
          expect(events("fail-closed-marker")).toEqual([
            expect.objectContaining({
              attemptId: starts[0]!.attemptId,
              result: "marked",
            }),
          ]);
          expect(
            isDirtyWorkspaceMarker(
              s.harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ??
                null,
            ),
          ).toBe(true);
        },
      );
    });
  });

  /**
   * Two-tab race, run 1 (2026-11-24): B took over the workspace while A's
   * freshly launched dev server was still booting, reused it, and answered
   * ready at once. B's frame got "Container is not listening to port 5173".
   * Reuse means the listed server serves, not that it exists.
   */
  describe("a start that reuses a dev server listed in the container", () => {
    type PortCheck = (
      port: number,
      options?: { path?: string },
    ) => Promise<void>;

    /**
     * The container lists the first start's dev server (proc-1) as
     * `status`; `getProcess` hands back its process with `waitForPort`, or
     * nothing when `handle` is "gone".
     */
    const withListedServer = (
      harness: Harness,
      status: "starting" | "running",
      handle: PortCheck | "gone",
    ) => {
      const asked: string[] = [];
      const launched = harness.commands[0]!;
      override(harness, "listProcesses", async () => [
        { id: "proc-1", command: launched, status },
      ]);
      override(harness, "getProcess", async (id: string) => {
        asked.push(id);
        return handle === "gone" ? null : { id, waitForPort: handle };
      });
      return asked;
    };

    it.each([
      { runtime: "the standalone preview", overrides: {} },
      { runtime: "a full Start preview", overrides: { previewRuntime: "start" as const } },
    ])(
      "$runtime: a server still starting is not answered ready until its port check passes, with the launch path's check, and the wait is recorded",
      async ({ overrides }) => {
        const s = setup();
        expect((await s.start(overrides)).ok).toBe(true);
        expect(s.harness.waitedPorts).toHaveLength(1);
        const waited: Array<{ port: number; path?: string }> = [];
        let open!: () => void;
        const portOpen = new Promise<void>((resolve) => {
          open = resolve;
        });
        let asked!: () => void;
        const portAsked = new Promise<void>((resolve) => {
          asked = resolve;
        });
        const getProcessIds = withListedServer(
          s.harness,
          "starting",
          async (port, options) => {
            waited.push({ port, path: options?.path });
            asked();
            await portOpen;
          },
        );

        let settled = false;
        const second = s.start(overrides).then((result) => {
          settled = true;
          return result;
        });
        await Promise.race([portAsked, second]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        // Still waiting on the listed server's port.
        expect(settled).toBe(false);
        open();
        const result = await second;

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        if (!result.ok) return;
        expect(result.processId).toBe("proc-1");
        expect(result.timings.reusedProcess).toBe(true);
        expect(result.timings.viteReadyMs).toBeGreaterThan(0);
        expect(result.readyMs).toBe(result.timings.viteReadyMs);
        expect(getProcessIds).toEqual(["proc-1"]);
        // The same port and probe path the launch path waited on.
        expect(waited).toEqual(s.harness.waitedPorts);
        expect(s.harness.commands).toHaveLength(1);
        expect(s.harness.killed).toEqual([]);
      },
    );

    it.each([
      {
        name: "its port check fails",
        handle: (async () => {
          throw new Error("Process exited before the port was ready.");
        }) as PortCheck,
        server: {},
        reason: "vite-exited",
        code: "PREVIEW_SERVER_EXITED:",
      },
      {
        name: "the container no longer has the process",
        handle: "gone" as const,
        server: {},
        reason: "vite-exited",
        code: "PREVIEW_SERVER_EXITED:",
      },
      {
        name: "its port check does not pass within the readiness limit",
        handle: (() => new Promise<void>(() => {})) as PortCheck,
        server: { readyTimeoutMs: 50 },
        reason: "vite-timeout",
        code: "PREVIEW_SERVER_TIMEOUT:",
      },
    ])(
      "$name: not answered ready, failed closed as a launch would be, and the listed server is neither killed nor launched again",
      async ({ handle, server, reason, code }) => {
        const s = setup({ server });
        expect((await s.start()).ok).toBe(true);
        withListedServer(s.harness, "starting", handle);
        const { result, starts } = await records(() => s.start());

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.stage).toBe("preview-server-start");
        expect(result.errorMessage.startsWith(code)).toBe(true);
        expect(starts).toHaveLength(1);
        expect(starts[0]!.failedClosed).toBe(reason);
        expect((starts[0]!.vite as { action: string }).action).toBe("reused");
        expect(
          isDirtyWorkspaceMarker(
            s.harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ??
              null,
          ),
        ).toBe(true);
        expect(s.harness.commands).toHaveLength(1);
        expect(s.harness.killed).toEqual([]);
      },
    );

    it("a newer start claims the preview while this one waits on the listed server: answered superseded, nothing killed or launched", async () => {
      const s = setup();
      expect((await s.start()).ok).toBe(true);
      const marker = s.harness.written.get(
        THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
      );
      withListedServer(s.harness, "starting", async () => {
        await s.guarded!.supersede();
      });
      const { result, starts } = await records(() => s.start());

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe("preview-start-superseded");
      expect(starts).toHaveLength(1);
      expect((starts[0]!.vite as { action: string }).action).toBe("reused");
      expect(s.harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH)).toBe(
        marker,
      );
      expect(s.harness.commands).toHaveLength(1);
      expect(s.harness.killed).toEqual([]);
    });

    it("a server running and serving is still reused: answered ready without a second launch", async () => {
      const s = setup();
      expect((await s.start()).ok).toBe(true);
      withListedServer(s.harness, "running", async () => {});
      const result = await s.start();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      if (!result.ok) return;
      expect(result.processId).toBe("proc-1");
      expect(result.timings.reusedProcess).toBe(true);
      expect(s.harness.commands).toHaveLength(1);
      expect(s.harness.killed).toEqual([]);
    });
  });
});

describe("the route manifest of a Start preview (design-route-manifest.md C1)", () => {
  const RECORD = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;
  const START_THEME = [
    {
      path: "morph.theme.json",
      content: JSON.stringify({
        entry: "src/routes/index.tsx",
        router: { framework: "tanstack-start" },
      }),
    },
    {
      path: "src/router.tsx",
      content: `import { createRouter } from "@tanstack/react-router";\nimport { routeTree } from "./routeTree.gen";\nexport function getRouter() { return createRouter({ routeTree }); }\n`,
    },
    {
      path: "src/routes/__root.tsx",
      content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
    },
    {
      path: "src/routes/index.tsx",
      content: `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({ component: () => <h1>Home</h1> });\n`,
    },
  ];
  /** A manifest for the route files as this start laid them out. */
  const manifestOf = (
    written: Map<string, string>,
    overrides: Record<string, unknown> = {},
  ) =>
    JSON.stringify({
      schema: "morph.route-manifest/1",
      framework: "tanstack-start",
      generator: {
        name: "@tanstack/router-generator",
        version: MANAGED_START_ROUTE_GENERATOR_VERSION,
      },
      config: MANAGED_START_ROUTE_CONFIG,
      inputDigest: routeManifestInputDigest({
        framework: "tanstack-start",
        generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
        config: MANAGED_START_ROUTE_CONFIG,
        files: [...written]
          .filter(([file]) => file.startsWith("/workspace/src/routes/"))
          .map(([file, content]) => ({
            path: file.slice("/workspace/".length),
            content,
          })),
      }),
      status: "ok",
      nodes: [
        {
          id: "__root__",
          fullPath: "/",
          filePath: "src/routes/__root.tsx",
          parentId: null,
          kind: "root",
          virtual: false,
        },
        {
          id: "/",
          fullPath: "/",
          filePath: "src/routes/index.tsx",
          parentId: "__root__",
          kind: "index",
          virtual: false,
        },
      ],
      pages: [{ path: "/", routeId: "/", dynamic: false }],
      ...overrides,
    });
  /** The container's disk answers for the record; everything else as before. */
  const recording = (
    harness: Harness,
    record: (written: Map<string, string>) => string | null,
    reading: {
      /** What the bounded read finds at the path instead of the record. */
      as?: "symlink" | "not-regular";
      /** Reads of the record through readFile, counted: there must be none. */
      reads?: { count: number };
      /** The read never answers. */
      stalled?: boolean;
      /** An answer made from the record's text: a broken or cut-off one. */
      answer?: (text: string) => { stdout: string; exitCode: number };
    } = {},
  ) => {
    const ownExec = harness.session.exec.bind(harness.session);
    (harness.session as { exec: unknown }).exec = async (command: string) => {
      if (command === routeRecordReadCommand(RECORD)) {
        if (reading.stalled) return new Promise(() => {});
        const answered = reading.as
          ? routeRecordKindAnswer(reading.as)
          : reading.answer
            ? reading.answer(record(harness.written) ?? "")
            : routeRecordAnswerFor(record(harness.written));
        return {
          success: answered.exitCode === 0,
          exitCode: answered.exitCode,
          stdout: answered.stdout,
          stderr: "",
        };
      }
      return ownExec(command);
    };
    const own = harness.session.readFile?.bind(harness.session);
    (harness.session as { readFile?: unknown }).readFile = (async (
      file: string,
      options: never,
    ) => {
      if (file === RECORD) {
        if (reading.reads) reading.reads.count += 1;
        throw new Error("the record is never read through readFile");
      }
      if (!own) throw new Error(`ENOENT: ${file}`);
      return own(file, options);
    }) as never;
    return harness;
  };
  const startPreview = (harness: Harness) =>
    startWith(harness, {
      files: START_THEME,
      entry: "src/routes/index.tsx",
      previewRuntime: "start",
      previewContent: { templates: {}, pages: {} } as never,
    });

  it("launches the Start dev server with the capture hook, and answers with the record judged against the files it laid out", async () => {
    const harness = recording(createSession("ready"), manifestOf);
    const result = await startPreview(harness);
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(harness.commands.at(-1)).toContain(
      "/vite --config /workspace/vite.config.ts",
    );
    expect(harness.envs.at(-1)).toEqual({
      NODE_ENV: "development",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
      NODE_OPTIONS: `--import=/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`,
    });
    expect(harness.written.has(`/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`)).toBe(
      true,
    );
    if (!result.ok) return;
    expect(result.routeManifest).toEqual({
      status: "ok",
      framework: "tanstack-start",
      inputDigest: JSON.parse(manifestOf(harness.written)).inputDigest,
      generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
      manifestJson: manifestOf(harness.written),
      pages: ["/"],
    });
  });

  // A Start Theme with its own vite.config and wrangler.jsonc
  // (tanstack-start-native-preview.ts, design section 2.5 e).
  const OWN_CONFIG_THEME = [
    ...START_THEME,
    {
      path: "vite.config.ts",
      content: `import { defineConfig } from "vite";\nexport default defineConfig({});\n`,
    },
    {
      path: "wrangler.jsonc",
      content: `{ "name": "own", "compatibility_date": "2025-09-02", "main": "@tanstack/react-start/server-entry" }\n`,
    },
  ];

  it("runs a Theme's own config through vite-dev with both module hooks composed, and still answers with its route manifest", async () => {
    const harness = recording(createSession("ready"), manifestOf);
    const result = await startWith(harness, {
      files: OWN_CONFIG_THEME,
      entry: "src/routes/index.tsx",
      previewRuntime: "start",
      previewContent: { templates: {}, pages: {} } as never,
      nativeStartBuild: true,
    });
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(harness.commands.at(-1)).toContain(
      `/vite --config ${NATIVE_PREVIEW_CONFIG_PATH} --host 0.0.0.0`,
    );
    expect(harness.commands.at(-1)).not.toContain("/workspace/vite.config.ts");
    expect(harness.cwds.at(-1)).toBe("/workspace");
    // Neither hook replaces the other.
    expect(harness.envs.at(-1)).toEqual({
      NODE_ENV: "development",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
      CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: NATIVE_PREVIEW_WRANGLER_PATH,
      NODE_OPTIONS: `--import=/workspace/${ROUTE_MANIFEST_HOOKS_PATH} ${NATIVE_PREVIEW_NODE_OPTIONS}`,
    });
    // The author's config as written; no generated one beside it.
    expect(harness.written.get("/workspace/vite.config.ts")).toBe(
      OWN_CONFIG_THEME.find((file) => file.path === "vite.config.ts")!.content,
    );
    expect(harness.written.has("/workspace/wrangler.json")).toBe(false);
    if (!result.ok) return;
    expect(result.routeManifest).toMatchObject({
      status: "ok",
      framework: "tanstack-start",
      pages: ["/"],
    });
  });

  it("refuses a Theme's own config while the native build is off, before anything is written or launched", async () => {
    const harness = recording(createSession("ready"), manifestOf);
    const result = await startWith(harness, {
      files: OWN_CONFIG_THEME,
      entry: "src/routes/index.tsx",
      previewRuntime: "start",
      previewContent: { templates: {}, pages: {} } as never,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe(NATIVE_PREVIEW_STAGE);
    expect(result.errorMessage).toMatch(
      /^NATIVE_START_BUILD_UNAVAILABLE: .*\(vite\.config\.ts, wrangler\.jsonc\)/,
    );
    expect(harness.commands).toEqual([]);
    expect(
      [...harness.written.keys()].filter((file) => file.startsWith("/workspace/src/")),
    ).toEqual([]);
  });

  it("starts all the same when the record is missing or refused, and says which", async () => {
    const missing = await startPreview(
      recording(createSession("ready"), () => null),
    );
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      expect(missing.routeManifest).toMatchObject({
        status: "refused",
        code: "ROUTE_MANIFEST_MISSING",
      });
    }
    const tampered = await startPreview(
      recording(createSession("ready"), (written) =>
        manifestOf(written, {
          nodes: [
            {
              id: "__root__",
              fullPath: "/",
              filePath: "src/router.tsx",
              parentId: null,
              kind: "root",
              virtual: false,
            },
          ],
          pages: [],
        }),
      ),
    );
    expect(tampered.ok).toBe(true);
    if (tampered.ok) {
      expect(tampered.routeManifest).toMatchObject({
        status: "refused",
        code: "ROUTE_MANIFEST_INVALID",
      });
    }
  });

  it("refuses a record over 256 KiB from a read that never takes more than one byte past it", async () => {
    const reads = { count: 0 };
    const result = await startPreview(
      // What `head -c` hands back of a larger file: the cap and one byte.
      recording(createSession("ready"), () => "x".repeat(256 * 1024 + 1), {
        reads,
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.routeManifest).toMatchObject({
        status: "refused",
        code: "ROUTE_MANIFEST_INVALID",
      });
    }
    expect(reads.count).toBe(0);
  });

  it("takes no cut-off, unmarked or failed answer for a record", async () => {
    for (const answer of [
      (text: string) => ({
        stdout: routeRecordTextAnswer(text).stdout.slice(0, -30),
        exitCode: 0,
      }),
      (text: string) => ({
        stdout: routeRecordTextAnswer(text).stdout,
        exitCode: 4,
      }),
      () => ({ stdout: "file\n\n", exitCode: 0 }),
      () => ({ stdout: "", exitCode: 0 }),
    ]) {
      const result = await startPreview(
        recording(createSession("ready"), manifestOf, { answer }),
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.routeManifest).toEqual({
          status: "unavailable",
          reason: "record-read-failed",
        });
      }
    }
  });

  it("refuses a symlink or a special file at the record's path by its own code, never as a missing record", async () => {
    for (const [as, code] of [
      ["symlink", "ROUTE_MANIFEST_RECORD_SYMLINK"],
      ["not-regular", "ROUTE_MANIFEST_RECORD_NOT_REGULAR"],
    ] as const) {
      const reads = { count: 0 };
      const result = await startPreview(
        recording(createSession("ready"), manifestOf, { as, reads }),
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.routeManifest).toMatchObject({ status: "refused", code });
      }
      expect(reads.count).toBe(0);
    }
  });

  it("does not wait on a read that stalls: the start answers, and the record is skipped by code", async () => {
    vi.useFakeTimers();
    try {
      const pending = startPreview(
        recording(createSession("ready"), manifestOf, { stalled: true }),
      );
      await vi.advanceTimersByTimeAsync(ROUTE_MANIFEST_READ_TIMEOUT_MS + 1);
      const result = await pending;
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.routeManifest).toEqual({
          status: "unavailable",
          reason: "record-read-timeout",
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("launches a client-only preview exactly as before: no hook, no record read", async () => {
    const harness = recording(createSession("ready"), () => {
      throw new Error("the record must not be read");
    });
    const result = await startWith(harness, {
      files: START_THEME,
      entry: "src/routes/index.tsx",
    });
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(harness.envs.at(-1)).toEqual({
      NODE_ENV: "development",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
    });
    if (result.ok) {
      expect(result.routeManifest).toEqual({
        status: "unavailable",
        reason: "client-preview",
      });
    }
  });

  /**
   * F3b: a page added to or deleted from a full Start preview that is
   * already serving. The files go through the same fenced start, the running
   * Vite is kept, and the start answers ready only once the generator's
   * record matches the plan and the server itself serves (or stops serving)
   * the page. Anything short of that is today's kill and relaunch.
   */
  describe("a page added or deleted while the Start preview is serving", () => {
    type Observed = { event: string; fields: Record<string, any> };
    const observe = () => {
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      return {
        events: (): Observed[] =>
          spy.mock.calls
            .map((call) => String(call[0]))
            .filter((line) => line.startsWith("[preview-observe] "))
            .map((line) => {
              const rest = line.slice("[preview-observe] ".length);
              const space = rest.indexOf(" ");
              return {
                event: rest.slice(0, space),
                fields: JSON.parse(rest.slice(space + 1)),
              };
            }),
        restore: () => spy.mockRestore(),
      };
    };
    const startsOf = (events: Observed[]) =>
      events
        .filter((entry) => entry.event === "start")
        .map((entry) => entry.fields);

    const routePage = (name: string) => ({
      path: `src/routes/${name}.tsx`,
      content: `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/${name}")({ component: () => <main>${name}</main> });\n`,
    });
    const ABOUT = routePage("about");
    const CONTACT = routePage("contact");
    const ABOUT_ON_DISK = "/workspace/src/routes/about.tsx";
    const markerOf = (file: string) => `data-morph-source-file="${file}"`;

    /** The record as the generator writes it: every flat page is a node. */
    const manifestWithPages = (written: Map<string, string>) => {
      const names = [...written.keys()]
        .flatMap((file) => {
          const name = /^\/workspace\/src\/routes\/([a-z0-9-]+)\.tsx$/.exec(
            file,
          )?.[1];
          return name && name !== "index" ? [name] : [];
        })
        .sort();
      return manifestOf(written, {
        nodes: [
          {
            id: "__root__",
            fullPath: "/",
            filePath: "src/routes/__root.tsx",
            parentId: null,
            kind: "root",
            virtual: false,
          },
          {
            id: "/",
            fullPath: "/",
            filePath: "src/routes/index.tsx",
            parentId: "__root__",
            kind: "index",
            virtual: false,
          },
          ...names.map((name) => ({
            id: `/${name}`,
            fullPath: `/${name}`,
            filePath: `src/routes/${name}.tsx`,
            parentId: "__root__",
            kind: "route",
            virtual: false,
          })),
        ],
        pages: [
          { path: "/", routeId: "/", dynamic: false },
          ...names.map((name) => ({
            path: `/${name}`,
            routeId: `/${name}`,
            dynamic: false,
          })),
        ],
      });
    };
    /** A Vite process the container already lists, until it is killed. */
    const serving = (
      harness: Harness,
      status: "running" | "starting" = "running",
      id = "already-running",
    ) => {
      let running = true;
      (harness.session as { listProcesses?: unknown }).listProcesses =
        async () =>
          running
            ? [
                {
                  id,
                  command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
                  status,
                },
              ]
            : [];
      const kill = harness.session.killProcess!.bind(harness.session);
      (
        harness.session as { killProcess: PreviewServerSession["killProcess"] }
      ).killProcess = async (asked) => {
        await kill(asked);
        if (asked === id) running = false;
      };
    };

    type Ssr = (route: {
      path: string;
      file: string;
      /** How many pages the start asked for together. */
      asked: number;
    }) => { status: number; has: boolean };
    /** The dev server's own answer for a page: served once its file is laid out. */
    const fromDisk =
      (harness: Harness): Ssr =>
      ({ file }) =>
        harness.written.has(`/workspace/${file}`)
          ? { status: 200, has: true }
          : { status: 404, has: false };
    /**
     * The container answers the start's own GETs of its pages; counted. Its
     * router agrees with what its pages show: a file on disk is mounted once
     * its page is a 200 with the marker, and a file that is gone has left
     * the router once its path answers 404. (What the router says when the
     * pages cannot tell is `answeringWithEvidence`, below.)
     */
    const answering = (harness: Harness, ssr: Ssr = fromDisk(harness)) => {
      const probes: Array<Array<{ path: string; marker: string }>> = [];
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        if (!command.includes("morph-route-probe")) return ownExec(command);
        const request = JSON.parse(
          Buffer.from(
            /'([A-Za-z0-9+/=]+)'$/.exec(command)![1]!,
            "base64",
          ).toString("utf8"),
        ) as {
          routes: Array<{ path: string; marker: string }>;
          evidence?: { items: Array<{ path: string; routeId: string }> };
        };
        probes.push(request.routes);
        const files = request.routes.map(
          (route) => /"([^"]+)"/.exec(route.marker)![1]!,
        );
        const answers = request.routes.map((route, index) => ({
          ...ssr({
            path: route.path,
            file: files[index]!,
            asked: request.routes.length,
          }),
          headersMs: 25.2,
          bodyMs: 2.8,
        }));
        const items = request.evidence?.items ?? [];
        const evidence =
          items.length === 0
            ? "nothing-asked"
            : JSON.stringify({
                v: 1,
                available: true,
                items: items.map((item, index) => {
                  const answer = answers[index]!;
                  const mounted = harness.written.has(`/workspace/${files[index]}`)
                    ? answer.status === 200 && answer.has
                    : answer.status !== 404;
                  return {
                    ...item,
                    inRouter: mounted,
                    matchedId: mounted ? item.routeId : null,
                    fuzzy: false,
                  };
                }),
              });
        return {
          success: true,
          exitCode: 0,
          stdout: `morph-route-probe ${JSON.stringify(answers)}\nmorph-route-evidence ${evidence}`,
          stderr: "",
        };
      };
      return probes;
    };

    const startPages = (
      harness: Harness,
      pages: Array<{ path: string; content: string }> = [],
      options: Record<string, unknown> = {},
      overrides: Record<string, unknown> = {},
    ) =>
      startWith(
        harness,
        {
          files: [...START_THEME, ...pages],
          entry: "src/routes/index.tsx",
          previewRuntime: "start",
          previewContent: { templates: {}, pages: {} } as never,
          ...overrides,
        },
        options as never,
      );
    /** A readiness check that gives up quickly. */
    const SHORT_GATE = { routeGateTimeoutMs: 150, routeGatePollMs: 5 };
    const until = async (condition: () => boolean) => {
      for (let turn = 0; turn < 400 && !condition(); turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(condition()).toBe(true);
    };

    it("lays an added page out through the fence and keeps Vite; a deleted page is pruned by name", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      const probes = answering(harness);
      await startPages(harness);
      serving(harness);
      const configBefore = harness.written.get("/workspace/vite.config.ts");

      const log = observe();
      const added = await startPages(harness, [ABOUT]);
      const addStart = startsOf(log.events()).at(-1)!;
      expect(added.ok, !added.ok ? added.errorMessage : "").toBe(true);
      expect(addStart.workspace.update).toBe("route-delta");
      expect(addStart.workspace.committed).toBe(true);
      expect(addStart.vite.action).toBe("reused");
      expect(addStart.routeGate).toMatchObject({ outcome: "passed" });
      expect(addStart.routeGate.waitedMs).toEqual(expect.any(Number));
      // The trace points of the add (absolute ms): files applied in the
      // container, the check's start and end, when the record first matched
      // and when the probe that passed began.
      const trace = addStart.routeGate;
      expect(trace.appliedAtMs).toEqual(expect.any(Number));
      expect(trace.startedAtMs).toBeGreaterThanOrEqual(trace.appliedAtMs);
      expect(trace.endedAtMs).toBe(trace.startedAtMs + trace.waitedMs);
      expect(trace.recordMs).toEqual(expect.any(Number));
      expect(trace.passingProbeStartMs).toBeGreaterThanOrEqual(trace.recordMs);
      expect(trace.passingProbeStartMs).toBeLessThanOrEqual(trace.waitedMs);
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toHaveLength(1);
      expect(harness.written.get(ABOUT_ON_DISK)).toContain("/about");
      expect(harness.written.get("/workspace/vite.config.ts")).toBe(
        configBefore,
      );
      // Only the page was staged and moved, not the whole workspace.
      expect(
        harness.writePaths.filter((file) => file === "/workspace/vite.config.ts"),
      ).toHaveLength(1);
      expect(probes.at(-1)).toEqual([
        { path: "/about", marker: markerOf("src/routes/about.tsx") },
      ]);
      if (added.ok) {
        expect(added.timings.reusedProcess).toBe(true);
        expect(added.routeManifest?.status).toBe("ok");
        expect(added.verifiedFixedPage).toEqual({ routePath: "/about", added: true });
      }

      const removed = await startPages(harness);
      const removeStart = startsOf(log.events()).at(-1)!;
      log.restore();
      expect(removed.ok, !removed.ok ? removed.errorMessage : "").toBe(true);
      expect(removeStart.workspace.update).toBe("route-delta");
      expect(removeStart.vite.action).toBe("reused");
      expect(removeStart.routeGate).toMatchObject({
        outcome: "passed",
        lastProbeTiming: { commandMs: expect.any(Number), headersMs: 25, bodyMs: 3 },
      });
      expect(harness.deletedPaths).toContain(ABOUT_ON_DISK);
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(false);
      if (removed.ok) {
        expect(removed.verifiedFixedPage).toEqual({ routePath: "/about", added: false });
      }
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toHaveLength(1);
    });

    it("cleans a failed route delta only after sibling writes settle", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness);
      serving(harness);

      const originalWrite = harness.session.writeFile.bind(harness.session);
      let recordSiblingStarted!: () => void;
      const siblingStarted = new Promise<void>((resolve) => {
        recordSiblingStarted = resolve;
      });
      let finishSibling!: () => void;
      const releaseSibling = new Promise<void>((resolve) => {
        finishSibling = resolve;
      });
      const ordering: string[] = [];
      let failedStaging = "";
      let rejectAbout = true;
      (
        harness.session as { writeFile: PreviewServerSession["writeFile"] }
      ).writeFile = async (file, content, options) => {
        if (rejectAbout && file.startsWith(PREVIEW_START_STAGING_PREFIX)) {
          if (file.endsWith("/src/routes/about.tsx")) {
            failedStaging = file.slice(0, -"/src/routes/about.tsx".length);
            await siblingStarted;
            ordering.push("rejection");
            throw new Error("route staging write failed");
          }
          if (file.endsWith("/src/routes/contact.tsx")) {
            recordSiblingStarted();
            await releaseSibling;
            ordering.push("sibling write");
          }
        }
        return originalWrite(file, content, options);
      };
      const originalExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: PreviewServerSession["exec"] }).exec =
        async (command) => {
          if (failedStaging && command === `rm -rf ${failedStaging}`) {
            ordering.push("cleanup");
          }
          return originalExec(command);
        };

      const start = startPages(harness, [ABOUT, CONTACT]);
      await siblingStarted;
      // Let the failed write propagate while its sibling is still pending.
      await new Promise<void>((resolve) => setImmediate(resolve));
      finishSibling();
      const failed = await start;
      expect(failed.ok).toBe(false);
      expect(ordering).toEqual(["rejection", "sibling write", "cleanup"]);
      expect(
        [...harness.written.keys()].filter((path) =>
          path.startsWith(`${failedStaging}/`),
        ),
      ).toEqual([]);
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(false);

      rejectAbout = false;
      const next = await startPages(harness, [ABOUT]);
      expect(next.ok).toBe(true);
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(true);
      expect(harness.written.has("/workspace/src/routes/contact.tsx")).toBe(false);
    });

    it("restarts Vite itself when the route record does not match the new plan in time", async () => {
      // The generator never runs again: the record stays the first plan's.
      let frozen: string | null = null;
      const harness = recording(
        createSession("ready"),
        (written) => frozen ?? manifestWithPages(written),
      );
      const probes = answering(harness);
      await startPages(harness);
      frozen = manifestWithPages(harness.written);
      serving(harness);

      const log = observe();
      const result = await startPages(harness, [ABOUT], SHORT_GATE);
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(start.workspace.update).toBe("route-delta");
      expect(start.vite.action).toBe("restarted-after-gate");
      expect(start.routeGate).toMatchObject({ outcome: "timeout" });
      expect(harness.killed).toEqual(["already-running"]);
      expect(harness.commands).toHaveLength(2);
      // The page is asked for only once the record matches.
      expect(probes).toEqual([]);
      expect(result.ok && result.timings.reusedProcess).toBe(false);
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(true);
    });

    it("restarts Vite itself when the server never serves the new page in time", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      const probes = answering(harness, () => ({ status: 404, has: false }));
      await startPages(harness);
      serving(harness);

      const log = observe();
      const result = await startPages(harness, [ABOUT], SHORT_GATE);
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(start.vite.action).toBe("restarted-after-gate");
      expect(start.routeGate).toMatchObject({ outcome: "timeout" });
      expect(probes.length).toBeGreaterThan(0);
      expect(harness.killed).toEqual(["already-running"]);
      expect(harness.commands).toHaveLength(2);
    });

    it("answers a delete only once the page is gone without a server error", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      // What the spike saw: the page, then a 500, then 404.
      const answers = [
        { status: 200, has: true },
        { status: 500, has: false },
        { status: 404, has: false },
      ];
      const probes = answering(harness, () =>
        answers.length > 1 ? answers.shift()! : answers[0]!,
      );
      await startPages(harness, [ABOUT]);
      serving(harness);

      const log = observe();
      const result = await startPages(harness, [], {
        routeGateTimeoutMs: 2_000,
        routeGatePollMs: 5,
      });
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(start.workspace.update).toBe("route-delta");
      expect(start.vite.action).toBe("reused");
      expect(probes).toHaveLength(3);
      expect(harness.killed).toEqual([]);
    });

    it("applies nothing when the marker changed before the lock, and takes the full path", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness);
      serving(harness);
      // Another writer marks the workspace after this start read the marker
      // and before its fenced step runs.
      const ownExec = harness.session.exec.bind(harness.session);
      const fencedStarts: Array<{
        request: {
          marker: { requireExpected?: boolean };
          files: string[];
          inlineFiles?: Array<{ path: string }>;
        };
        pageOnDiskAfter: boolean;
      }> = [];
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        const request = parseFenceCommand(command, harness.written)?.request as
          | {
              op?: string;
              marker: { requireExpected?: boolean };
              files: string[];
              inlineFiles?: Array<{ path: string }>;
            }
          | undefined;
        if (request?.op !== "start") return ownExec(command);
        if (fencedStarts.length === 0) {
          harness.written.set(
            THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
            "dirty:sync-in-between",
          );
        }
        const answered = await ownExec(command);
        fencedStarts.push({
          request,
          pageOnDiskAfter: harness.written.has(ABOUT_ON_DISK),
        });
        return answered;
      };

      const log = observe();
      const result = await startPages(harness, [ABOUT]);
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(fencedStarts).toHaveLength(2);
      // The delta required the marker it read, and laid nothing out.
      expect(fencedStarts[0]!.request.marker.requireExpected).toBe(true);
      expect([
        ...fencedStarts[0]!.request.files,
        ...(fencedStarts[0]!.request.inlineFiles ?? []).map((f) => f.path),
      ]).toContain("src/routes/about.tsx");
      expect(fencedStarts[0]!.pageOnDiskAfter).toBe(false);
      // Then the whole workspace, and a new Vite, as before.
      expect(fencedStarts[1]!.request.marker.requireExpected).toBeUndefined();
      expect(fencedStarts[1]!.request.files).toContain("vite.config.ts");
      expect(start.workspace.update).toBe("full");
      expect(start.routeGate).toMatchObject({ outcome: "marker-mismatch" });
      expect(start.vite.action).toBe("restarted");
      expect(harness.killed).toEqual(["already-running"]);
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(true);
    });

    it("makes a second start of the same plan wait for the first one's check: one apply, one process", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      let served = false;
      const probes = answering(harness, (route) =>
        served ? fromDisk(harness)(route) : { status: 404, has: false },
      );
      await startPages(harness);
      serving(harness);
      const gate = { routeGateTimeoutMs: 5_000, routeGatePollMs: 5 };

      const log = observe();
      const first = startPages(harness, [ABOUT], gate);
      await until(() => probes.length > 0);
      let secondAnswered = false;
      const second = startPages(harness, [ABOUT], gate).then((result) => {
        secondAnswered = true;
        return result;
      });
      // The marker already names the plan, but the server does not serve it.
      const probesWhenSecondArrived = probes.length;
      await until(() => probes.length > probesWhenSecondArrived + 4);
      expect(secondAnswered).toBe(false);

      served = true;
      const [a, b] = await Promise.all([first, second]);
      const starts = startsOf(log.events());
      log.restore();

      expect(a.ok, !a.ok ? a.errorMessage : "").toBe(true);
      expect(b.ok, !b.ok ? b.errorMessage : "").toBe(true);
      const bStart = starts.find((start) => start.attemptId === b.attemptId)!;
      expect(bStart.workspace.update).toBe("none");
      expect(bStart.vite.action).toBe("reused");
      expect(bStart.routeGate).toMatchObject({ outcome: "passed", waited: true });
      // Laid out once, and still the one process.
      expect(
        harness.writePaths.filter((file) => file === ABOUT_ON_DISK),
      ).toHaveLength(1);
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toHaveLength(1);

      // Passed: a later start of the same plan asks nothing more.
      const asked = probes.length;
      const third = await startPages(harness, [ABOUT], gate);
      expect(third.ok).toBe(true);
      expect(probes).toHaveLength(asked);
    });

    it("joins the same plan when another start committed it between this one's read and its lock: one apply, no restart", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      let served = false;
      const probes = answering(harness, (route) =>
        served ? fromDisk(harness)(route) : { status: 404, has: false },
      );
      await startPages(harness);
      serving(harness);
      const gate = { routeGateTimeoutMs: 5_000, routeGatePollMs: 5 };

      // The first fenced start to arrive (B's) is held at the container's
      // door: B has read the marker, and has not taken the lock.
      const ownExec = harness.session.exec.bind(harness.session);
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fencedStarts: Array<{ requireExpected: boolean; files: string[] }> =
        [];
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        const request = parseFenceCommand(command, harness.written)?.request as
          | {
              op?: string;
              marker: { requireExpected?: boolean };
              files: string[];
            }
          | undefined;
        if (request?.op !== "start") return ownExec(command);
        fencedStarts.push({
          requireExpected: request.marker.requireExpected === true,
          files: request.files,
        });
        if (fencedStarts.length === 1) await held;
        return ownExec(command);
      };

      const log = observe();
      let bAnswered = false;
      const b = startPages(harness, [ABOUT], gate).then((result) => {
        bAnswered = true;
        return result;
      });
      await until(() => fencedStarts.length === 1);
      // A, the same plan: it commits, and is still checking the server.
      const a = startPages(harness, [ABOUT], gate);
      await until(() => probes.length > 0);
      const configWrites = () =>
        harness.writePaths.filter(
          (file) => file === "/workspace/vite.config.ts",
        ).length;
      const configWritesBefore = configWrites();

      release();
      // B waits on A's check instead of laying the workspace out again.
      const probesWhenReleased = probes.length;
      await until(() => probes.length > probesWhenReleased + 4);
      expect(bAnswered).toBe(false);

      served = true;
      const [first, second] = await Promise.all([a, b]);
      const starts = startsOf(log.events());
      log.restore();

      expect(first.ok, !first.ok ? first.errorMessage : "").toBe(true);
      expect(second.ok, !second.ok ? second.errorMessage : "").toBe(true);
      // B's delta was refused whole, and nothing followed it.
      expect(fencedStarts).toHaveLength(2);
      expect(fencedStarts.every((start) => start.requireExpected)).toBe(true);
      const bStart = starts.find(
        (start) => start.attemptId === second.attemptId,
      )!;
      expect(bStart.workspace.update).toBe("none");
      expect(bStart.vite.action).toBe("reused");
      expect(bStart.routeGate).toMatchObject({ outcome: "passed", waited: true });
      expect(second.ok && second.timings.reusedProcess).toBe(true);
      expect(
        starts.find((start) => start.attemptId === first.attemptId)!.vite
          .action,
      ).toBe("reused");
      // A's files stand as it laid them out, under the one process.
      expect(
        harness.writePaths.filter((file) => file === ABOUT_ON_DISK),
      ).toHaveLength(1);
      expect(configWrites()).toBe(configWritesBefore);
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toHaveLength(1);
    });

    it("gives the server it starts after a failed check only what is left of the ready limit", async () => {
      // The record never matches (the check times out), and the server
      // started in its place never answers.
      let frozen: string | null = null;
      const harness = recording(
        createSession("ready"),
        (written) => frozen ?? manifestWithPages(written),
      );
      answering(harness);
      await startPages(harness);
      frozen = manifestWithPages(harness.written);
      serving(harness);
      const ownStart = harness.session.startProcess.bind(harness.session);
      (harness.session as { startProcess: unknown }).startProcess = async (
        ...args: Parameters<PreviewServerSession["startProcess"]>
      ) => ({
        ...(await ownStart(...args)),
        waitForPort: () => new Promise<void>(() => {}),
      });

      const log = observe();
      const startedAt = Date.now();
      const result = await startPages(harness, [ABOUT], {
        routeGateTimeoutMs: 300,
        routeGatePollMs: 5,
        readyTimeoutMs: 900,
      });
      const elapsedMs = Date.now() - startedAt;
      const start = startsOf(log.events()).find(
        (entry) => entry.vite?.action === "restarted-after-gate",
      )!;
      log.restore();

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
      }
      expect(start.routeGate).toMatchObject({ outcome: "timeout" });
      expect(start.routeGate.waitedMs).toBeGreaterThanOrEqual(250);
      // The check's time came out of the wait for the new server.
      expect(start.vite.readyWaitMs).toBe(900 - start.routeGate.waitedMs);
      expect(elapsedMs).toBeLessThan(900 + 250);
    });

    it("lets a superseded start leave without restarting; the newer start's files and process stay", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      // The first start asks for its page alone and is never served it.
      // The newer start asks for that page too, with its own (the first
      // one's check was still owed), and is served both.
      const probes = answering(harness, (route) =>
        route.asked === 1
          ? { status: 404, has: false }
          : fromDisk(harness)(route),
      );
      const stored = new Map<string, unknown>();
      const storage = {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => {
          stored.set(key, value);
        },
      };
      const session = harness.session as unknown as Record<string, unknown>;
      session.claimPreviewStart = (input: {
        attemptId: string;
        deadlineAt: number;
      }) => claimPreviewStartAttempt(storage, input);
      session.checkPreviewStart = (input: {
        attemptId: string;
        next?: string;
      }) => checkPreviewStartAttempt(storage, input, Date.now());
      session.endPreviewStarts = () => endPreviewStartAttempts(storage);
      await startPages(harness);
      serving(harness);

      const log = observe();
      const first = startPages(harness, [ABOUT], {
        routeGateTimeoutMs: 400,
        routeGatePollMs: 5,
      });
      await until(() => probes.length > 0);
      const newer = await startPages(harness, [ABOUT, CONTACT], {
        routeGateTimeoutMs: 5_000,
        routeGatePollMs: 5,
      });
      const older = await first;
      const starts = startsOf(log.events());
      log.restore();

      expect(newer.ok, !newer.ok ? newer.errorMessage : "").toBe(true);
      expect(
        starts.find((start) => start.attemptId === newer.attemptId)!.vite
          .action,
      ).toBe("reused");
      expect(probes.at(-1)!.map((route) => route.path).sort()).toEqual([
        "/about",
        "/contact",
      ]);
      expect(older.ok).toBe(false);
      if (!older.ok) expect(older.stage).toBe("preview-start-superseded");
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toHaveLength(1);
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(true);
      expect(harness.written.has("/workspace/src/routes/contact.tsx")).toBe(
        true,
      );
    });

    it("still restarts a client-only preview that gained a page", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      const probes = answering(harness);
      const clientOnly = { previewRuntime: undefined };
      await startPages(harness, [], {}, clientOnly);
      serving(harness);

      const log = observe();
      const result = await startPages(harness, [ABOUT], {}, clientOnly);
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(start.workspace.update).toBe("full");
      expect(start.vite.action).toBe("restarted");
      expect(start.routeGate ?? null).toBeNull();
      expect(probes).toEqual([]);
    });

    // The running Start handler's own router says whether it serves the
    // plan (handoff/2026-12-08/route-match-evidence-gate-design.md, as
    // corrected by codex-routematch-answer.md): the route's id is in the
    // router and the page's path matches that id. Status codes say neither.
    describe("with the running router's own evidence", () => {
      type Asked = { path: string; routeId: string };
      type Router = (
        asked: Asked,
      ) => { inRouter: boolean; matchedId: string | null; fuzzy?: boolean } | null;
      /**
       * The container answers the pages as `ssr` says and, when asked for
       * evidence, as `router` says: null is a request that failed this
       * time; `"no-key"` is a container with no key file to ask with.
       */
      const answeringWithEvidence = (
        harness: Harness,
        ssr: Ssr,
        router: Router | "no-key",
      ) => {
        const asked: Array<{
          tokenPath: string;
          probePath: string;
          queryHeader: string;
          nonceHeader: string;
          macHeader: string;
          items: Asked[];
        } | null> = [];
        const ownExec = harness.session.exec.bind(harness.session);
        (harness.session as { exec: unknown }).exec = async (command: string) => {
          if (!command.includes("morph-route-probe")) return ownExec(command);
          const request = JSON.parse(
            Buffer.from(
              /'([A-Za-z0-9+/=]+)'$/.exec(command)![1]!,
              "base64",
            ).toString("utf8"),
          ) as {
            routes: Array<{ path: string; marker: string }>;
            evidence?: {
              tokenPath: string;
              probePath: string;
              queryHeader: string;
              nonceHeader: string;
              macHeader: string;
              items: Asked[];
            };
          };
          asked.push(request.evidence ?? null);
          const pages = request.routes.map((route) => ({
            ...ssr({
              path: route.path,
              file: /"([^"]+)"/.exec(route.marker)![1]!,
              asked: request.routes.length,
            }),
            headersMs: 25.2,
            bodyMs: 2.8,
          }));
          const items =
            router === "no-key"
              ? undefined
              : request.evidence?.items.map((item) => router(item));
          const evidence =
            router === "no-key"
              ? "no-key"
              : !items || items.length === 0
                ? "nothing-asked"
                : items.some((item) => item === null)
                  ? "request-failed"
                  : JSON.stringify({
                  v: 1,
                  available: true,
                  items: request.evidence!.items.map((item, index) => ({
                    ...item,
                    fuzzy: false,
                    ...items[index]!,
                  })),
                });
          return {
            success: true,
            exitCode: 0,
            stdout: `morph-route-probe ${JSON.stringify(pages)}\nmorph-route-evidence ${evidence}`,
            stderr: "",
          };
        };
        return asked;
      };
      const LONG_GATE = { routeGateTimeoutMs: 2_000, routeGatePollMs: 5 };
      const mounted: Router = (asked) => ({
        inRouter: true,
        matchedId: asked.routeId,
      });

      it("passes the add of a page whose SSR never carries its marker, on the first probe that is already 200", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        // `ssr: false`: the server renders the pending fallback, so the HTML
        // is a 200 without the marker from the first request on.
        const asked = answeringWithEvidence(
          harness,
          () => ({ status: 200, has: false }),
          mounted,
        );
        await startPages(harness);
        serving(harness);

        const log = observe();
        const result = await startPages(harness, [ABOUT], LONG_GATE);
        const start = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        expect(start.workspace.update).toBe("route-delta");
        expect(start.routeGate).toMatchObject({
          outcome: "passed",
          probes: 1,
          evidence: "router",
        });
        expect(start.vite.action).toBe("reused");
        expect(harness.killed).toEqual([]);
        // Asked of the page's own path, for the id the record gives its file,
        // with the token read from outside the workspace and sent nowhere:
        // the probe names a header for its nonce and one for the MAC.
        expect(asked).toEqual([
          {
            tokenPath: "/tmp/morph-preview-route-evidence/%2Fworkspace.token",
            probePath: "/_morph/route-evidence",
            queryHeader: "x-morph-route-evidence",
            nonceHeader: "x-morph-route-evidence-nonce",
            macHeader: "x-morph-route-evidence-mac",
            items: [{ path: "/about", routeId: "/about" }],
          },
        ]);
      });

      it("does not pass an add because an old splat's answer went from 404 to 200", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        // The unchanged tree: `/$` throws notFound(), then renders.
        const answers = [
          { status: 404, has: false },
          { status: 200, has: false },
        ];
        answeringWithEvidence(
          harness,
          () => (answers.length > 1 ? answers.shift()! : answers[0]!),
          () => ({ inRouter: false, matchedId: "/$" }),
        );
        await startPages(harness);
        serving(harness);

        const log = observe();
        const result = await startPages(harness, [ABOUT], SHORT_GATE);
        const start = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        expect(start.routeGate).toMatchObject({
          outcome: "timeout",
          evidence: "router",
        });
        expect(start.routeGate.probes).toBeGreaterThan(1);
        expect(start.vite.action).toBe("restarted-after-gate");
        expect(harness.killed).toEqual(["already-running"]);
      });

      it("does not pass an add the page's marker vouches for while the router does not hold the route", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        answeringWithEvidence(
          harness,
          () => ({ status: 200, has: true }),
          () => ({ inRouter: false, matchedId: "/$" }),
        );
        await startPages(harness);
        serving(harness);

        const log = observe();
        const result = await startPages(harness, [ABOUT], SHORT_GATE);
        const start = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        expect(start.routeGate).toMatchObject({
          outcome: "timeout",
          evidence: "router",
        });
      });

      it("does not pass the delete of a page that is still mounted while its loader answers 404", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        const asked = answeringWithEvidence(
          harness,
          () => ({ status: 404, has: false }),
          mounted,
        );
        await startPages(harness, [ABOUT]);
        serving(harness);

        const log = observe();
        const result = await startPages(harness, [], SHORT_GATE);
        const start = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        expect(start.workspace.update).toBe("route-delta");
        expect(start.routeGate).toMatchObject({
          outcome: "timeout",
          evidence: "router",
        });
        expect(start.vite.action).toBe("restarted-after-gate");
        expect(harness.killed).toEqual(["already-running"]);
        // The id the file had in the record read before the delete landed.
        expect(asked.at(-1)!.items).toEqual([
          { path: "/about", routeId: "/about" },
        ]);
      });

      it("passes a delete once the router no longer holds the id, whatever the page then answers", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        // `ssr: false`, then a splat: a 200 without the marker throughout.
        let polls = 0;
        const asked = answeringWithEvidence(
          harness,
          () => ({ status: 200, has: false }),
          (item) =>
            (polls += 1) < 3
              ? mounted(item)
              : { inRouter: false, matchedId: "/$" },
        );
        await startPages(harness, [ABOUT]);
        serving(harness);

        const log = observe();
        const result = await startPages(harness, [], LONG_GATE);
        const start = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        expect(start.routeGate).toMatchObject({
          outcome: "passed",
          probes: 3,
          evidence: "router",
        });
        expect(start.vite.action).toBe("reused");
        expect(asked).toHaveLength(3);
        expect(harness.killed).toEqual([]);
      });

      it("keeps a delete's old id in the ledger with the check, for the start that waits on it", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        answeringWithEvidence(
          harness,
          () => ({ status: 404, has: false }),
          mounted,
        );
        await startPages(harness, [ABOUT]);
        serving(harness);
        const ownExec = harness.session.exec.bind(harness.session);
        const gates: unknown[] = [];
        (harness.session as { exec: unknown }).exec = async (command: string) => {
          const request = parseFenceCommand(command, harness.written)
            ?.request as { op?: string; gate?: unknown } | undefined;
          if (request?.op === "start" && request.gate) gates.push(request.gate);
          return ownExec(command);
        };

        await startPages(harness, [], SHORT_GATE);

        expect(gates).toEqual([
          expect.objectContaining({
            added: [],
            removed: ["src/routes/about.tsx"],
            removedIds: { "src/routes/about.tsx": "/about" },
          }),
        ]);
      });

      it("never falls back to the pages' answers in a check that has had the router's evidence", async () => {
        const harness = recording(createSession("ready"), manifestWithPages);
        // Mounted, then no evidence at all while the page answers 404.
        let polls = 0;
        answeringWithEvidence(
          harness,
          () => ({ status: 404, has: false }),
          (item) => ((polls += 1) === 1 ? mounted(item) : null),
        );
        await startPages(harness, [ABOUT]);
        serving(harness);

        const log = observe();
        const result = await startPages(harness, [], SHORT_GATE);
        const start = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
        expect(start.routeGate).toMatchObject({ outcome: "timeout" });
        expect(start.routeGate.probes).toBeGreaterThan(1);
        expect(start.vite.action).toBe("restarted-after-gate");
      });

      describe("a server that has the evidence and does not give it", () => {
        const gone: Router = () => ({ inRouter: false, matchedId: "/$" });

        it("does not fall back to the pages' answers when the very first answer has no evidence", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          // Still mounted; its loader answers 404, and the evidence fails.
          const asked = answeringWithEvidence(
            harness,
            () => ({ status: 404, has: false }),
            () => null,
          );
          await startPages(harness, [ABOUT]);
          serving(harness);

          const log = observe();
          const result = await startPages(harness, [], SHORT_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.workspace.update).toBe("route-delta");
          expect(start.routeGate).toMatchObject({
            outcome: "timeout",
            evidence: "unavailable",
            evidenceReason: "request-failed",
          });
          expect(start.routeGate.probes).toBeGreaterThan(1);
          expect(asked.length).toBeGreaterThan(1);
          expect(start.vite.action).toBe("restarted-after-gate");
          expect(harness.killed).toEqual(["already-running"]);
        });

        it("does not let a joining start pass on the pages' answers when its first answer has no evidence", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          let phase: "not-mounted" | "failing" | "mounted" = "not-mounted";
          const asked = answeringWithEvidence(
            harness,
            (route) =>
              phase === "not-mounted"
                ? { status: 404, has: false }
                : fromDisk(harness)(route),
            (item) =>
              phase === "mounted"
                ? mounted(item)
                : phase === "failing"
                  ? null
                  : gone(item),
          );
          await startPages(harness);
          serving(harness);
          const gate = { routeGateTimeoutMs: 8_000, routeGatePollMs: 5 };

          const log = observe();
          const first = startPages(harness, [ABOUT], gate);
          await until(() => asked.length > 0);
          // From here the page looks served (200, with its marker) while
          // the evidence fails: what the joining start meets first.
          phase = "failing";
          let secondAnswered = false;
          const second = startPages(harness, [ABOUT], gate).then((result) => {
            secondAnswered = true;
            return result;
          });
          const askedWhenSecondArrived = asked.length;
          await until(() => asked.length > askedWhenSecondArrived + 40);
          expect(secondAnswered).toBe(false);

          phase = "mounted";
          const [a, b] = await Promise.all([first, second]);
          const starts = startsOf(log.events());
          log.restore();

          expect(a.ok, !a.ok ? a.errorMessage : "").toBe(true);
          expect(b.ok, !b.ok ? b.errorMessage : "").toBe(true);
          const bStart = starts.find((start) => start.attemptId === b.attemptId)!;
          expect(bStart.workspace.update).toBe("none");
          expect(bStart.routeGate).toMatchObject({
            outcome: "passed",
            waited: true,
            evidence: "router",
          });
          expect(harness.killed).toEqual([]);
        });

        it("stops and replaces the server when the record names no id to ask the router about", async () => {
          // A record without the page's node: nothing a later look would
          // change, so the router is not asked and nothing is waited for.
          const harness = recording(createSession("ready"), manifestOf);
          const asked = answeringWithEvidence(harness, fromDisk(harness), mounted);
          await startPages(harness);
          serving(harness);

          const log = observe();
          const result = await startPages(harness, [ABOUT], LONG_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(asked).toEqual([]);
          expect(start.routeGate).toMatchObject({
            outcome: "refused",
            probes: 0,
            evidence: "unavailable",
            evidenceReason: "no-id",
          });
          expect(start.routeGate.waitedMs).toBeLessThan(1_500);
          expect(start.vite.action).toBe("restarted-after-gate");
        });
      });

      describe("a container with no key file to ask with", () => {
        it("does not pass on the pages' answers, whatever they are: the server is replaced at once", async () => {
          for (const [pages, ssr] of [
            // A delete whose path answers 404 while the route is mounted.
            [[ABOUT], () => ({ status: 404, has: false })],
            // An add whose page is a 200 with its marker.
            [[], () => ({ status: 200, has: true })],
          ] as Array<[Array<{ path: string; content: string }>, Ssr]>) {
            const harness = recording(createSession("ready"), manifestWithPages);
            const asked = answeringWithEvidence(harness, ssr, "no-key");
            await startPages(harness, pages);
            serving(harness);

            const log = observe();
            const result = await startPages(
              harness,
              pages.length > 0 ? [] : [ABOUT],
              LONG_GATE,
            );
            const start = startsOf(log.events()).at(-1)!;
            log.restore();

            expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
            expect(start.workspace.update).toBe("route-delta");
            expect(start.routeGate).toMatchObject({
              outcome: "refused",
              probes: 1,
              evidence: "unavailable",
              evidenceReason: "no-key",
            });
            expect(asked).toHaveLength(1);
            expect(start.vite.action).toBe("restarted-after-gate");
            expect(harness.killed).toEqual(["already-running"]);
          }
        });

        it("keeps asking a server that is still starting, which has not published its key yet, instead of replacing it", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          let polls = 0;
          const asked = answeringWithEvidence(
            harness,
            () => ({ status: 200, has: false }),
            mounted,
          );
          // No key file for the first polls; then the server has booted.
          const withKey = harness.session.exec.bind(harness.session);
          (harness.session as { exec: unknown }).exec = async (command: string) => {
            const answered = await withKey(command);
            return command.includes("morph-route-probe") && (polls += 1) <= 3
              ? {
                  ...answered,
                  stdout: `${String(answered.stdout).split("\n")[0]}\nmorph-route-evidence no-key`,
                }
              : answered;
          };
          await startPages(harness);
          serving(harness, "starting");

          const log = observe();
          const result = await startPages(harness, [ABOUT], LONG_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.workspace.update).toBe("route-delta");
          expect(start.routeGate).toMatchObject({
            outcome: "passed",
            probes: 4,
            evidence: "router",
          });
          expect(asked).toHaveLength(4);
          expect(harness.killed).toEqual([]);
        });

        it("does not let a joining start pass either", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          let keyGone = false;
          const asked = answeringWithEvidence(
            harness,
            (route) =>
              keyGone ? fromDisk(harness)(route) : { status: 404, has: false },
            () => ({ inRouter: false, matchedId: "/$" }),
          );
          // From `keyGone` on, the same container has no key file.
          const withKey = harness.session.exec.bind(harness.session);
          (harness.session as { exec: unknown }).exec = async (command: string) => {
            const answered = await withKey(command);
            return keyGone && command.includes("morph-route-probe")
              ? {
                  ...answered,
                  stdout: `${String(answered.stdout).split("\n")[0]}\nmorph-route-evidence no-key`,
                }
              : answered;
          };
          await startPages(harness);
          serving(harness);
          const gate = { routeGateTimeoutMs: 8_000, routeGatePollMs: 5 };

          const log = observe();
          const first = startPages(harness, [ABOUT], gate);
          await until(() => asked.length > 0);
          // The pages now look served, and there is no key to ask with.
          keyGone = true;
          const second = startPages(harness, [ABOUT], gate);
          const [a, b] = await Promise.all([first, second]);
          const starts = startsOf(log.events());
          log.restore();

          expect(a.ok, !a.ok ? a.errorMessage : "").toBe(true);
          expect(b.ok, !b.ok ? b.errorMessage : "").toBe(true);
          const gates = starts
            .filter((start) =>
              [a.attemptId, b.attemptId].includes(start.attemptId),
            )
            .flatMap((start) => (start.routeGate ? [start.routeGate] : []));
          expect(gates.length).toBeGreaterThan(0);
          for (const gate of gates) {
            expect(gate.outcome).not.toBe("passed");
            // The first had the router's word before the key went; neither
            // has it now, and that is what ends both.
            expect(gate).toMatchObject({ evidenceReason: "no-key" });
          }
          expect(harness.killed).toContain("already-running");
        });
      });

      describe("a page that answers a server error", () => {
        const gone: Router = () => ({ inRouter: false, matchedId: "/$" });

        it("does not pass an add the router vouches for while its page answers 500, or is not answered", async () => {
          for (const status of [500, 503, 0]) {
            const harness = recording(createSession("ready"), manifestWithPages);
            answeringWithEvidence(harness, () => ({ status, has: false }), mounted);
            await startPages(harness);
            serving(harness);

            const log = observe();
            const result = await startPages(harness, [ABOUT], SHORT_GATE);
            const start = startsOf(log.events()).at(-1)!;
            log.restore();

            expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
            expect(start.routeGate, String(status)).toMatchObject({
              outcome: "timeout",
              evidence: "router",
            });
            expect(start.vite.action).toBe("restarted-after-gate");
          }
        });

        it("does not pass a delete the router vouches for while the path answers 500", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          answeringWithEvidence(harness, () => ({ status: 500, has: false }), gone);
          await startPages(harness, [ABOUT]);
          serving(harness);

          const log = observe();
          const result = await startPages(harness, [], SHORT_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.routeGate).toMatchObject({
            outcome: "timeout",
            evidence: "router",
          });
          expect(start.routeGate.probes).toBeGreaterThan(1);
          expect(start.vite.action).toBe("restarted-after-gate");
        });

        it("passes once the path is answered below 500, whatever the answer is", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          const answers = [
            { status: 500, has: false },
            { status: 500, has: false },
            { status: 404, has: false },
          ];
          answeringWithEvidence(
            harness,
            () => (answers.length > 1 ? answers.shift()! : answers[0]!),
            gone,
          );
          await startPages(harness, [ABOUT]);
          serving(harness);

          const log = observe();
          const result = await startPages(harness, [], LONG_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.routeGate).toMatchObject({
            outcome: "passed",
            probes: 3,
            evidence: "router",
          });
          expect(start.vite.action).toBe("reused");
        });
      });

      describe("the id a deleted file had", () => {
        /** The real id is still mounted; any other id is, truthfully, not held. */
        const stillMounted: Router = (item) =>
          item.routeId === "/about"
            ? mounted(item)
            : { inRouter: false, matchedId: "/about" };

        it("is not taken from a record that is not the previous plan's, so the delete does not pass on it", async () => {
          let stale = false;
          const harness = recording(createSession("ready"), (written) => {
            if (!stale || !written.has(ABOUT_ON_DISK)) {
              return manifestWithPages(written);
            }
            // An older plan's record, still on disk: the file had other
            // content then, and another id.
            const older = new Map(written);
            older.set(ABOUT_ON_DISK, `${written.get(ABOUT_ON_DISK)}// older\n`);
            return manifestWithPages(older).replaceAll('"/about"', '"/old-about"');
          });
          const asked = answeringWithEvidence(
            harness,
            () => ({ status: 200, has: false }),
            stillMounted,
          );
          await startPages(harness, [ABOUT]);
          serving(harness);
          stale = true;

          const log = observe();
          const result = await startPages(harness, [], SHORT_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.workspace.update).toBe("route-delta");
          expect(start.routeGate.outcome).not.toBe("passed");
          expect(start.vite.action).toBe("restarted-after-gate");
          expect(harness.killed).toEqual(["already-running"]);
          // The router was never asked about an id nothing vouches for.
          expect(asked.flatMap((entry) => entry?.items ?? [])).toEqual([]);
        });

        it("is not taken when the file on disk is not the one the previous plan laid out", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          const asked = answeringWithEvidence(
            harness,
            () => ({ status: 200, has: false }),
            () => ({ inRouter: false, matchedId: "/$" }),
          );
          await startPages(harness, [ABOUT]);
          serving(harness);
          // Something else wrote the file since; the record on disk is of
          // that disk, not of the plan the workspace's manifest describes.
          harness.written.set(
            ABOUT_ON_DISK,
            `${harness.written.get(ABOUT_ON_DISK)}// not the plan's\n`,
          );

          const log = observe();
          const result = await startPages(harness, [], SHORT_GATE);
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.workspace.update).toBe("route-delta");
          expect(start.routeGate.outcome).not.toBe("passed");
          expect(start.vite.action).toBe("restarted-after-gate");
          expect(asked.flatMap((entry) => entry?.items ?? [])).toEqual([]);
        });

        it("is taken from the record that is the previous plan's, with the file as that plan laid it out", async () => {
          const harness = recording(createSession("ready"), manifestWithPages);
          const asked = answeringWithEvidence(
            harness,
            () => ({ status: 404, has: false }),
            () => ({ inRouter: false, matchedId: null }),
          );
          // Another page changes in the same delta: its earlier content is
          // read from the disk too, to know the record is that plan's.
          await startPages(harness, [ABOUT, CONTACT]);
          serving(harness);

          const log = observe();
          const result = await startPages(
            harness,
            [{ ...CONTACT, content: `${CONTACT.content}// edited\n` }],
            LONG_GATE,
          );
          const start = startsOf(log.events()).at(-1)!;
          log.restore();

          expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
          expect(start.routeGate).toMatchObject({
            outcome: "passed",
            evidence: "router",
          });
          expect(asked.at(-1)!.items).toEqual([
            { path: "/about", routeId: "/about" },
          ]);
        });
      });

      it("never asks the old server, nor passes on its pages, when two starts overlap across the release that adds the evidence", async () => {
        const EVIDENCE_ON_DISK = "/workspace/__morph_preview_route_evidence.ts";
        const harness = recording(createSession("ready"), manifestWithPages);
        // The old server's pages would pass the pages' own rule; it has no
        // key file, as a server of the release before has none.
        const asked = answeringWithEvidence(
          harness,
          () => ({ status: 200, has: true }),
          "no-key",
        );
        await startPages(harness);
        serving(harness);
        const manifest = JSON.parse(
          harness.written.get(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH)!,
        ) as { files: Record<string, string> };
        delete manifest.files[EVIDENCE_ON_DISK];
        manifest.files["/workspace/vite.config.ts"] = "0".repeat(64);
        manifest.files["/workspace/__morph_preview_worker.ts"] = "0".repeat(64);
        harness.written.set(
          THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
          JSON.stringify(manifest),
        );
        harness.written.delete(EVIDENCE_ON_DISK);

        const log = observe();
        const [a, b] = await Promise.all([
          startPages(harness, [ABOUT], LONG_GATE),
          startPages(harness, [ABOUT], LONG_GATE),
        ]);
        const starts = startsOf(log.events()).filter((start) =>
          [a.attemptId, b.attemptId].includes(start.attemptId),
        );
        log.restore();

        expect(a.ok, !a.ok ? a.errorMessage : "").toBe(true);
        expect(b.ok, !b.ok ? b.errorMessage : "").toBe(true);
        expect(starts).toHaveLength(2);
        // One of them laid the new plan out whole and replaced the server.
        expect(starts.map((start) => start.workspace.update)).toContain("full");
        expect(harness.killed).toContain("already-running");
        expect(harness.written.has(EVIDENCE_ON_DISK)).toBe(true);
        // Neither took the route-delta path, so neither answered ready on a
        // check of the old server.
        for (const start of starts) {
          expect(start.workspace.update).not.toBe("route-delta");
          expect(start.routeGate?.outcome).not.toBe("passed");
        }
        expect(asked).toEqual([]);
      });

      it("replaces the server once on the first start after the release that adds the evidence, then judges by the router", async () => {
        const EVIDENCE_ON_DISK = "/workspace/__morph_preview_route_evidence.ts";
        const harness = recording(createSession("ready"), manifestWithPages);
        const asked = answeringWithEvidence(
          harness,
          () => ({ status: 200, has: false }),
          mounted,
        );
        await startPages(harness);
        serving(harness);
        // The workspace as the release before laid it out: no evidence
        // module, and another generated config and Worker entry.
        const manifest = JSON.parse(
          harness.written.get(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH)!,
        ) as { files: Record<string, string> };
        expect(manifest.files[EVIDENCE_ON_DISK]).toBeTruthy();
        delete manifest.files[EVIDENCE_ON_DISK];
        manifest.files["/workspace/vite.config.ts"] = "0".repeat(64);
        manifest.files["/workspace/__morph_preview_worker.ts"] = "0".repeat(64);
        harness.written.set(
          THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
          JSON.stringify(manifest),
        );
        harness.written.delete(EVIDENCE_ON_DISK);

        const log = observe();
        const first = await startPages(harness, [ABOUT], LONG_GATE);
        const one = startsOf(log.events()).at(-1)!;
        expect(first.ok, !first.ok ? first.errorMessage : "").toBe(true);
        // Not a route delta: the generated files differ, so the old server,
        // which has no evidence to give, is replaced and never asked.
        expect(one.workspace.update).toBe("full");
        expect(one.vite.action).toBe("restarted");
        expect(one.routeGate).toBeUndefined();
        expect(asked).toEqual([]);
        expect(harness.killed).toEqual(["already-running"]);
        expect(harness.written.has(EVIDENCE_ON_DISK)).toBe(true);

        // The server that start launched is the one the next start finds.
        serving(harness, "running", "relaunched");
        const second = await startPages(harness, [ABOUT, CONTACT], LONG_GATE);
        const two = startsOf(log.events()).at(-1)!;
        log.restore();

        expect(second.ok, !second.ok ? second.errorMessage : "").toBe(true);
        expect(two.workspace.update).toBe("route-delta");
        expect(two.routeGate).toMatchObject({
          outcome: "passed",
          probes: 1,
          evidence: "router",
        });
        expect(two.vite.action).toBe("reused");
        expect(asked.at(-1)!.items).toEqual([
          { path: "/contact", routeId: "/contact" },
        ]);
        expect(harness.killed).toEqual(["already-running"]);
      });
    });

    it("still restarts when the change is a binary file under src/routes", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      const probes = answering(harness);
      await startPages(harness);
      serving(harness);
      const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

      const log = observe();
      const result = await startPages(harness, [], {}, {
        files: [
          ...START_THEME,
          {
            path: "src/routes/hero.png",
            // Its real digest: the container holds what it lays out to it.
            binary: {
              digest: createHash("sha256").update(image).digest("hex"),
              sizeBytes: image.byteLength,
            },
          },
        ],
        loadBinary: async () => image,
      });
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(start.workspace.update).toBe("full");
      expect(start.vite.action).toBe("restarted");
      expect(probes).toEqual([]);
    });

    it("still restarts when a file outside src/routes changed with the page", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness);
      serving(harness);

      const log = observe();
      await startPages(harness, [
        ABOUT,
        { path: "src/components/Note.tsx", content: "export const Note = () => null;\n" },
      ]);
      const start = startsOf(log.events()).at(-1)!;
      log.restore();

      expect(start.workspace.update).toBe("full");
      expect(start.vite.action).toBe("restarted");
    });

    it("overlaps address/lifecycle calls with awaitRouteGate and skips redundant getProcess once a running server passes the gate", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      const events: string[] = [];
      let releaseGate: () => void = () => {};
      const gateHeld = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const baseExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        if (command.includes("morph-route-probe")) {
          events.push("probe:start");
          await gateHeld;
          events.push("probe:end");
          return {
            success: true,
            exitCode: 0,
            stdout: `morph-route-probe ${JSON.stringify([{ status: 200, has: true, headersMs: 12, bodyMs: 2 }])}\nmorph-route-evidence ${JSON.stringify({ v: 1, available: true, items: [{ path: "/about", routeId: "/about", inRouter: true, matchedId: "/about", fuzzy: false }] })}`,
            stderr: "",
          };
        }
        return baseExec(command);
      };
      await startPages(harness);
      serving(harness);

      let getProcessCalls = 0;
      const baseGetProcess = harness.session.getProcess?.bind(harness.session);
      (harness.session as { getProcess: unknown }).getProcess = async (id: string) => {
        getProcessCalls += 1;
        return baseGetProcess ? baseGetProcess(id) : null;
      };
      const baseGetExposedPorts = harness.session.getExposedPorts?.bind(harness.session);
      (harness.session as { getExposedPorts: unknown }).getExposedPorts = async (
        host: string,
      ) => {
        events.push("getExposedPorts");
        return baseGetExposedPorts ? baseGetExposedPorts(host) : [];
      };
      const baseSetSleepAfter = harness.session.setSleepAfter?.bind(harness.session);
      (harness.session as { setSleepAfter: unknown }).setSleepAfter = async (
        value: string | number,
      ) => {
        events.push("setSleepAfter");
        if (baseSetSleepAfter) await baseSetSleepAfter(value);
      };

      const startPromise = startPages(harness, [ABOUT]);
      await until(
        () =>
          events.includes("probe:start") &&
          events.includes("getExposedPorts") &&
          events.includes("setSleepAfter"),
      );
      expect(events.indexOf("getExposedPorts")).toBeGreaterThan(-1);
      expect(events.indexOf("setSleepAfter")).toBeGreaterThan(-1);
      expect(events).not.toContain("probe:end");

      releaseGate();
      const result = await startPromise;
      expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
      expect(getProcessCalls).toBe(0);
      expect(result.ok && result.timings.reusedProcess).toBe(true);
    });

    it("inlines small route-delta add/delete files into op:start without staging dir RPCs and preserves newer content tickets", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness);
      serving(harness);

      // Seed a newer content snapshot on disk (ticket 99 > default 0) to
      // prove inlineFiles still respects ticket ordering under the fence.
      const newerSnapshot = JSON.stringify({
        templates: {},
        pages: {},
        contentTicket: 99,
      });
      harness.written.set("/workspace/.morph-preview-content.json", newerSnapshot);

      harness.writePaths.length = 0;
      const startRequests: Array<Record<string, unknown>> = [];
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        const parsed = parseFenceCommand(command, harness.written)?.request as
          | Record<string, unknown>
          | undefined;
        if (parsed?.op === "start") startRequests.push(parsed);
        return ownExec(command);
      };

      const added = await startPages(harness, [ABOUT]);
      expect(added.ok, !added.ok ? added.errorMessage : "").toBe(true);
      expect(
        harness.writePaths.filter((p) =>
          p.startsWith(PREVIEW_START_STAGING_PREFIX),
        ),
      ).toEqual([]);
      expect(added.ok && added.timings.mkdirCalls).toBe(0);
      expect(added.ok && added.timings.writeCalls).toBe(0);
      expect(startRequests.at(-1)).toMatchObject({
        op: "start",
        staging: null,
        files: [],
        prune: [],
      });
      expect(
        (startRequests.at(-1)?.inlineFiles as Array<{ path: string }>).map(
          (f) => f.path,
        ),
      ).toContain("src/routes/about.tsx");
      expect(harness.written.get(ABOUT_ON_DISK)).toContain(
        'createFileRoute("/about")',
      );
      expect(
        JSON.parse(harness.written.get("/workspace/.morph-preview-content.json")!)
          .contentTicket,
      ).toBe(99);

      harness.writePaths.length = 0;
      const deleted = await startPages(harness, []);
      expect(deleted.ok, !deleted.ok ? deleted.errorMessage : "").toBe(true);
      expect(
        harness.writePaths.filter((p) =>
          p.startsWith(PREVIEW_START_STAGING_PREFIX),
        ),
      ).toEqual([]);
      expect(deleted.ok && deleted.timings.mkdirCalls).toBe(0);
      expect(deleted.ok && deleted.timings.writeCalls).toBe(0);
      expect(startRequests.at(-1)).toMatchObject({
        op: "start",
        staging: null,
        files: [],
        prune: ["src/routes/about.tsx"],
      });
      expect(harness.written.has(ABOUT_ON_DISK)).toBe(false);
    });

    /** The preview's Durable Object start guard, over an in-memory store. */
    const guarded = (harness: Harness) => {
      const stored = new Map<string, unknown>();
      const storage = {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => {
          stored.set(key, value);
        },
      };
      const guardSession = harness.session as {
        -readonly [K in keyof PreviewServerSession]: PreviewServerSession[K];
      };
      guardSession.claimPreviewStart = (input) =>
        claimPreviewStartAttempt(storage, input);
      guardSession.checkPreviewStart = (input) =>
        checkPreviewStartAttempt(storage, input, Date.now());
      guardSession.endPreviewStarts = () =>
        endPreviewStartAttempts(storage);
    };

    /**
     * Every fence run's container calls, by op: the fence scripts written
     * (each read back for the request it embeds) and the runs exec'd.
     */
    const fenceCalls = (harness: Harness) => {
      const calls: Array<{ call: "writeFile" | "exec"; op: string | null; command?: string }> = [];
      const ownWrite = harness.session.writeFile.bind(harness.session);
      (harness.session as { writeFile: unknown }).writeFile = async (
        file: string,
        content: string,
        options?: never,
      ) => {
        if (file.startsWith("/tmp/morph-preview-fence-")) {
          calls.push({
            call: "writeFile",
            op: file.endsWith(".cjs")
              ? (extractInlineFenceRequest(String(content))?.op ?? null)
              : null,
          });
        }
        return ownWrite(file, content, options);
      };
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        const fenced = parseFenceCommand(command, harness.written);
        if (fenced) {
          calls.push({ call: "exec", op: fenced.request.op, command });
        }
        return ownExec(command);
      };
      return calls;
    };

    it("reads fingerprint, ledger, and manifest in op: claim and writes a fence script only for op: start", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      guarded(harness);
      answering(harness);

      const first = await startPages(harness);
      expect(first.ok, !first.ok ? first.errorMessage : "").toBe(true);
      if (!first.ok) return;
      expect(first.timings.readCalls).toBe(0);
      serving(harness);

      const calls = fenceCalls(harness);
      harness.writePaths.length = 0;
      const added = await startPages(harness, [ABOUT]);
      expect(added.ok, !added.ok ? added.errorMessage : "").toBe(true);
      if (!added.ok) return;
      expect(added.timings.readCalls).toBe(0);
      expect(
        harness.writePaths.filter(
          (p) =>
            p.startsWith("/tmp/morph-preview-fence-") && p.endsWith(".json"),
        ),
      ).toEqual([]);
      // Claim and gate-passed each travel in their one exec; only the start,
      // whose inline files have no bound, still writes its script first.
      expect(
        calls.filter((c) => c.call === "writeFile").map((c) => c.op),
      ).toEqual(["start"]);
      expect(calls.filter((c) => c.call === "exec").map((c) => c.op)).toEqual(
        expect.arrayContaining(["claim", "start"]),
      );
    });

    it("a warm route-delta add runs claim and gate-passed as one exec each, with no fence file written for them", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      guarded(harness);
      answering(harness);
      const first = await startPages(harness, [], {}, { sourceGeneration: 1 });
      expect(first.ok, !first.ok ? first.errorMessage : "").toBe(true);
      serving(harness);
      harness.commands.length = 0;
      harness.killed.length = 0;

      const calls = fenceCalls(harness);
      const warmAdded = await startPages(harness, [ABOUT], {}, {
        sourceGeneration: 2,
        warmRouteDeltaOnly: {
          addedSourcePath: "src/routes/about.tsx",
          addedRoutePath: "/about",
        },
      });
      expect(warmAdded.ok, !warmAdded.ok ? warmAdded.errorMessage : "").toBe(true);
      if (!warmAdded.ok) return;
      expect(warmAdded.timings.reusedProcess).toBe(true);
      expect(harness.commands).toEqual([]);

      const of = (op: string) => calls.filter((c) => c.op === op);
      expect(of("claim").map((c) => c.call)).toEqual(["exec"]);
      expect(of("gate-passed").map((c) => c.call)).toEqual(["exec"]);
      for (const run of [...of("claim"), ...of("gate-passed")]) {
        expect(run.command!.startsWith("node -e '")).toBe(true);
      }
      // The start still writes its script, then runs it.
      expect(of("start").map((c) => c.call)).toEqual(["writeFile", "exec"]);
      // The gate the start left was cleared by the inline run.
      expect(
        JSON.parse(harness.written.get(PREVIEW_FENCE_LEDGER_PATH)!).routeGate,
      ).toBeUndefined();
      expect(harness.written.get(ABOUT_ON_DISK)).toContain("/about");
    });

    it("warmRouteDeltaOnly applies a single fixed-page add on a running Start preview with zero staging RPCs", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness);
      serving(harness);
      harness.commands.length = 0;
      harness.killed.length = 0;

      const warmAdded = await startPages(harness, [ABOUT], {}, {
        sourceGeneration: 2,
        warmRouteDeltaOnly: {
          addedSourcePath: "src/routes/about.tsx",
          addedRoutePath: "/about",
        },
      });
      expect(warmAdded.ok, !warmAdded.ok ? warmAdded.errorMessage : "").toBe(true);
      if (!warmAdded.ok) return;
      expect(warmAdded.timings.reusedProcess).toBe(true);
      expect(warmAdded.timings.mkdirCalls).toBe(0);
      expect(warmAdded.timings.writeCalls).toBe(0);
      expect(warmAdded.verifiedFixedPage).toEqual({ routePath: "/about", added: true });
      expect(harness.killed).toEqual([]);
      expect(harness.commands).toEqual([]);
      expect(harness.written.get(ABOUT_ON_DISK)).toContain("/about");
    });

    it("warmRouteDeltaOnly falls back cleanly without restarting Vite when cold or route gate fails", async () => {
      const coldHarness = recording(createSession("ready"), manifestWithPages);
      const coldResult = await startPages(coldHarness, [ABOUT], {}, {
        warmRouteDeltaOnly: {
          addedSourcePath: "src/routes/about.tsx",
          addedRoutePath: "/about",
        },
      });
      expect(coldResult.ok).toBe(false);
      if (!coldResult.ok) {
        expect(coldResult.stage).toBe("preview-warm-fallback");
      }
      expect(coldHarness.commands).toEqual([]);
      expect(coldHarness.killed).toEqual([]);

      const gateFailHarness = recording(createSession("ready"), manifestWithPages);
      answering(gateFailHarness, () => ({ status: 404, has: false }));
      await startPages(gateFailHarness);
      serving(gateFailHarness);
      gateFailHarness.commands.length = 0;
      gateFailHarness.killed.length = 0;

      const gateFailed = await startPages(
        gateFailHarness,
        [ABOUT],
        SHORT_GATE,
        {
          sourceGeneration: 2,
          warmRouteDeltaOnly: {
            addedSourcePath: "src/routes/about.tsx",
            addedRoutePath: "/about",
          },
        },
      );
      expect(gateFailed.ok).toBe(false);
      if (!gateFailed.ok) {
        expect(gateFailed.stage).toBe("preview-warm-fallback");
      }
      expect(gateFailHarness.killed).toEqual([]);
      expect(gateFailHarness.commands).toEqual([]);
    });

    it("rejects stale warmRouteDeltaOnly in a two-tab race without overwriting newer committed workspace", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness, [], {}, { sourceGeneration: 1 });
      serving(harness);

      // Simulate another tab committing generation 3 before stale tab's warm sync (gen 2) arrives.
      const newerCommitted = await startPages(harness, [ABOUT], {}, {
        sourceGeneration: 3,
      });
      expect(newerCommitted.ok).toBe(true);
      const newerContent = harness.written.get(ABOUT_ON_DISK);

      const staleAbout = {
        path: "src/routes/stale.tsx",
        content:
          "import { createFileRoute } from '@tanstack/react-router';\nexport const Route = createFileRoute('/stale')({ component: () => <div>stale</div> });\n",
      };
      const staleWarm = await startPages(harness, [ABOUT, staleAbout], {}, {
        sourceGeneration: 2,
        warmRouteDeltaOnly: {
          addedSourcePath: "src/routes/stale.tsx",
          addedRoutePath: "/stale",
        },
      });
      expect(staleWarm.ok).toBe(false);
      if (!staleWarm.ok) {
        expect(staleWarm.stage).toBe("preview-start-stale");
      }
      expect(harness.written.has("/workspace/src/routes/stale.tsx")).toBe(false);
      expect(harness.written.get(ABOUT_ON_DISK)).toBe(newerContent);
    });

    it("recovers via container ledger when op: start commits on disk but the response disconnects", async () => {
      const harness = recording(createSession("ready"), manifestWithPages);
      answering(harness);
      await startPages(harness);
      serving(harness);

      let startExecCount = 0;
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: unknown }).exec = async (command: string) => {
        const parsed = parseFenceCommand(command, harness.written)?.request as
          | Record<string, unknown>
          | undefined;
        if (parsed?.op === "start") {
          startExecCount += 1;
          await ownExec(command);
          // The write committed inside the container, then the RPC connection dropped.
          throw new Error("Network connection lost after commit");
        }
        return ownExec(command);
      };

      const recovered = await startPages(harness, [ABOUT], {}, {
        sourceGeneration: 2,
        warmRouteDeltaOnly: {
          addedSourcePath: "src/routes/about.tsx",
          addedRoutePath: "/about",
        },
      });
      expect(recovered.ok, !recovered.ok ? recovered.errorMessage : "").toBe(true);
      expect(startExecCount).toBe(1);
      if (recovered.ok) {
        expect(recovered.timings.reusedProcess).toBe(true);
        expect(recovered.verifiedFixedPage).toEqual({
          routePath: "/about",
          added: true,
        });
      }
    });
  });
});

describe("the route manifest of an Astro preview (design-route-manifest.md, Astro)", () => {
  const RECORD = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;
  /** What the dev server's astro:routes:resolved hook writes for the pages laid out. */
  const astroManifestOf = (written: Map<string, string>) => {
    const pages = [...written]
      .filter(([file]) => file.startsWith("/workspace/src/pages/"))
      .map(([file, content]) => ({
        path: file.slice("/workspace/".length),
        content,
      }));
    return JSON.stringify(
      astroRouteManifest({
        routes: pages.map((page) => {
          const name = page.path.slice("src/pages/".length).replace(/\.astro$/, "");
          const pattern = name === "index" ? "/" : `/${name}`;
          return {
            pattern,
            entrypoint: page.path,
            type: "page",
            origin: "project",
            isPrerendered: true,
            pathname: pattern,
          };
        }),
        generatorVersion: managedAstroRouteGeneratorVersion(),
        inputDigest: routeManifestInputDigest({
          framework: "astro",
          generatorVersion: managedAstroRouteGeneratorVersion(),
          config: null,
          // Every file laid out: the key takes its own inputs (the pages
          // and the Theme's astro.config).
          files: [...written]
            .filter(([file]) => file.startsWith("/workspace/"))
            .map(([file, content]) => ({
              path: file.slice("/workspace/".length),
              content,
            })),
        }),
      }),
    );
  };
  const recording = (harness: Harness, record: (written: Map<string, string>) => string | null) => {
    const ownExec = harness.session.exec.bind(harness.session);
    (harness.session as { exec: unknown }).exec = async (command: string) => {
      if (command === routeRecordReadCommand(RECORD)) {
        const answered = routeRecordAnswerFor(record(harness.written));
        return {
          success: answered.exitCode === 0,
          exitCode: answered.exitCode,
          stdout: answered.stdout,
          stderr: "",
        };
      }
      return ownExec(command);
    };
    return harness;
  };
  const startAstro = (harness: Harness) =>
    startWith(harness, {
      framework: "astro",
      astroThemes: true,
      files: astroThemeFiles(),
      entry: "",
      previewContent: { templates: {}, pages: {}, contentTicket: 3 },
    });

  it("lays out the Astro capture, starts astro dev without the Start hook, and answers with the record judged as Astro's", async () => {
    const harness = recording(createSession("ready"), astroManifestOf);
    const result = await startAstro(harness);
    expect(result.ok, !result.ok ? result.errorMessage : "").toBe(true);
    expect(
      harness.written.has(`/workspace/${ROUTE_MANIFEST_ASTRO_RUNTIME_PATH}`),
    ).toBe(true);
    expect(harness.written.has(`/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`)).toBe(
      false,
    );
    expect(harness.envs.at(-1)).not.toHaveProperty("NODE_OPTIONS");
    if (!result.ok) return;
    expect(result.routeManifest).toEqual({
      status: "ok",
      framework: "astro",
      inputDigest: JSON.parse(astroManifestOf(harness.written)).inputDigest,
      generatorVersion: managedAstroRouteGeneratorVersion(),
      manifestJson: astroManifestOf(harness.written),
      pages: ["/", "/about", "/ssr"],
    });
  });

  it("starts all the same with no record, and says so", async () => {
    const result = await startAstro(recording(createSession("ready"), () => null));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.routeManifest).toMatchObject({
        status: "refused",
        code: "ROUTE_MANIFEST_MISSING",
      });
    }
  });
});

describe("explaining a dev server that never served", () => {
  const STDOUT_HEAD = "STDOUT-HEAD-NOT-KEPT";
  const STDERR_HEAD = "STDERR-HEAD-NOT-KEPT";
  const longOutput = (head: string, tail: string) =>
    `${head}\n${"x".repeat(9_000)}\n${tail}\n`;

  /**
   * A harness that can answer the failure diagnostics: the process's output
   * through the sandbox's process-log API, and the listener and process
   * tree through `exec`. Every answer carries something secret-looking.
   */
  const diagnosable = (
    harness: Harness,
    answers: {
      processLogs?: (
        id: string,
      ) => Promise<{ stdout: string; stderr: string; processId: string }>;
      exec?: (
        command: string,
      ) => Promise<{
        success: boolean;
        exitCode: number;
        stdout: string;
        stderr: string;
      }> | null;
      /** What `listProcesses` answers; left as the harness has it if absent. */
      processes?: Array<{ id: string; status: string; exitCode?: number }>;
      /** What `ss` finds on the preview port. */
      listener?: "bound" | "unbound";
    } = {},
  ) => {
    const asked: string[] = [];
    const session = harness.session as {
      getProcessLogs?: unknown;
      listProcesses?: unknown;
      exec: PreviewServerSession["exec"];
    };
    if (answers.processes) {
      const processes = answers.processes;
      session.listProcesses = async () => processes;
    }
    session.getProcessLogs =
      answers.processLogs ??
      (async (id: string) => {
        asked.push(`logs:${id}`);
        return {
          processId: id,
          stdout: longOutput(
            STDOUT_HEAD,
            "  VITE v8.0.0  optimizing dependencies (Authorization: Bearer abc.def.ghi)",
          ),
          stderr: longOutput(
            STDERR_HEAD,
            "Error: worker env hung CLOUDFLARE_API_TOKEN=cf-secret-123 ?token=sig-secret-456",
          ),
        };
      });
    const baseExec = harness.session.exec.bind(harness.session);
    session.exec = async (command) => {
      const answered = answers.exec?.(command);
      if (answered) return answered;
      if (command.includes("ss -ltnp")) {
        asked.push("ss");
        return {
          success: true,
          exitCode: 0,
          stdout:
            answers.listener === "unbound"
              ? "nothing listening on :5173\n"
              : 'LISTEN 0 511 0.0.0.0:5173 0.0.0.0:* users:(("node",pid=42,fd=20))\n',
          stderr: "",
        };
      }
      if (command.includes("ps -eo")) {
        asked.push(`ps:${command}`);
        return {
          success: true,
          exitCode: 0,
          stdout:
            "  PID  PPID COMMAND         STAT\n   41     1 sh              S\n   42    41 node --password=hunter2 Sl\n",
          stderr: "",
        };
      }
      return baseExec(command);
    };
    return asked;
  };

  const SECRETS = [
    "abc.def.ghi",
    "cf-secret-123",
    "sig-secret-456",
    "hunter2",
  ];

  const classification = (logs: readonly string[]) =>
    logs
      .find((line) => line.startsWith("[failure diagnostics] classification: "))
      ?.slice("[failure diagnostics] classification: ".length)
      .split(" ")[0];

  const expectExplained = (logs: readonly string[], processId: string) => {
    const all = logs.join("\n");
    // The tail of each stream, bounded: the head is not kept.
    expect(all).toContain("optimizing dependencies");
    expect(all).toContain("Error: worker env hung");
    expect(all).not.toContain(STDOUT_HEAD);
    expect(all).not.toContain(STDERR_HEAD);
    expect(all).toContain(`process ${processId}`);
    // The request record's state, read on failure too.
    expect(all).toMatch(/request trace status: "missing"/);
    expect(all).toMatch(/request trace record: "missing"/);
    // What listens on the preview port, and the process tree.
    expect(all).toContain("0.0.0.0:5173");
    // The process tree: pid, parent, name and state; never a command line.
    expect(all).toMatch(/PID\s+PPID\s+COMMAND\s+STAT/);
    expect(all).toMatch(/42\s+41\s+node/);
    for (const secret of SECRETS) expect(all).not.toContain(secret);
  };

  it("logs the output tail, request record, listener and process tree of a Vite that timed out", async () => {
    const harness = createSession("silent");
    const asked = diagnosable(harness, {
      processes: [{ id: "proc-1", status: "running" }],
    });
    const result = await startWith(
      harness,
      {},
      { readyTimeoutMs: 20, requestTrace: true },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("preview-server-start");
    expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
    expect(asked).toEqual(expect.arrayContaining(["logs:proc-1", "ss"]));
    // Only pid, parent, name and state are asked for.
    const ps = asked.find((entry) => entry.startsWith("ps:"));
    expect(ps).toContain("ps -eo pid,ppid,comm,stat");
    expect(ps).not.toMatch(/args|etime|cmd/);
    expectExplained(result.logs, "proc-1");
    expect(classification(result.logs)).toBe("listening-not-serving");
    // The outcome is what it was: its own process stopped, workspace marked.
    expect(harness.killed).toEqual(["proc-1"]);
    expect(
      isDirtyWorkspaceMarker(
        harness.written.get(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH) ?? null,
      ),
    ).toBe(true);
  });

  it("logs the same for a Vite that exited before it served", async () => {
    const harness = createSession("exit");
    diagnosable(harness, {
      processes: [{ id: "proc-1", status: "failed", exitCode: 1 }],
    });
    const result = await startWith(
      harness,
      {},
      { readyTimeoutMs: 10_000, requestTrace: true },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_EXITED");
    expectExplained(result.logs, "proc-1");
    expect(classification(result.logs)).toBe("exited");
    expect(result.logs.join("\n")).toContain("status failed, exit code 1");
  });

  it("says not-listening for a Vite still running with nothing on the port", async () => {
    const harness = createSession("silent");
    diagnosable(harness, {
      processes: [{ id: "proc-1", status: "running" }],
      listener: "unbound",
    });
    const result = await startWith(harness, {}, { readyTimeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
    expect(classification(result.logs)).toBe("not-listening");
    // Off: the request record is not read, and the log says so.
    expect(result.logs.join("\n")).toContain("request trace: off");
  });

  it("says exited for a process the container no longer lists", async () => {
    const harness = createSession("silent");
    diagnosable(harness, { processes: [] });
    const result = await startWith(harness, {}, { readyTimeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
    expect(classification(result.logs)).toBe("exited");
  });

  it("says unknown rather than guess when the process status cannot be read", async () => {
    // The harness has no listProcesses: alive or not is not known.
    const harness = createSession("silent");
    diagnosable(harness);
    const result = await startWith(harness, {}, { readyTimeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(classification(result.logs)).toBe("unknown");
  });

  it("logs the same for a reused Vite that never answered", async () => {
    const harness = createSession("ready");
    expect((await startWith(harness)).ok).toBe(true);
    (harness.session as { listProcesses?: unknown }).listProcesses =
      async () => [
        {
          id: "already-running",
          command: `${START_TOOLCHAIN.root}/node_modules/.bin/vite --config /workspace/vite.config.ts`,
          status: "running",
        },
      ];
    (harness.session as { getProcess?: unknown }).getProcess = async (
      id: string,
    ) => ({ id, waitForPort: () => new Promise<void>(() => {}) });
    const asked = diagnosable(harness);
    const result = await startWith(
      harness,
      {},
      { readyTimeoutMs: 20, requestTrace: true },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
    expect(asked).toContain("logs:already-running");
    expectExplained(result.logs, "already-running");
    expect(classification(result.logs)).toBe("listening-not-serving");
    // Not this start's process: still never killed.
    expect(harness.killed).not.toContain("already-running");
  });

  it("fails the same way, quickly, when every diagnostic step throws or hangs", async () => {
    const harness = createSession("silent");
    diagnosable(harness, {
      processLogs: () => Promise.reject(new Error("RPC broke token=leak-789")),
      exec: (command) =>
        command.includes("ss -ltnp") || command.includes("ps -eo")
          ? new Promise(() => {})
          : null,
    });
    // Answers the start's own lookup, then hangs once Vite was launched.
    (harness.session as { listProcesses?: unknown }).listProcesses = () =>
      harness.commands.length > 0 ? new Promise(() => {}) : Promise.resolve([]);
    const logged: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logged.push(String(line));
    });
    const startedAt = Date.now();
    const result = await startWith(
      harness,
      {},
      {
        readyTimeoutMs: 20,
        requestTrace: true,
        failureDiagnosticsTimeoutMs: 100,
      },
    ).finally(() => spy.mockRestore());
    const elapsed = Date.now() - startedAt;
    // The event says how long the diagnostics took, and their bound.
    const prefix = "[preview-observe] failure-diagnostics ";
    const event = logged
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)))[0];
    expect(event).toMatchObject({
      processId: "proc-1",
      waitOutcome: "timeout",
      diagnosticsTimeoutMs: 100,
    });
    expect(event.diagnosticsMs).toBeLessThan(1_000);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("preview-server-start");
    expect(result.errorMessage).toContain("PREVIEW_SERVER_TIMEOUT");
    expect(harness.killed).toEqual(["proc-1"]);
    expect(elapsed).toBeLessThan(2_000);
    const all = result.logs.join("\n");
    expect(all).toMatch(/process logs: failed/);
    expect(all).toMatch(/listener: timed out after 100 ms/);
    expect(all).toMatch(/process tree: timed out after 100 ms/);
    expect(all).toMatch(/process status: timed out after 100 ms/);
    expect(classification(result.logs)).toBe("unknown");
    expect(all).not.toContain("leak-789");
  });

  it("is not asked for on a start that served", async () => {
    const harness = createSession("ready");
    const asked = diagnosable(harness);
    const result = await startWith(harness, {}, { requestTrace: true });

    expect(result.ok).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("P1 offline egress suppression and warm incremental full staging", () => {
  it("sets offline env flags and seeds update-check caches before startProcess for Astro, Native Start, and Starter Start", async () => {
    const cases = [
      {
        name: "astro",
        input: {
          framework: "astro" as const,
          astroThemes: true,
          files: astroThemeFiles(),
          entry: "",
          previewContent: { templates: {}, pages: {}, contentTicket: 1 },
        },
      },
      {
        name: "native-start",
        input: {
          files: [
            {
              path: "morph.theme.json",
              content: JSON.stringify({
                entry: "src/routes/index.tsx",
                router: { framework: "tanstack-start" },
              }),
            },
            {
              path: "src/router.tsx",
              content: `import { createRouter } from "@tanstack/react-router";\nimport { routeTree } from "./routeTree.gen";\nexport function getRouter() { return createRouter({ routeTree }); }\n`,
            },
            {
              path: "src/routes/__root.tsx",
              content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
            },
            {
              path: "src/routes/index.tsx",
              content: `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({ component: () => <h1>Home</h1> });\n`,
            },
            {
              path: "vite.config.ts",
              content: `import { defineConfig } from "vite";\nexport default defineConfig({});\n`,
            },
            {
              path: "wrangler.jsonc",
              content: `{ "name": "own", "compatibility_date": "2025-09-02", "main": "@tanstack/react-start/server-entry" }\n`,
            },
          ],
          entry: "src/routes/index.tsx",
          previewRuntime: "start" as const,
          previewContent: { templates: {}, pages: {} } as never,
          nativeStartBuild: true,
        },
      },
      {
        name: "starter-start",
        input: {
          files: [
            {
              path: "morph.theme.json",
              content: JSON.stringify({
                entry: "src/routes/index.tsx",
                router: { framework: "tanstack-start" },
              }),
            },
            {
              path: "src/router.tsx",
              content: `import { createRouter } from "@tanstack/react-router";\nimport { routeTree } from "./routeTree.gen";\nexport function getRouter() { return createRouter({ routeTree }); }\n`,
            },
            {
              path: "src/routes/__root.tsx",
              content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
            },
            {
              path: "src/routes/index.tsx",
              content: `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/")({ component: () => <h1>Home</h1> });\n`,
            },
          ],
          entry: "src/routes/index.tsx",
          previewRuntime: "start" as const,
          previewContent: { templates: {}, pages: {} } as never,
        },
      },
    ];

    for (const testCase of cases) {
      const harness = createSession("ready");
      const order: string[] = [];
      const ownExec = harness.session.exec.bind(harness.session);
      (harness.session as { exec: PreviewServerSession["exec"] }).exec = async (
        command,
      ) => {
        if (command.includes("/tmp/update-check")) order.push("seed");
        return ownExec(command);
      };
      const ownStartProcess = harness.session.startProcess.bind(harness.session);
      (
        harness.session as { startProcess: PreviewServerSession["startProcess"] }
      ).startProcess = async (command, options) => {
        order.push("startProcess");
        return ownStartProcess(command, options);
      };

      const startedBefore = Date.now();
      const result = await startWith(harness, testCase.input);
      expect(result.ok, `${testCase.name}: ${!result.ok ? result.errorMessage : ""}`).toBe(true);
      expect(harness.envs.at(-1), testCase.name).toMatchObject({
        NODE_ENV: "development",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
      });
      expect(order.indexOf("seed"), testCase.name).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("seed"), testCase.name).toBeLessThan(
        order.indexOf("startProcess"),
      );
      for (const file of [
        "/tmp/update-check/@cloudflare-vite-plugin-latest.json",
        "/tmp/update-check/wrangler-latest.json",
      ]) {
        const raw = harness.written.get(file);
        expect(raw, `${testCase.name}:${file}`).toBeDefined();
        const parsed = JSON.parse(raw!) as { latest: string; lastUpdate: number };
        expect(parsed.latest).toBe("0.0.0");
        expect(parsed.lastUpdate).toBeGreaterThanOrEqual(startedBefore);
      }
      expect(harness.commands.at(-1), testCase.name).toMatch(
        /\/node_modules\/\.bin\/(astro dev|vite) --config /,
      );
    }
  });

  it("stages only changed files on warm full updates, skips unchanged binaries, sends requireExpected, and falls back to full on markerMismatch", async () => {
    const harness = createSession("ready");
    const imageBytes = new Uint8Array(64).fill(0x42);
    imageBytes.set([0x89, 0x50, 0x4e, 0x47]);
    const imageDigest = createHash("sha256").update(imageBytes).digest("hex");
    const binaryFile = {
      path: "public/images/hero.png",
      binary: { digest: imageDigest, sizeBytes: imageBytes.byteLength },
    };
    let loads = 0;
    const loadBinary = async () => {
      loads += 1;
      return imageBytes;
    };

    // Start 1: cold full layout loads the binary once.
    const first = await startWith(harness, {
      files: [...THEME, binaryFile] as never,
      loadBinary,
    });
    expect(first.ok, !first.ok ? first.errorMessage : "").toBe(true);
    expect(loads).toBe(1);

    // Record fence `op: "start"` requests from subsequent starts.
    const fencedStarts: Array<{
      files: readonly string[];
      requireExpected?: boolean;
    }> = [];
    let mismatchOnce = false;
    const ownExec = harness.session.exec.bind(harness.session);
    (harness.session as { exec: PreviewServerSession["exec"] }).exec = async (
      command,
    ) => {
      const parsed = parseFenceCommand(command, harness.written);
      if (parsed?.request.op === "start") {
        const req = parsed.request;
        fencedStarts.push({
          files: req.files,
          requireExpected: req.marker.requireExpected,
        });
        if (mismatchOnce) {
          mismatchOnce = false;
          return {
            success: true,
            exitCode: 0,
            stdout: JSON.stringify({
              refused: [],
              changed: [],
              unchanged: [],
              committed: false,
              markerMismatch: true,
            }),
            stderr: "",
          };
        }
      }
      return ownExec(command);
    };

    // Start 2: warm full update changing only 1 non-content file.
    const second = await startWith(harness, {
      files: [
        ...THEME,
        { path: "public/icons/README.md", content: "updated once\n" },
        binaryFile,
      ] as never,
      loadBinary,
    });
    expect(second.ok, !second.ok ? second.errorMessage : "").toBe(true);
    expect(loads).toBe(1);
    expect(fencedStarts).toHaveLength(1);
    expect(fencedStarts[0]!.requireExpected).toBe(true);
    expect(fencedStarts[0]!.files).toEqual(["public/icons/README.md"]);
    expect(fencedStarts[0]!.files).not.toContain("public/images/hero.png");

    // Start 3: markerMismatch forces a full fallback without requireExpected.
    fencedStarts.length = 0;
    mismatchOnce = true;
    const third = await startWith(harness, {
      files: [
        ...THEME,
        { path: "public/icons/README.md", content: "updated twice\n" },
        binaryFile,
      ] as never,
      loadBinary,
    });
    expect(third.ok, !third.ok ? third.errorMessage : "").toBe(true);
    expect(loads).toBe(2);
    expect(fencedStarts).toHaveLength(2);
    expect(fencedStarts[0]!.requireExpected).toBe(true);
    expect(fencedStarts[1]!.requireExpected).toBeUndefined();
    expect(fencedStarts[1]!.files).toContain("public/images/hero.png");
  });
});
