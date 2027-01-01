import type { BuildPreviewArtifactFile } from "./build-preview-artifact";
import {
  BUILD_PREVIEW_PULL_SCRIPT,
  type BuildPreviewPullList,
} from "./build-preview-pull";
import {
  BuildPreviewArtifactReadError,
  BuildPreviewInstanceUnavailableError,
  type BuildPreviewInstanceStart,
  type BuildPreviewServer,
} from "./build-preview-server.types";
import { bytesToBase64 } from "./build-preview-wire";
import {
  sandboxPackedWriter,
  shellSingleQuote,
} from "@/lib/storefront/compiler/sandbox-file-writer";
import { readStoredArtifactBody } from "@/lib/storefront/compiler/stored-artifact-object";
import { QUIET_CLOUDFLARE_TOOLS_ENV, SANDBOX_PLATFORM_WRANGLER_BIN } from "@/lib/storefront/theme-framework/theme-toolchains";
import {
  BUILD_PREVIEW_D1_MIGRATIONS_ENV,
  buildPreviewD1MigrationsArgs,
} from "@/lib/storefront/site-bindings/site-binding-preview";

/**
 * The container `BuildPreviewServer` transport.
 *
 * One container per capability, under `BuildPreviewSandbox` (never the Live
 * Preview's class or the build class), named `bp-<capability id>`. The build's
 * files are laid out the way the release deployer lays them out and run with
 * the `wrangler` already in the image, so the Worker answers exactly as a
 * deployment of the same files would. Nothing of Morph's environment is
 * passed to the process; the container has no internet, and its one reachable
 * thing — its own content — is answered by its class's outbound policy
 * (`build-preview-egress.ts`). It sleeps after `sleepAfter` without a
 * request, and the next request starts it again through Core.
 *
 * The Worker's modules go from storage to the container a bounded few at a
 * time: a large one as a stream cut into parts, small ones read ahead and sent
 * several to a call (`sandboxPackedWriter`), so this isolate holds a bounded
 * number of bytes whatever the build's size. The static files, which may be
 * hundreds of megabytes, the container fetches itself meanwhile
 * (`build-preview-pull.ts`).
 */

export const BUILD_PREVIEW_CONTAINER_PORT = 8788;
const ROOT = "/workspace/build-preview";
/**
 * How much of a restore is under way at once, in an isolate of 128 MB: small
 * files being read, and packs being sent (3 MB each, with its base64).
 */
export const BUILD_PREVIEW_READ_AHEAD_FILES = 12;
const READ_AHEAD_BYTES = 8 * 1024 * 1024;
const READ_AHEAD_FILE_BYTES = 1024 * 1024;
const PACKS_AT_ONCE = 3;
/**
 * Where a large file's parts wait to be joined; never inside `ROOT`. Each
 * restore has a directory of its own, `PARTS.<its id>`.
 */
const PARTS = "/workspace/build-preview.parts";
// Letters, digits and combining marks of any script (a page named in
// Chinese is a file named in Chinese), a space, and the punctuation build
// tools and authors put in file names (`react+[...].mjs`, `photo (1).png`).
// Every path is single-quoted where a shell reads it; no quote, `$`, `;`,
// backslash or control character all the same, none a URL gives a meaning
// to, and none that does not show, as a collection item's slug allows none.
const SAFE_PATH = /^[\p{L}\p{N}\p{M} ._@/+~,=!&()[\]-]+$/u;
const INVISIBLE_CHARACTER = /\p{Default_Ignorable_Code_Point}/u;

export function buildPreviewSandboxName(instanceId: string): string {
  return `bp-${instanceId}`.toLowerCase();
}

type BuildPreviewSandboxProcess = Readonly<{
  id?: string;
  command?: string;
  status?: string;
  /** The SDK's process-aware readiness check, from inside the container. */
  waitForPort?(
    port: number,
    options?: { mode?: "tcp" | "http"; timeout?: number },
  ): Promise<void>;
}>;

