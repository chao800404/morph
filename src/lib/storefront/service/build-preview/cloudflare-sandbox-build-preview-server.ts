import {
  BuildPreviewInstanceUnavailableError,
  type BuildPreviewInstanceStart,
  type BuildPreviewServer,
} from "./build-preview-server.types";
import { bytesToBase64 } from "./build-preview-wire";
import { sandboxPackedWriter } from "@/lib/storefront/compiler/sandbox-file-writer";
import { SANDBOX_PLATFORM_WRANGLER_BIN } from "@/lib/storefront/theme-framework/theme-toolchains";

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
 * The build's files go from storage to the container one at a time, a large
 * one as a stream cut into parts and small ones several to a call
 * (`sandboxPackedWriter`): this isolate holds about one part's bytes,
 * whatever the build's size, and a start of 5000 files makes a few hundred
 * calls to the container rather than 5000, beside the 5000 to storage.
 */

export const BUILD_PREVIEW_CONTAINER_PORT = 8788;
const ROOT = "/workspace/build-preview";
/** Where a large file's parts wait to be joined; never inside `ROOT`. */
const PARTS = "/workspace/build-preview.parts";
const READY_MARKER = "Ready on";
const SAFE_PATH = /^[A-Za-z0-9._@/-]+$/;

export function buildPreviewSandboxName(instanceId: string): string {
  return `bp-${instanceId}`.toLowerCase();
}

/**
 * Single-flight restores per container name within an isolate.
 *
 * `createBuildPreviewServer` constructs a fresh server instance per request,
 * so this map lives at module scope: concurrent requests for the same Build
 * Preview container wait on the one in-flight restore and reuse its result
 * instead of racing `rm -rf` / `pack-0` against each other. Always cleared in
 * `finally` so a failed or timed-out restore never blocks a later retry.
 */
const inFlightStarts = new Map<string, Promise<void>>();

