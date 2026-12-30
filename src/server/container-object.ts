import { DurableObject } from "cloudflare:workers";
import {
  ContainerFileTransfers,
  type ContainerTransferFile,
} from "@/lib/storefront/service/container-file-transfer";
import type {
  ContainerExecProcess,
  ContainerInstance,
  ContainerSource,
  ContainerStart,
  PlatformContainer,
} from "./container-platform";
import {
  killProcessCommand,
  listProcessesCommand,
  newPreviewProcessId,
  parseProcessList,
  type PreviewProcessRecord,
  PROCESS_PORT_EXITED,
  processLogCommand,
  startProcessCommand,
  waitForPortCommand,
} from "./preview-container-processes";
import { parseSleepAfterMs } from "./preview-idle";
import { reservePreviewTunnelSlots } from "./preview-tunnel";

/** The name wrangler.jsonc gives each class's image. */
const IMAGE = "sandbox";
const WORKSPACE = "/workspace";
const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** `exec` gives a process what is listed in `settings` and a PATH. */
export const CONTAINER_HOME = { HOME: "/root" } as const;
/**
 * For a container whose HTTPS is intercepted: the certificate is the one it
 * is intercepted with, so a request reaches the refusal instead of failing
 * its handshake.
 */
export const INTERCEPTED_CONTAINER_ENV = {
  ...CONTAINER_HOME,
  NODE_EXTRA_CA_CERTS: CA,
  SSL_CERT_FILE: CA,
  CURL_CA_BUNDLE: CA,
  REQUESTS_CA_BUNDLE: CA,
  GIT_SSL_CAINFO: CA,
} as const;

const START_LIMIT_MS = 120_000;
const IDLE_CHECK_MS = 60_000;
/** The platform's own stop, should this object's alarm ever not run. */
const INACTIVITY_MARGIN_MS = 5 * 60_000;
const PORT_WAIT_LIMIT_S = 600;
/** Far more than reading, writing or listing files takes. */
export const FILE_COMMAND_LIMIT_MS = 15_000;
/** `startProcess` waits up to ten seconds for the process's id. */
const PROCESS_START_LIMIT_MS = 30_000;
/** What a command's own time limit is given on top to end and answer in. */
const COMMAND_ANSWER_MARGIN_MS = 15_000;
const READ_AS_STREAM_BYTES = 16 * 1024 * 1024;

/**
 * Holds a command back until its output is read: `run` writes the line it
 * waits for, and the runtime takes that only after it began to read.
 *
 * `wrangler dev` asks Docker how a command is doing before it reads anything
 * of it. A command that wrote about 1.5 MB and ended by then (measured
 * 2026-12-25: 1,520 and 1,600 KB) has Docker wait for its reader while
 * holding the lock that question needs. Neither gets on, and every later
 * request for the container waits behind them (moby/moby#53614).
 */
export const ONCE_READ = 'read -r _; exec "$@"';

/** Names one container: a port exposed in the one before is not this one's. */
const RUNTIME = "morph:container-runtime";
const SLEEP_AFTER = "morph:container-sleep-after";
/** The storefront whose code this container runs, said by Core alone. */
const SITE = "morph:container-site";

/** The platform's admission refusals, passed on as container-start-failure.ts reads them. */
export const ADMISSION_REFUSED =
  /there is no container instance that can be provided to this durable object|maximum number of running container instances exceeded/i;

export type ContainerSettings = Readonly<{
  /** Of its log lines. */
  scope: string;
  /** Whether a request nothing intercepts goes out. */
  enableInternet: boolean;
  env: Readonly<Record<string, string>>;
  instance: ContainerInstance;
}>;