/** The sandbox surface this transport uses. */
export type BuildPreviewSandboxSession = Readonly<{
  /** Absent on `BuildPreviewSandbox`, where every other host is refused. */
  setSite?(storefrontId: string): Promise<void>;
  exec(command: string): Promise<{ success: boolean; stderr?: string }>;
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
  /**
   * Never pass `onOutput` or `onExit`: `@cloudflare/sandbox` opens an
   * uncancellable `streamProcessLogs` RPC stream when either is set, keeping
   * `ContainerControlClient` busy and `inflightRequests > 0` for the life of
   * the dev server so `sleepAfter` can never expire.
   */
  startProcess(
    command: string,
    options?: {
      env?: Record<string, string>;
    },
  ): Promise<{
    id?: string;
    /** The SDK's process-aware readiness check, from inside the container. */
    waitForPort?(
      port: number,
      options?: { mode?: "tcp" | "http"; timeout?: number },
    ): Promise<void>;
  }>;
  getProcessLogs?(
    processId: string,
  ): Promise<{ stdout?: string; stderr?: string }>;
  killProcess?(processId: string): Promise<void>;
  listProcesses(): Promise<ReadonlyArray<BuildPreviewSandboxProcess>>;
  containerFetch(request: Request, port: number): Promise<Response>;
  setSleepAfter?(value: string | number): Promise<void>;
  destroy(): Promise<void>;
}>;

export type BuildPreviewSandboxProvider = Readonly<{
  getSandbox(name: string): Promise<BuildPreviewSandboxSession>;
}>;

function safePath(path: string): string {
  const relative = path.replace(/^\/+/, "");
  if (
    !SAFE_PATH.test(relative) ||
    INVISIBLE_CHARACTER.test(relative) ||
    relative.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw new Error(`BUILD_PREVIEW_PATH_UNSAFE: "${path}"`);
  }
  return relative;
}

function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

/** The preview's process among these, other than `except`. */
function serving(
  processes: ReadonlyArray<BuildPreviewSandboxProcess>,
  except?: string,
): BuildPreviewSandboxProcess | undefined {
  return processes.find(
    (process) =>
      process.command === BUILD_PREVIEW_CONTAINER_COMMAND &&
      (process.status === "running" || process.status === "starting") &&
      (except === undefined || process.id !== except),
  );
}

/**
 * Files with their bytes, in order, small ones read before their turn. A file
 * over `READ_AHEAD_FILE_BYTES` is opened when its turn comes and stays a
 * stream, so what is held is bounded by the constants above.
 */
async function* readAhead<
  Entry extends { file: Pick<BuildPreviewArtifactFile, "open" | "sizeBytes"> },
>(entries: readonly Entry[]) {
  const ahead: Array<{ entry: Entry; bytes: Promise<Uint8Array> | null }> = [];
  let aheadBytes = 0;
  let next = 0;
  while (next < entries.length || ahead.length > 0) {
    while (
      next < entries.length &&
      ahead.length < BUILD_PREVIEW_READ_AHEAD_FILES &&
      aheadBytes < READ_AHEAD_BYTES
    ) {
      const entry = entries[next++]!;
      const small = entry.file.sizeBytes <= READ_AHEAD_FILE_BYTES;
      const bytes = small
        ? entry.file.open().then((body) => readStoredArtifactBody(body))
        : null;
      // Reported when its turn comes; until then it is not unhandled.
      bytes?.catch(() => undefined);
      if (small) aheadBytes += entry.file.sizeBytes;
      ahead.push({ entry, bytes });
    }
    const { entry, bytes } = ahead.shift()!;
    const body = bytes ? await bytes : await entry.file.open();
    if (bytes) aheadBytes -= entry.file.sizeBytes;
    yield { entry, body };
  }
}

// The platform's Wrangler, by its absolute path: never a Theme toolchain's,
// and not whatever `wrangler` the PATH would find.
export const BUILD_PREVIEW_CONTAINER_COMMAND = `${SANDBOX_PLATFORM_WRANGLER_BIN} dev --config ${ROOT}/server/wrangler.json --ip 0.0.0.0 --port ${BUILD_PREVIEW_CONTAINER_PORT} --show-interactive-dev-session=false`;

/**
 * The site's D1 migrations, applied by the platform's Wrangler to the local
 * state `wrangler dev` then opens with the same config
 * (`server/.wrangler/state`), with an environment of its own: `env -i`, so
 * nothing of the container's but `PATH` (theme-owned-bindings-plan.md 3 f).
 * Run in a restore's own stage: the state lies beside the config and moves
 * with it, so the tree that is served has its database whole.
 */
export function buildPreviewD1MigrationsCommand(
  binding: string,
  stage: string,
): string {
  const server = `${stage}/server`;
  const env = Object.entries(BUILD_PREVIEW_D1_MIGRATIONS_ENV)
    .map(([name, value]) => `${name}=${shellSingleQuote(value)}`)
    .join(" ");
  const args = buildPreviewD1MigrationsArgs(`${server}/wrangler.json`, binding)
    .map(shellSingleQuote)
    .join(" ");
  return `cd ${shellSingleQuote(server)} && env -i PATH="$PATH" HOME=/tmp ${env} ${SANDBOX_PLATFORM_WRANGLER_BIN} ${args}`;
}