/** The sandbox surface this transport uses. */
export type BuildPreviewSandboxSession = Readonly<{
  exec(command: string): Promise<{ success: boolean; stderr?: string }>;
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
  startProcess(
    command: string,
    options?: {
      env?: Record<string, string>;
      onOutput?: (stream: "stdout" | "stderr", data: string) => void;
      onExit?: (code: number | null) => void;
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
  listProcesses(): Promise<
    ReadonlyArray<{ id?: string; command?: string; status?: string }>
  >;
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
    relative.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw new Error(`BUILD_PREVIEW_PATH_UNSAFE: "${path}"`);
  }
  return relative;
}

function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

// The platform's Wrangler, by its absolute path: never a Theme toolchain's,
// and not whatever `wrangler` the PATH would find.
export const BUILD_PREVIEW_CONTAINER_COMMAND = `${SANDBOX_PLATFORM_WRANGLER_BIN} dev --config ${ROOT}/server/wrangler.json --ip 0.0.0.0 --port ${BUILD_PREVIEW_CONTAINER_PORT} --show-interactive-dev-session=false`;

export class CloudflareSandboxBuildPreviewServer implements BuildPreviewServer {
  readonly kind = "cloudflare-sandbox" as const;

  constructor(
    private readonly options: Readonly<{
      provider: BuildPreviewSandboxProvider;
      readyTimeoutMs?: number;
      sleepAfter?: string;
      /** Before asking a container that failed to start a second time. */
      startRetryDelayMs?: number;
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
    const processes = await this.listProcesses(session);
    return processes.some(
      (process) =>
        process.command === BUILD_PREVIEW_CONTAINER_COMMAND &&
        (process.status === "running" || process.status === "starting"),
    );
  }

  async start(input: BuildPreviewInstanceStart): Promise<void> {
    const key = buildPreviewSandboxName(input.instanceId);
    const existing = inFlightStarts.get(key);
    if (existing) return existing;
    const promise = this.startOnce(input);
    inFlightStarts.set(key, promise);
    try {
      await promise;
    } finally {
      if (inFlightStarts.get(key) === promise) {
        inFlightStarts.delete(key);
      }
    }
  }

  private async startOnce(input: BuildPreviewInstanceStart): Promise<void> {
    const session = await this.session(input.instanceId);
    if (await this.running(session)) return;

    // Every path is checked before anything is written or read.
    const modules = input.artifact.modules.map((file) => ({
      path: `server/${safePath(file.path)}`,
      file,
    }));
    const assets = input.artifact.assets.map((file) => ({
      path: `client/${safePath(file.path)}`,
      file,
    }));
    const platformFiles = [
      {
        path: "server/wrangler.json",
        text: `${JSON.stringify(input.artifact.workerConfig, null, 2)}\n`,
      },
      { path: "client/_headers", text: input.artifact.headersFile },
    ];
    const directories = [
      ...new Set(
        [...modules, ...assets, ...platformFiles].map(
          (entry) => `${ROOT}/${dirname(entry.path)}`,
        ),
      ),
    ];
    // Unique staging parts directory per restore so even cross-isolate
    // concurrent restores cannot wipe each other's `pack-0`.
    const parts = `${PARTS}.${crypto.randomUUID()}`;
    const prepared = await session.exec(
      `rm -rf ${ROOT} && mkdir -p '${parts}' ${directories.map((dir) => `'${dir}'`).join(" ")}`,
    );
    if (!prepared.success) {
      throw new Error(
        `BUILD_PREVIEW_CONTAINER_PREPARE: ${prepared.stderr ?? "mkdir failed"}`,
      );
    }
    // One file at a time, in the order the artifact's files are opened in:
    // modules, then assets. A file is opened, read to its end and let go
    // before the next is touched; small ones wait in a pack for the call
    // that carries them, and each is checked in the container against the
    // manifest's SHA-256.
    const writer = sandboxPackedWriter(session, { partsDirectory: parts });
    const writeStored = async (entry: (typeof modules)[number]) =>
      writer.write({
        path: `${ROOT}/${entry.path}`,
        body: await entry.file.open(),
        sizeBytes: entry.file.sizeBytes,
        sha256: entry.file.sha256,
      });
    const writeText = (entry: (typeof platformFiles)[number]) =>
      session.writeFile(
        `${ROOT}/${entry.path}`,
        bytesToBase64(new TextEncoder().encode(entry.text)),
        { encoding: "base64" },
      );
    try {
      for (const entry of modules) await writeStored(entry);
      await writer.flush();
      await writeText(platformFiles[0]!);
      for (const entry of assets) await writeStored(entry);
      await writer.flush();
      await writeText(platformFiles[1]!);
    } finally {
      await session.exec(`rm -rf '${parts}'`).catch(() => {});
    }

    let output = "";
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
      const process = await session.startProcess(
        BUILD_PREVIEW_CONTAINER_COMMAND,
        {
          // Nothing of Morph's environment: no credential, no binding.
          env: { WRANGLER_SEND_METRICS: "false", NODE_ENV: "production" },
          onOutput: (_stream, data) => {
            output = `${output}${data}`.slice(-4_000);
            if (output.includes(READY_MARKER)) settle("ready");
          },
          onExit: (code) =>
            settle(new Error(`BUILD_PREVIEW_CONTAINER_EXITED: ${code}`)),
        },
      );
      processId = process.id;
      // Readiness by the port, not by the log: a real container does not
      // promise to deliver a background process's output while this request
      // waits (the Live Preview transport found the same), so the first real
      // run waited out its timeout with an empty log. TCP only — an HTTP
      // probe would run the Theme's own code.
      void process
        .waitForPort?.(BUILD_PREVIEW_CONTAINER_PORT, {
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
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
    }
    const result = await outcome;
    clearTimeout(timer);
    if (result !== "ready") {
      // What the process itself said, read back rather than relied on from
      // the callback, so a failure here names its cause.
      const logs = processId
        ? await session.getProcessLogs?.(processId).catch(() => null)
        : null;
      const said =
        `${logs?.stdout ?? ""}${logs?.stderr ?? ""}`.trim() || output.trim();
      if (processId) await session.killProcess?.(processId).catch(() => {});
      throw new Error(
        `${result.message}${said ? `: ${said.slice(-600)}` : ""}`,
      );
    }
    await session.setSleepAfter?.(this.options.sleepAfter ?? "10m");
  }

  async fetch(instanceId: string, request: Request): Promise<Response | null> {
    const session = await this.session(instanceId);
    if (!(await this.running(session))) return null;
    return session.containerFetch(request, BUILD_PREVIEW_CONTAINER_PORT);
  }

  async stop(instanceId: string): Promise<void> {
    const session = await this.session(instanceId);
    await session.destroy();
  }
}