type CommandResult = Readonly<{
  success: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

type CommandOptions = Readonly<{
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  timeoutMs?: number;
}>;

export type ContainerPortWait = Readonly<{
  /** `tcp` asks only whether the port takes a connection. */
  mode?: "tcp" | "http";
  path?: string;
  statusMin?: number;
  statusMax?: number;
  timeout?: number;
}>;

export const text = (bytes: ArrayBuffer | Uint8Array) =>
  new TextDecoder().decode(bytes);
export const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function plain(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** The runtime has not answered; what the command did is not known. */
class CommandStalledError extends Error {}

/**
 * A start that failed, with what the Sandbox SDK's error says of one: whether
 * the platform had no room, and is worth asking again, or the container
 * itself did not come up (sandbox-build-start.ts reads both).
 */
export class ContainerStartError extends Error {
  readonly code: "CONTAINER_UNAVAILABLE" | "INTERNAL_ERROR";
  readonly context: Readonly<{ retryable?: boolean; phase?: string }>;

  constructor(said: string, refused: boolean) {
    super(said);
    this.code = refused ? "CONTAINER_UNAVAILABLE" : "INTERNAL_ERROR";
    this.context = refused ? { retryable: true } : { phase: "startup" };
  }
}

/**
 * A Durable Object that runs one container of Morph's image, on the runtime's
 * own container API: starting and stopping it, its idle time, its commands,
 * files and background processes, and the stored files it may read before any
 * code that is not Morph's runs in it.
 *
 * What a kind of container may reach, how large it is and what it is for is
 * its class's: `PreviewContainer`, `BuildContainer`, `BuildPreviewContainer`.
 * The base calls `settings` and `guardEgress` from its constructor, so
 * neither may read a field of the class that gives it.
 */
export abstract class ContainerObject<Env> extends DurableObject<Env> {
  protected readonly container: PlatformContainer;
  protected starting: { stops: number; done: Promise<void> } | null = null;
  /** Raised by every stop, so a start knows it was stopped meanwhile. */
  protected stops = 0;
  /** The running container's `monitor`, by identity. */
  private watched: object | null = null;
  private stopped: Promise<string> = new Promise(() => {});
  private lastActivityAt = Date.now();
  /** Commands under way, each until when it may take. */
  private readonly commandsRunning = new Set<{ until: number }>();
  protected readonly fileTransfers = new ContainerFileTransfers();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.container = ctx.container as unknown as PlatformContainer;
    if (this.container.running) {
      // A container this object finds running: none of what is set beside it
      // is known to have outlived the object that started it.
      reservePreviewTunnelSlots(ctx.container);
      this.watch();
      void ctx.blockConcurrencyWhile(async () => {
        await this.guardEgress();
        await this.keepRunning();
      });
    }
  }

  protected abstract settings(): ContainerSettings;

  /**
   * Sets where the container's requests go. Asked before every start, so
   * before its first process runs, and again for one found running.
   */
  protected abstract guardEgress(): Promise<void>;

  /** The container ended, by itself or by a stop. */
  protected containerEnded(): void {}

  /** Throws where no container may be started any more. */
  protected refuseStart(): void {}

  /** How long the container is kept with nobody using it. */
  protected idleLimitMs(sleepAfterMs: number): number {
    return sleepAfterMs;
  }

  /** Asked every minute of a container in use: whether it has to go anyway. */
  protected async mustStop(): Promise<boolean> {
    return false;
  }

  protected log(action: string, fields: Record<string, unknown>): void {
    console.info(
      JSON.stringify({ scope: this.settings().scope, action, ...fields }),
    );
  }

  /** The class that answers this container's requests, told whose they are. */
  protected egress(name: string): Fetcher {
    const { exports } = this.ctx as unknown as {
      exports: Record<
        string,
        (options: { props: ContainerEgressProps }) => Fetcher
      >;
    };
    return exports[name]!({ props: { containerId: this.ctx.id.toString() } });
  }

  protected get image(): string {
    return this.container.images[IMAGE]!;
  }

  // --- starting and stopping -------------------------------------------

  protected markActivity(): void {
    this.lastActivityAt = Date.now();
  }

  private async sleepAfterMs(): Promise<number> {
    return parseSleepAfterMs(
      await this.ctx.storage.get<string | number>(SLEEP_AFTER),
    );
  }

  /** Asks the platform to keep the container a while past this object's own limit. */
  private async keepRunning(): Promise<void> {
    await this.container.setInactivityTimeout(
      (await this.sleepAfterMs()) + INACTIVITY_MARGIN_MS,
    );
    await this.ctx.storage.setAlarm(Date.now() + IDLE_CHECK_MS);
  }

  /** `running` only turns false once `monitor` was asked and answered. */
  private watch(): void {
    const container = {};
    this.watched = container;
    this.stopped = this.container.monitor().then(
      () => "the container stopped",
      (error: unknown) => message(error),
    );
    void this.stopped.then((reason) => {
      if (this.watched !== container) return;
      this.watched = null;
      this.fileTransfers.seal();
      this.containerEnded();
      this.log("stopped", { reason: reason.slice(0, 200) });
    });
  }

  protected async startFrom(
    source: ContainerSource,
    limitMs: number,
    stops: number,
    instance: ContainerInstance = this.settings().instance,
  ): Promise<void> {
    try {
      await this.ctx.storage.delete(RUNTIME);
      await this.guardEgress();
      if (stops !== this.stops) throw new Error("it was stopped meanwhile");
      const { enableInternet, env } = this.settings();
      const options: ContainerStart = {
        ...source,
        // Reaps what it is left with, and ends when asked. The image's own
        // entrypoint is the SDK's control server, which nothing here talks to.
        entrypoint: [
          "bash",
          "-c",
          "trap 'exit 0' TERM INT; while :; do sleep 86400 & wait $!; done",
        ],
        enableInternet,
        env,
        instance,
      };
      this.container.start(options);
      reservePreviewTunnelSlots(this.ctx.container);
      this.watch();
      await this.answers(limitMs);
    } catch (error) {
      await this.container.destroy().catch(() => undefined);
      const reason = message(error);
      const refused = ADMISSION_REFUSED.exec(reason)?.[0];
      const said = refused ?? `Container failed to start: ${reason}`;
      // A start somebody stopped did not fail: nothing tries it again.
      throw stops === this.stops
        ? new ContainerStartError(said, refused !== undefined)
        : new Error(said);
    }
    await this.ctx.storage.put(RUNTIME, crypto.randomUUID());
    if (stops !== this.stops) {
      throw new Error("Container failed to start: it was stopped meanwhile");
    }
    this.fileTransfers.containerStarted();
    this.markActivity();
    await this.keepRunning();
  }

  /** Resolves once the container runs a command. */
  private async answers(limitMs: number): Promise<void> {
    const deadline = Date.now() + limitMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer within ${limitMs} ms`)),
        limitMs,
      );
    });
    const ended = this.stopped.then((reason): never => {
      throw new Error(reason);
    });
    // Whichever loses the race may still reject later.
    ended.catch(() => undefined);
    gaveUp.catch(() => undefined);
    try {
      for (;;) {
        try {
          await Promise.race([this.run(["true"]), ended, gaveUp]);
          return;
        } catch (error) {
          // What the platform ended it with, not the command that found out.
          if (!this.container.running) await Promise.race([ended, gaveUp]);
          if (Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One start at a time; what asks meanwhile waits for it. A start that was
   * stopped is waited out, never joined: what asks after a stop starts anew.
   */
  protected async begin(
    start: (stops: number) => Promise<void>,
  ): Promise<void> {
    this.markActivity();
    while (this.starting && this.starting.stops !== this.stops) {
      await this.starting.done.catch(() => undefined);
    }
    if (!this.starting) {
      if (this.container.running) return;
      this.refuseStart();
      const stops = this.stops;
      this.starting = {
        stops,
        done: start(stops).finally(() => {
          this.starting = null;
        }),
      };
    }
    await this.starting.done;
  }

  protected ensureStarted(): Promise<void> {
    return this.begin((stops) => this.startImage(stops));
  }

  protected startImage(stops: number, limitMs = START_LIMIT_MS): Promise<void> {
    return this.startFrom({ image: this.image }, limitMs, stops);
  }

  async destroy(): Promise<void> {
    this.stops += 1;
    this.fileTransfers.seal();
    await this.ctx.storage.delete(RUNTIME);
    if (this.container.running) await this.container.destroy();
  }

  /** Of the running container alone; undefined once it was stopped. */
  protected runtime(): Promise<string | undefined> {
    return this.ctx.storage.get<string>(RUNTIME);
  }

  async getState(): Promise<{ status: "healthy" | "stopped" }> {
    return { status: this.container.running ? "healthy" : "stopped" };
  }

  /**
   * Whose site this container runs, said before any of its code does. What
   * the site may reach is decided by this, never by what a request says.
   */
  async setSite(storefrontId: string): Promise<void> {
    await this.ctx.storage.put(SITE, storefrontId);
  }

  async site(): Promise<string | null> {
    return (await this.ctx.storage.get<string>(SITE)) ?? null;
  }

  async setSleepAfter(sleepAfter: string | number): Promise<void> {
    this.markActivity();
    await this.ctx.storage.put(SLEEP_AFTER, sleepAfter);
  }

  /**
   * Stops a container nobody used for its sleep time. A command is use for as
   * long as it was said to take.
   */
  override async alarm(): Promise<void> {
    if (!this.container.running) return;
    if (this.starting) this.markActivity();
    const now = Date.now();
    const usedAt = [...this.commandsRunning].reduce(
      (last, { until }) => Math.max(last, Math.min(until, now)),
      this.lastActivityAt,
    );
    const idleMs = now - usedAt;
    const limitMs = this.idleLimitMs(await this.sleepAfterMs());
    if (idleMs >= limitMs) {
      this.log("idle", { idleMs, limitMs });
      return this.destroy();
    }
    if (!this.starting && (await this.mustStop())) return this.destroy();
    await this.keepRunning();
  }

  // --- commands and files ----------------------------------------------

  /**
   * One command and all it wrote. The runtime can stop handing its output on
   * and then answers only once the request is given up, so whoever knows how
   * long a command may take says so.
   */
  protected async run(
    argv: string[],
    options: Readonly<{
      cwd?: string;
      env?: Record<string, string>;
      input?: Uint8Array;
      limitMs?: number;
      /** It may write a lot: see `ONCE_READ`. */
      muchOutput?: boolean;
    }> = {},
  ): Promise<{ exitCode: number; stdout: ArrayBuffer; stderr: ArrayBuffer }> {
    const { input, env, limitMs, muchOutput, ...rest } = options;
    const stdin = [
      ...(muchOutput ? ["\n"] : []),
      ...(input ? [input as Uint8Array<ArrayBuffer>] : []),
    ];
    let process: ContainerExecProcess | undefined;
    const answered = (async () => {
      process = await this.container.exec(
        muchOutput ? ["bash", "-c", ONCE_READ, "morph", ...argv] : argv,
        {
          ...rest,
          env: { ...this.settings().env, ...env },
          ...(stdin.length ? { stdin: new Blob(stdin).stream() } : {}),
        },
      );
      const { exitCode, stdout, stderr } = await process.output();
      return { exitCode, stdout, stderr };
    })();
    if (limitMs === undefined) return answered;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        answered,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            answered.catch(() => undefined);
            try {
              process?.kill?.(9);
            } catch {
              // It ended after all; its answer is no longer waited for.
            }
            // The script only: every value it is given is an argument.
            const script = (argv[0] === "bash" ? argv[2]! : argv[0]!).slice(
              0,
              60,
            );
            this.log("command-stalled", { script, limitMs });
            reject(
              new CommandStalledError(
                `a container command did not answer within ${limitMs / 1000} s`,
              ),
            );
          }, limitMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A command that must succeed. One that stalled is run once more, unless
   * it is `once`: the others leave the same behind however often they run.
   */
  protected async must(
    argv: string[],
    {
      once = false,
      limitMs = FILE_COMMAND_LIMIT_MS,
      ...options
    }: Parameters<ContainerObject<Env>["run"]>[1] & { once?: boolean } = {},
  ): Promise<ArrayBuffer> {
    await this.ensureStarted();
    const attempt = () => this.run(argv, { ...options, limitMs });
    const ran = await attempt().catch((error: unknown) => {
      if (once || !(error instanceof CommandStalledError)) throw error;
      return attempt();
    });
    if (ran.exitCode !== 0) {
      throw new Error(
        text(ran.stderr).trim().slice(0, 500) ||
          `the command ended with ${ran.exitCode}`,
      );
    }
    return ran.stdout;
  }

  async exec(
    command: string,
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    await this.ensureStarted();
    const limitMs = options.timeoutMs ?? options.timeout;
    const startedAt = Date.now();
    const use = { until: startedAt + (limitMs ?? 0) };
    this.commandsRunning.add(use);
    const ran = await this.run(
      [
        ...(limitMs
          ? ["timeout", "-k", "5", String(Math.ceil(limitMs / 1000))]
          : []),
        "bash",
        "-c",
        command,
      ],
      {
        cwd: options.cwd ?? WORKSPACE,
        env: options.env,
        muchOutput: true,
        ...(limitMs ? { limitMs: limitMs + COMMAND_ANSWER_MARGIN_MS } : {}),
      },
    ).finally(() => this.commandsRunning.delete(use));
    this.markActivity();
    // Ended by `timeout`, which says nothing itself: who reads the output is
    // told, or it ends in the middle for no reason given.
    const timedOut =
      limitMs !== undefined &&
      (ran.exitCode === 124 || ran.exitCode === 137) &&
      Date.now() - startedAt >= limitMs;
    return {
      success: ran.exitCode === 0,
      exitCode: ran.exitCode,
      stdout: text(ran.stdout),
      stderr: timedOut
        ? `${text(ran.stderr)}\nCommand timed out after ${limitMs} ms`.trimStart()
        : text(ran.stderr),
    };
  }

  async writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<void> {
    const input =
      options?.encoding === "base64"
        ? new Uint8Array(Buffer.from(content, "base64"))
        : new TextEncoder().encode(content);
    await this.must(
      ["bash", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "morph", path],
      { input },
    );
  }

  /**
   * Text, or bytes with `encoding: "none"`, or base64. Many bytes are handed
   * on as a stream: one answer to a Worker carries 32 MiB at most.
   */
  async readFile(
    path: string,
    options?: { encoding?: string } | "utf8" | "binary",
  ): Promise<{ content: string | Uint8Array | ReadableStream<Uint8Array> }> {
    const encoding = typeof options === "string" ? options : options?.encoding;
    const bytes = new Uint8Array(
      await this.must(["cat", "--", path], { muchOutput: true }),
    );
    if (encoding === "none") {
      return {
        content:
          bytes.byteLength > READ_AS_STREAM_BYTES
            ? (new Blob([bytes]).stream() as ReadableStream<Uint8Array>)
            : bytes,
      };
    }
    if (encoding === "base64") {
      return { content: Buffer.from(bytes).toString("base64") };
    }
    return { content: text(bytes) };
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    await this.must([
      "mkdir",
      ...(options?.recursive ? ["-p"] : []),
      "--",
      path,
    ]);
  }

  async deleteFile(path: string): Promise<void> {
    await this.must(["rm", "-f", "--", path]);
  }

  /** Every entry, hidden ones included: what a workspace is compared by. */
  async listFiles(
    root: string,
    options?: { recursive?: boolean; includeHidden?: boolean },
  ): Promise<{
    success: boolean;
    files: Array<{ absolutePath: string; type: string }>;
  }> {
    await this.ensureStarted();
    const ran = await this.run(
      [
        "find",
        root,
        "-mindepth",
        "1",
        ...(options?.recursive ? [] : ["-maxdepth", "1"]),
        "-printf",
        "%y %p\\0",
      ],
      { muchOutput: true },
    );
    const type: Record<string, string> = {
      f: "file",
      d: "directory",
      l: "symlink",
    };
    return {
      success: ran.exitCode === 0,
      files: text(ran.stdout)
        .split("\0")
        .filter(Boolean)
        .map((entry) => ({
          type: type[entry[0]!] ?? "other",
          absolutePath: entry.slice(2),
        })),
    };
  }

  // --- background processes --------------------------------------------

  async startProcess(
    command: string,
    options: { env?: Record<string, string>; cwd?: string } = {},
  ): Promise<string> {
    const id = newPreviewProcessId();
    await this.must(startProcessCommand(id, command), {
      cwd: options.cwd ?? WORKSPACE,
      env: options.env,
      limitMs: PROCESS_START_LIMIT_MS,
      once: true,
    });
    return id;
  }

  async listProcesses(): Promise<PreviewProcessRecord[]> {
    return parseProcessList(text(await this.must(listProcessesCommand())));
  }

  async killProcess(id: string): Promise<void> {
    await this.must(killProcessCommand(id));
  }

  async getProcessLogs(
    id: string,
  ): Promise<{ stdout: string; stderr: string }> {
    const [stdout, stderr] = await Promise.all([
      this.must(processLogCommand(id, "stdout"), { muchOutput: true }),
      this.must(processLogCommand(id, "stderr"), { muchOutput: true }),
    ]);
    return { stdout: text(stdout), stderr: text(stderr) };
  }

  /** Resolves once the port answers; throws if the process ended first. */
  async waitForPort(
    id: string,
    port: number,
    options: ContainerPortWait = {},
  ): Promise<void> {
    await this.ensureStarted();
    const { timeout, ...answer } = options;
    const timeoutSeconds = timeout
      ? Math.ceil(timeout / 1000)
      : PORT_WAIT_LIMIT_S;
    const { exitCode } = await this.run(
      waitForPortCommand(id, port, { ...answer, timeoutSeconds }),
      { limitMs: timeoutSeconds * 1000 + COMMAND_ANSWER_MARGIN_MS },
    );
    if (exitCode === 0) return;
    throw new Error(
      exitCode === PROCESS_PORT_EXITED
        ? `The process ended before port ${port} answered.`
        : `Port ${port} did not answer.`,
    );
  }

  // --- the stored files a container may read ---------------------------

  /** See container-file-transfer.ts. */
  async openFileTransfer(
    files: readonly ContainerTransferFile[],
  ): Promise<string | null> {
    return this.fileTransfers.open(files, Date.now());
  }

  async resolveFileTransfer(
    token: string,
    first: number,
    last: number,
  ): Promise<readonly ContainerTransferFile[] | null> {
    return this.fileTransfers.resolve(token, first, last, Date.now());
  }

  /** Called before code that is not Morph's runs, transfer or none. */
  async sealFileTransfers(): Promise<void> {
    this.fileTransfers.seal();
  }
}

export type ContainerEgressProps = Readonly<{ containerId: string }>;