/**
 * The one command that makes a staged tree the served one, or lets it go.
 *
 * Requests for one Build Preview can restore it at once, from one isolate or
 * from several, and nothing in an isolate's memory is shared between them
 * (nor may it be: a promise one request made is not another's to wait on).
 * What they do share is the container, so the decision is made there, in
 * one command: the first whole stage takes `ROOT`'s name by one rename, and
 * every later one is dropped. `ROOT` therefore appears whole or not at all,
 * and once there it is never removed, replaced or written to by a restore,
 * whether the process reading it is running, starting or yet to be asked
 * for. A later stage holds the same files: a container belongs to one
 * capability, and a capability to one build for as long as it lives.
 *
 * It does not ask whether the preview's process is alive. The SDK's process
 * list is another call, with a gap between its answer and the move; and
 * `/proc` is not this container's alone where workerd runs containers
 * locally (they share the host's process ids), so a second preview found
 * the first one's process there and never laid out its own files.
 *
 * A rename onto `ROOT` fails once `ROOT` holds files, so of two restores
 * that both found no `ROOT`, the second finds it on failing and drops its
 * stage. Failing with no `ROOT` there fails the command.
 */
export function buildPreviewPromoteCommand(stage: string): string {
  const staged = shellSingleQuote(stage);
  return `if [ -d ${ROOT} ]; then rm -rf ${staged}; else mv -T ${staged} ${ROOT} 2>/dev/null || { [ -d ${ROOT} ] && rm -rf ${staged}; }; fi`;
}

export class CloudflareSandboxBuildPreviewServer implements BuildPreviewServer {
  readonly kind = "cloudflare-sandbox" as const;

  constructor(
    private readonly options: Readonly<{
      provider: BuildPreviewSandboxProvider;
      readyTimeoutMs?: number;
      sleepAfter?: string;
      /** Before asking a container that failed to start a second time. */
      startRetryDelayMs?: number;
      /** Where a finished start's times are recorded; `console.info` unless given. */
      log?: (line: string) => void;
    }>,
  ) {}

  private session(instanceId: string) {
    return this.options.provider.getSandbox(
      buildPreviewSandboxName(instanceId),
    );
  }

  /**
   * The first call to reach the container, so the one that starts it. The
   * platform's start can fail transiently — a local run saw "Container failed
   * to start" three seconds in, and the very next request started the same
   * container without trouble — so it is asked once more before the request
   * is told the instance is unavailable. Listing is a read; asking twice
   * changes nothing.
   */
  private async listProcesses(session: BuildPreviewSandboxSession) {
    try {
      return await session.listProcesses();
    } catch {
      await new Promise((resolve) =>
        setTimeout(resolve, this.options.startRetryDelayMs ?? 1_000),
      );
    }
    try {
      return await session.listProcesses();
    } catch (error) {
      throw new BuildPreviewInstanceUnavailableError(
        `BUILD_PREVIEW_CONTAINER_UNAVAILABLE: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
  }

  private async running(session: BuildPreviewSandboxSession) {
    return serving(await this.listProcesses(session));
  }

  async start(input: BuildPreviewInstanceStart): Promise<void> {
    // How long each step took, recorded once the preview serves.
    const startedAt = Date.now();
    const took: Record<string, number> = {};
    const timed = async <T>(step: string, work: Promise<T>): Promise<T> => {
      const from = Date.now();
      const result = await work;
      took[step] = Date.now() - from;
      return result;
    };
    const session = await this.session(input.instanceId);
    if (await timed("container", this.running(session))) return;
    if (input.storefrontId) await session.setSite?.(input.storefrontId);

    // Every path is checked before anything is written or read.
    const modules = input.artifact.modules.map((file) => ({
      path: `server/${safePath(file.path)}`,
      file,
    }));
    const assets = input.artifact.assets.map((file) => ({
      path: `client/${safePath(file.path)}`,
      file,
    }));
    // The site's D1 migration files, beside the Worker config that names
    // their directory; written with the modules.
    const migrations = (input.artifact.siteD1Migrations?.files ?? []).map(
      (file) => ({ path: `server/${safePath(file.path)}`, file }),
    );
    const platformFiles = [
      {
        path: "server/wrangler.json",
        text: `${JSON.stringify(input.artifact.workerConfig, null, 2)}\n`,
      },
      { path: "client/_headers", text: input.artifact.headersFile },
    ];
    // This restore's own stage and parts, beside `ROOT` and never in it.
    // Another request may be restoring the same preview into the same
    // container at this moment, from this isolate or another, and neither
    // touches what the other is writing. What a request that was cancelled
    // leaves behind stays until the container sleeps: sweeping
    // `${ROOT}.*` here would remove a live restore's files.
    const restoreId = crypto.randomUUID();
    const stage = `${ROOT}.${restoreId}`;
    const parts = `${PARTS}.${restoreId}`;
    const discard = () =>
      session
        .exec(`rm -rf ${shellSingleQuote(parts)} ${shellSingleQuote(stage)}`)
        .catch(() => {});
    const directories = [
      ...new Set(
        [...modules, ...migrations, ...assets, ...platformFiles].map(
          (entry) => `${stage}/${dirname(entry.path)}`,
        ),
      ),
    ];
    const prepared = await session.exec(
      `mkdir -p ${[parts, ...directories].map(shellSingleQuote).join(" ")}`,
    );
    if (!prepared.success) {
      await discard();
      throw new Error(
        `BUILD_PREVIEW_CONTAINER_PREPARE: ${prepared.stderr ?? "mkdir failed"}`,
      );
    }
    // Small files wait in a pack for the call that carries them, and each is
    // checked in the container against the manifest's SHA-256.
    const writer = sandboxPackedWriter(session, {
      partsDirectory: parts,
      flushConcurrency: PACKS_AT_ONCE,
    });
    const writeStored = async (entries: readonly (typeof modules)[number][]) => {
      for await (const { entry, body } of readAhead(entries)) {
        await writer.write({
          path: `${stage}/${entry.path}`,
          body,
          sizeBytes: entry.file.sizeBytes,
          sha256: entry.file.sha256,
        });
      }
    };
    const writeText = (entry: (typeof platformFiles)[number]) =>
      session.writeFile(
        `${stage}/${entry.path}`,
        bytesToBase64(new TextEncoder().encode(entry.text)),
        { encoding: "base64" },
      );
    const pullAssets = async () => {
      if (assets.length === 0) return;
      const list: BuildPreviewPullList = {
        origin: `http://${new URL(input.contentOrigin).hostname}`,
        root: `${stage}/client`,
        files: assets.map(({ path, file }) => ({
          path: path.slice("client".length),
          sizeBytes: file.sizeBytes,
          sha256: file.sha256.toLowerCase(),
        })),
      };
      const script = `${parts}/pull.mjs`;
      const listed = `${parts}/files.json`;
      const write = (path: string, text: string) =>
        session.writeFile(path, bytesToBase64(new TextEncoder().encode(text)), {
          encoding: "base64",
        });
      await write(script, BUILD_PREVIEW_PULL_SCRIPT);
      await write(listed, JSON.stringify(list));
      const pulled = await session.exec(
        `node ${shellSingleQuote(script)} ${shellSingleQuote(listed)}`,
      );
      if (pulled.success) return;
      const said = (pulled.stderr ?? "").trim().slice(-600);
      const reason = /^(ARTIFACT_UNREADABLE|ARTIFACT_INTEGRITY): /m.exec(said);
      throw reason
        ? new BuildPreviewArtifactReadError(
            reason[1] as BuildPreviewArtifactReadError["reason"],
            said,
          )
        : new Error(`BUILD_PREVIEW_CONTAINER_FILES: ${said}`);
    };
    const pulling = timed("assets", pullAssets());
    // The site's D1 migrations, to the empty local database of this stage,
    // while the static files are still arriving. A failing file fails the
    // start, named.
    const d1 = input.artifact.siteD1Migrations;
    let migrating: Promise<void> = Promise.resolve();
    const migrate = async () => {
      if (!d1) return;
      const migrated = await timed(
        "migrations",
        session.exec(buildPreviewD1MigrationsCommand(d1.binding, stage)),
      );
      if (!migrated.success) {
        throw new Error(
          `SITE_D1_MIGRATION_FAILED: ${d1.binding}: ${(migrated.stderr ?? "").slice(-1_500)}`,
        );
      }
    };
    // Reported below, when its turn comes; until then it is not unhandled.
    pulling.catch(() => undefined);
    try {
      await timed(
        "modules",
        (async () => {
          await writeStored(modules);
          await writeStored(migrations);
          await writer.flush();
          await writeText(platformFiles[0]!);
        })(),
      );
      migrating = migrate();
      migrating.catch(() => undefined);
      await pulling;
      await migrating;
      await writeText(platformFiles[1]!);
    } catch (error) {
      // Nothing still on its way may land in what is about to be removed.
      await writer.drain();
      await Promise.allSettled([pulling, migrating]);
      await discard();
      // Another request may have the preview serving meanwhile.
      if (await this.running(session).catch(() => undefined)) return;
      throw error;
    }
    await session.exec(`rm -rf ${shellSingleQuote(parts)}`).catch(() => {});

    // Whole and checked: now, and only now, it may become the served tree.
    const promoted = await session.exec(buildPreviewPromoteCommand(stage));
    if (!promoted.success) {
      await discard();
      throw new Error(
        `BUILD_PREVIEW_CONTAINER_PROMOTE: ${promoted.stderr ?? "the restored files were not put in place"}`,
      );
    }
    // Another request may have laid out `ROOT` first and started the
    // process since; a second process would only lose the port.
    if (await this.running(session)) return;

    const processAt = Date.now();
    let settle!: (outcome: "ready" | Error) => void;
    const outcome = new Promise<"ready" | Error>((resolve) => {
      settle = resolve;
    });
    const timeoutMs = this.options.readyTimeoutMs ?? 60_000;
    const timer = setTimeout(
      () => settle(new Error("BUILD_PREVIEW_CONTAINER_TIMEOUT")),
      timeoutMs,
    );
    let processId: string | undefined;
    try {
      // The command names `ROOT` by its absolute path, never a stage.
      // Readiness uses `waitForPort` only — no `onOutput`/`onExit` callbacks,
      // which would keep an RPC log stream open and block `sleepAfter`.
      const process = await session.startProcess(
        BUILD_PREVIEW_CONTAINER_COMMAND,
        {
          // Nothing of Morph's environment: no credential, no binding. The
          // site's own secrets are as `siteEnv` gives them.
          env: {
            ...input.siteEnv,
            ...QUIET_CLOUDFLARE_TOOLS_ENV,
            NODE_ENV: "production",
          },
        },
      );
      processId = process.id;
      // Readiness by the port, not by the log: a real container does not
      // promise to deliver a background process's output while this request
      // waits (the Live Preview transport found the same), so the first real
      // run waited out its timeout with an empty log. TCP only — an HTTP
      // probe would run the Theme's own code.
      if (!process.waitForPort) {
        settle(new Error("BUILD_PREVIEW_CONTAINER_PORT_CHECK_UNAVAILABLE"));
      } else {
        void process
          .waitForPort(BUILD_PREVIEW_CONTAINER_PORT, {
            mode: "tcp",
            timeout: timeoutMs,
          })
          .then(
            () => settle("ready"),
            (error: unknown) =>
              settle(
                error instanceof Error
                  ? error
                  : new Error("BUILD_PREVIEW_CONTAINER_PORT"),
              ),
          );
      }
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
    }
    const result = await outcome;
    clearTimeout(timer);
    if (result !== "ready") {
      // What the process itself said, read back on demand via getProcessLogs
      // so a failure here names its cause without keeping a stream open.
      const logs = processId
        ? await session.getProcessLogs?.(processId).catch(() => null)
        : null;
      const said = `${logs?.stdout ?? ""}${logs?.stderr ?? ""}`.trim();
      if (processId) await session.killProcess?.(processId).catch(() => {});
      // Two requests can each find nothing running and each ask for a
      // process; one takes the port and the other's exits. When the
      // preview's process is there under another id, this request has
      // what it came for, as it would had it arrived a moment later.
      const others = await session.listProcesses().catch(() => []);
      if (serving(others, processId)) return;
      throw new Error(
        `${result.message}${said ? `: ${said.slice(-600)}` : ""}`,
      );
    }
    await session.setSleepAfter?.(this.options.sleepAfter ?? "3m");
    (this.options.log ?? ((line: string) => console.info(line)))(
      `[build-preview-start] ${JSON.stringify({
        buildId: input.artifact.buildId,
        files: assets.length,
        bytes: assets.reduce((sum, { file }) => sum + file.sizeBytes, 0),
        ms: {
          ...took,
          worker: Date.now() - processAt,
          total: Date.now() - startedAt,
        },
      })}`,
    );
  }

  async fetch(instanceId: string, request: Request): Promise<Response | null> {
    const session = await this.session(instanceId);
    const process = await this.running(session);
    if (!process) return null;
    // The process is there before its port opens, and another request may have
    // started it a moment ago; asked too early, the SDK answers its own 500.
    try {
      await process.waitForPort?.(BUILD_PREVIEW_CONTAINER_PORT, {
        mode: "tcp",
        timeout: this.options.readyTimeoutMs ?? 60_000,
      });
    } catch (error) {
      if (!(await this.running(session))) return null;
      throw error;
    }
    return session.containerFetch(request, BUILD_PREVIEW_CONTAINER_PORT);
  }

  async stop(instanceId: string): Promise<void> {
    const session = await this.session(instanceId);
    await session.destroy();
  }
}
