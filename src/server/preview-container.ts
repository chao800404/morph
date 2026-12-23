import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { PreviewViteCacheSavePlan } from "@/lib/storefront/compiler/preview-vite-cache";
import {
  checkPreviewStartAttempt,
  claimPreviewStartAttempt,
  endPreviewStartAttempts,
  type PreviewStartAttemptStatus,
} from "@/lib/storefront/compiler/preview-start-attempt-guard";
import {
  PREVIEW_KEPT_SITE,
  r2PreviewPackageSnapshots,
  r2PreviewSiteSnapshots,
  type PreviewPackageSnapshot,
  type PreviewSitePlan,
} from "@/lib/storefront/compiler/r2-preview-package-snapshots";
import { r2PreviewViteCacheStore } from "@/lib/storefront/compiler/r2-preview-vite-cache-store";
import { r2ThemeDependencyArchiveStore } from "@/lib/storefront/compiler/r2-theme-dependency-archive-store";
import { pullSandboxFiles } from "@/lib/storefront/compiler/sandbox-file-pull";
import {
  installThemeDependencies,
  THEME_DEPENDENCY_INSTALLED_MARKER,
} from "@/lib/storefront/compiler/sandbox-toolchain";
import { THEME_DEPENDENCY_ROOT } from "@/lib/storefront/compiler/theme-dependency-install";
import {
  answerContainerFileTransfer,
  ContainerFileTransfers,
  type ContainerTransferFile,
} from "@/lib/storefront/service/container-file-transfer";
import {
  isPreviewPort,
  PREVIEW_CONTAINER_PORT_HEADER,
  PREVIEW_CONTAINER_TOKEN_HEADER,
} from "@/lib/storefront/service/preview-container-address";
import { refusePreviewEgress } from "@/lib/storefront/service/preview-egress-policy";
import type {
  ContainerExecProcess,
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
import { PreviewSocketGrants } from "./preview-socket-grants";
import { reservePreviewTunnelSlots } from "./preview-tunnel";
import { PreviewViteCacheSaver } from "./preview-vite-cache-saver";

/** The name wrangler.jsonc gives this class's image. */
const IMAGE = "sandbox";
/**
 * `standard-2` with a second vCPU. A dev server is two processes while it
 * starts (Node and workerd): an Astro site's opened its first page after
 * 18.0 s on one, 13.7 s on two and 12.4 s on four (Docker, 2026-12-23), with
 * the same CPU time used, which is what is billed.
 */
const INSTANCE = { vcpu: 2, memoryMib: 6144, diskMb: 12000 } as const;
/**
 * For a start whose packages are in place already. Memory is billed as
 * provided, not as used, for as long as the container runs. Measured on an
 * Astro site (2026-12-23): 1.9 GiB at most while it was edited. Packages
 * changed while it runs are unpacked in it: a 1.5 GB set, beside 2 GiB in
 * use, fits (Docker, limited to 4 GiB); all but 0.1 GiB of that is page cache.
 */
const PACKAGES_IN_PLACE_INSTANCE = { ...INSTANCE, memoryMib: 4096 } as const;
const WORKSPACE = "/workspace";
const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/**
 * What every process in the container is given. The certificate is the one
 * HTTPS is intercepted with: a request then reaches the refusal instead of
 * failing its handshake.
 */
const CONTAINER_ENV = {
  // `exec` gives a process what is listed here and a PATH.
  HOME: "/root",
  NODE_EXTRA_CA_CERTS: CA,
  SSL_CERT_FILE: CA,
  CURL_CA_BUNDLE: CA,
  REQUESTS_CA_BUNDLE: CA,
  GIT_SSL_CAINFO: CA,
};

const START_LIMIT_MS = 120_000;
/**
 * For every snapshot a start tries, together. Past this they cost more than
 * the packages' own restore.
 */
const SNAPSHOT_START_LIMIT_MS = 60_000;
const IDLE_CHECK_MS = 60_000;
/**
 * How long a page's open socket alone keeps a container, counted from its
 * last use. A tab left open would otherwise be paid for until it is closed;
 * an editor in use renews its preview every minute by itself.
 */
const SOCKET_HOLD_MS = 30 * 60_000;
/** The platform's own stop, should this object's alarm ever not run. */
const INACTIVITY_MARGIN_MS = 5 * 60_000;
const SNAPSHOT_JOB_LIMIT_MS = 10 * 60_000;
/** The preview's Vite cache is stored within about a minute of its start. */
const SITE_SNAPSHOT_DELAY_MS = 3 * 60_000;
/** Less than this a start reads in about a second, beside its text files. */
const SITE_SNAPSHOT_MIN_BYTES = 16 * 1024 * 1024;
/** The disk also holds the packages, the workspace and the dev server's own. */
const SITE_FILES_LIMIT_BYTES = 4 * 1024 ** 3;
const PORT_WAIT_LIMIT_S = 600;
/** Far more than reading, writing or listing files takes. */
const FILE_COMMAND_LIMIT_MS = 15_000;
/** `startProcess` waits up to ten seconds for the process's id. */
const PROCESS_START_LIMIT_MS = 30_000;
/** What a command's own time limit is given on top to end and answer in. */
const COMMAND_ANSWER_MARGIN_MS = 15_000;

const RUNTIME = "morph:container-runtime";
const PORTS = "morph:container-ports";
const SLEEP_AFTER = "morph:container-sleep-after";
const SNAPSHOT_JOB = "morph:package-snapshot-job";
/** Set while the container has less memory than one of the image's. */
const LESS_MEMORY = "morph:container-less-memory";
/** Set for good once that was too little for this preview. */
const NEEDS_MEMORY = "morph:container-needs-memory";
/**
 * How many processes were killed for want of memory: the container's own
 * count, or, where it is a machine of its own and has none, the kernel's.
 */
const MEMORY_KILLS_COMMAND =
  "cat /sys/fs/cgroup/memory.events 2>/dev/null | grep '^oom_kill ' || grep '^oom_kill ' /proc/vmstat";
/** The packages this preview's last start asked for. */
const PACKAGES = "morph:container-packages";

/** The platform's admission refusals, passed on as container-start-failure.ts reads them. */
const ADMISSION_REFUSED =
  /there is no container instance that can be provided to this durable object|maximum number of running container instances exceeded/i;

export type PreviewContainerBindings = Readonly<{
  PreviewContainer: DurableObjectNamespace<PreviewContainer>;
  R2_BUCKET?: R2Bucket;
}>;

/** The packages of an install key, or what one preview's start reads. */
type SnapshotJob = string | Readonly<{ site: string }>;

type ExposedPort = Readonly<{ token: string; runtime: string }>;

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

const text = (bytes: ArrayBuffer | Uint8Array) =>
  new TextDecoder().decode(bytes);
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function log(action: string, fields: Record<string, unknown>): void {
  console.info(
    JSON.stringify({
      scope: "storefront.preview.container",
      action,
      ...fields,
    }),
  );
}

/** The runtime has not answered; what the command did is not known. */
class CommandStalledError extends Error {}

function plain(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** The SDK's refusals, whose code and status the preview proxy reads. */
function refusal(status: 404 | 410, code: string, error: string): Response {
  return Response.json({ error, code }, { status });
}
const invalidToken = () =>
  refusal(
    404,
    "INVALID_TOKEN",
    "Access denied: Invalid token or port not exposed",
  );
const staleAddress = () =>
  refusal(
    410,
    "STALE_PREVIEW_URL",
    "Preview URL is stale because the container is not running",
  );

function sameToken(expected: string, actual: string): boolean {
  let different = expected.length ^ actual.length;
  for (let index = 0; index < expected.length; index += 1) {
    different |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return different === 0;
}

function newPortToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * The Durable Object Live Preview containers run under, on the runtime's own
 * container API.
 *
 * It offers the session `PreviewSandbox` does (cloudflare-sandbox-vite-
 * preview-server.ts, `PreviewServerSession`), under the same policy: no
 * internet, every HTTP and HTTPS request answered by `PreviewContainerEgress`
 * from before the first process runs, WebSockets under their grant, one
 * current start. What it adds is where a container may start from: a
 * snapshot that already holds the Theme's installed packages
 * (`startWithPackages`).
 *
 * `PreviewSandbox` stays deployed beside it. Which one a preview uses is
 * decided in one place, preview-session.ts.
 */
export class PreviewContainer extends DurableObject<PreviewContainerBindings> {
  private readonly container: PlatformContainer;
  private starting: { stops: number; done: Promise<void> } | null = null;
  /** Raised by every stop, so a start knows it was stopped meanwhile. */
  private stops = 0;
  /** Set once a snapshot job ended: what it left running starts nothing. */
  private jobOver = false;
  /** The running container's `monitor`, by identity. */
  private watched: object | null = null;
  private stopped: Promise<string> = new Promise(() => {});
  private lastActivityAt = Date.now();
  private readonly fileTransfers = new ContainerFileTransfers();
  /** Packages this container had to be given, and no snapshot holds yet. */
  private packagesToKeep: string | null = null;
  /** The packages `wake` started the container for, until a start has it. */
  private wokenFor: string | null = null;
  private readonly socketGrants = new PreviewSocketGrants(
    () => this.markActivity(),
    // What a socket carries goes on with nobody there; see SOCKET_HOLD_MS.
    () => undefined,
  );
  private readonly viteCache = new PreviewViteCacheSaver(this, {
    bucket: () => this.env.R2_BUCKET,
    running: () => this.container.running,
  });

  constructor(ctx: DurableObjectState, env: PreviewContainerBindings) {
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

  // --- starting and stopping -------------------------------------------

  private markActivity(): void {
    this.lastActivityAt = Date.now();
  }

  private async guardEgress(): Promise<void> {
    const { PreviewContainerEgress: egress } = (
      this.ctx as unknown as {
        exports: {
          PreviewContainerEgress(options: {
            props: PreviewContainerEgressProps;
          }): Fetcher;
        };
      }
    ).exports;
    const outbound = egress({
      props: { containerId: this.ctx.id.toString() },
    });
    await this.container.interceptAllOutboundHttp(outbound);
    await this.container.interceptOutboundHttps("*", outbound);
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
      this.viteCache.cancel();
      log("stopped", { reason: reason.slice(0, 200) });
    });
  }

  private async startFrom(
    source:
      | Readonly<{ image: string }>
      | Readonly<{ containerSnapshot: { id: string } }>,
    limitMs: number,
    stops: number,
  ): Promise<void> {
    try {
      // A port exposed in the container before this one is not this one's.
      await this.ctx.storage.delete(RUNTIME);
      const lessMemory =
        "containerSnapshot" in source &&
        !(await this.ctx.storage.get<boolean>(NEEDS_MEMORY));
      await this.ctx.storage.put(LESS_MEMORY, lessMemory);
      await this.guardEgress();
      if (stops !== this.stops) throw new Error("it was stopped meanwhile");
      const options: ContainerStart = {
        ...source,
        // Reaps what it is left with, and ends when asked. The image's own
        // entrypoint is the SDK's control server, which nothing here talks to.
        entrypoint: [
          "bash",
          "-c",
          "trap 'exit 0' TERM INT; while :; do sleep 86400 & wait $!; done",
        ],
        enableInternet: false,
        env: CONTAINER_ENV,
        instance: lessMemory ? PACKAGES_IN_PLACE_INSTANCE : INSTANCE,
      };
      this.container.start(options);
      reservePreviewTunnelSlots(this.ctx.container);
      this.watch();
      await this.answers(limitMs);
    } catch (error) {
      await this.container.destroy().catch(() => undefined);
      const reason = message(error);
      throw new Error(
        ADMISSION_REFUSED.exec(reason)?.[0] ??
          `Container failed to start: ${reason}`,
      );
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
  private async begin(start: (stops: number) => Promise<void>): Promise<void> {
    this.markActivity();
    while (this.starting && this.starting.stops !== this.stops) {
      await this.starting.done.catch(() => undefined);
    }
    if (!this.starting) {
      if (this.container.running) return;
      if (this.jobOver) throw new Error("The snapshot job is over.");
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

  private ensureStarted(): Promise<void> {
    return this.begin((stops) => this.startImage(stops));
  }

  private startImage(stops: number): Promise<void> {
    return this.startFrom(
      { image: this.container.images[IMAGE]! },
      START_LIMIT_MS,
      stops,
    );
  }

  /**
   * Starts the container with this Theme's installed packages in place,
   * where a snapshot holds them. Anything short of that starts the image,
   * and the start restores the packages as it always did. Asked before the
   * start's first step in the container; a running container is left alone.
   */
  async startWithPackages(installKey: string): Promise<void> {
    const wokenFor = this.wokenFor;
    this.wokenFor = null;
    // Nothing has used the container it was woken in: other packages start
    // from their own snapshot instead of being restored into this one.
    if (wokenFor !== null && wokenFor !== installKey) await this.destroy();
    await Promise.all([
      this.beginWithPackages(installKey),
      this.ctx.storage.put(PACKAGES, installKey),
    ]);
  }

  /**
   * Starts the container for a start that is on its way: an editor that is
   * opening. With the packages of this preview's last start; one that never
   * started is left alone. Answers at once, and `startWithPackages` joins it.
   */
  async wake(): Promise<void> {
    if (this.container.running || this.starting) return;
    const installKey = await this.ctx.storage.get<string>(PACKAGES);
    if (!installKey || this.container.running || this.starting) return;
    this.wokenFor = installKey;
    this.ctx.waitUntil(
      this.beginWithPackages(installKey).catch((error: unknown) => {
        this.wokenFor = null;
        log("wake-failed", { reason: message(error).slice(0, 200) });
      }),
    );
  }

  /**
   * `site` names a preview whose own snapshot is tried first: it holds what
   * the packages' does, and the files its start reads.
   */
  private beginWithPackages(
    installKey: string,
    site: string | null = this.ctx.id.toString(),
  ): Promise<void> {
    return this.begin(async (stops) => {
      const startedAt = Date.now();
      const bucket = this.env.R2_BUCKET;
      let miss = "no-store";
      this.packagesToKeep = null;
      if (bucket) {
        const image = this.container.images[IMAGE]!;
        const packages = r2PreviewPackageSnapshots(bucket, image);
        const sites = r2PreviewSiteSnapshots(bucket, image);
        const [own, record, archive] = await Promise.all([
          site ? sites.read(site).catch(() => null) : null,
          packages.read(installKey),
          r2ThemeDependencyArchiveStore(bucket).readManifest(installKey),
        ]).catch(() => [null, null, null] as const);
        const held = [
          {
            from: "site-snapshot",
            record: own?.installKey === installKey ? own : null,
            forget: async (id: string) => {
              if ((await sites.read(site!))?.id === id)
                await sites.forget(site!);
            },
          },
          {
            from: "snapshot",
            record,
            forget: async (id: string) => {
              if ((await packages.read(installKey))?.id === id)
                await packages.forget(installKey);
            },
          },
        ];
        miss = "none";
        const until = Date.now() + SNAPSHOT_START_LIMIT_MS;
        for (const { from, record: found, forget } of held) {
          if (!found) continue;
          if (found.archiveSha256 !== archive?.manifest?.sha256) {
            miss = "other-archive";
            continue;
          }
          const limitMs = until - Date.now();
          if (limitMs <= 0) break;
          try {
            await this.startFrom(
              { containerSnapshot: { id: found.id } },
              limitMs,
              stops,
            );
            log("start", { from, ms: Date.now() - startedAt });
            return;
          } catch (error) {
            // Neither a stop nor a full platform says anything about the
            // snapshot, and neither is answered by starting another.
            if (
              stops !== this.stops ||
              ADMISSION_REFUSED.test(message(error))
            ) {
              throw error;
            }
            miss = `failed: ${message(error).slice(0, 200)}`;
            await forget(found.id).catch(() => undefined);
          }
        }
        this.packagesToKeep = installKey;
      }
      await this.startImage(stops);
      log("start", { from: "image", miss, ms: Date.now() - startedAt });
    });
  }

  async destroy(): Promise<void> {
    this.stops += 1;
    this.wokenFor = null;
    this.viteCache.cancel();
    this.fileTransfers.seal();
    await this.ctx.storage.delete(RUNTIME);
    if (this.container.running) await this.container.destroy();
  }

  async getState(): Promise<{ status: "healthy" | "stopped" }> {
    return { status: this.container.running ? "healthy" : "stopped" };
  }

  async setSleepAfter(sleepAfter: string | number): Promise<void> {
    this.markActivity();
    await this.ctx.storage.put(SLEEP_AFTER, sleepAfter);
  }

  /**
   * Stops a container nobody used for its sleep time. A request and a command
   * are use. A relayed socket is not, but one that is open keeps the container
   * for up to `SOCKET_HOLD_MS` after the last.
   */
  override async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<SnapshotJob>(SNAPSHOT_JOB);
    if (job) {
      // Removed first: a job that fails is asked for again by a later start,
      // never repeated by itself.
      await this.ctx.storage.delete(SNAPSHOT_JOB);
      return this.runSnapshotJob(job);
    }
    if (!this.container.running) return;
    if (this.starting) this.markActivity();
    const idleMs = Date.now() - this.lastActivityAt;
    const socketOpen = this.socketGrants.open;
    const sleepAfterMs = await this.sleepAfterMs();
    if (
      idleMs >=
      (socketOpen ? Math.max(sleepAfterMs, SOCKET_HOLD_MS) : sleepAfterMs)
    ) {
      log("idle", { idleMs, socketOpen });
      return this.destroy();
    }
    if (!this.starting && (await this.ranOutOfMemory())) {
      // What was killed is most often the dev server: the editor starts the
      // preview again, in a container of the image's size.
      await this.ctx.storage.put(NEEDS_MEMORY, true);
      log("out-of-memory", { memoryMib: PACKAGES_IN_PLACE_INSTANCE.memoryMib });
      return this.destroy();
    }
    await this.keepRunning();
  }

  /** Asked only of a container that could be given more. */
  private async ranOutOfMemory(): Promise<boolean> {
    if (!(await this.ctx.storage.get<boolean>(LESS_MEMORY))) return false;
    const ran = await this.run(["bash", "-c", MEMORY_KILLS_COMMAND], {
      limitMs: FILE_COMMAND_LIMIT_MS,
    }).catch(() => null);
    return (
      ran?.exitCode === 0 && Number(/\d+/.exec(text(ran.stdout))?.[0] ?? 0) > 0
    );
  }

  // --- making snapshots ------------------------------------------------

  /**
   * Asked of an object of its own, never a preview's: makes the snapshot of
   * one Theme's installed packages. Answers at once.
   */
  async keepPackagesSoon(installKey: string): Promise<void> {
    if (this.container.running || this.starting) return;
    await this.ctx.storage.put(SNAPSHOT_JOB, installKey);
    await this.ctx.storage.setAlarm(Date.now());
  }

  /**
   * The same for what one preview's cold start reads (`PreviewSitePlan`,
   * stored under `site`), once its Vite cache has been stored.
   */
  async makeSiteSnapshotSoon(site: string): Promise<void> {
    if (this.container.running || this.starting) return;
    await this.ctx.storage.put(SNAPSHOT_JOB, { site });
    await this.ctx.storage.setAlarm(Date.now() + SITE_SNAPSHOT_DELAY_MS);
  }

  private async runSnapshotJob(job: SnapshotJob): Promise<void> {
    const startedAt = Date.now();
    const site = typeof job === "string" ? null : job.site;
    this.jobOver = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      site ? this.makeSiteSnapshot(site) : this.makePackageSnapshot(`${job}`),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), SNAPSHOT_JOB_LIMIT_MS);
      }),
    ]).catch((error: unknown) => `failed: ${message(error).slice(0, 200)}`);
    clearTimeout(timer);
    this.jobOver = true;
    await this.destroy().catch(() => undefined);
    log(site ? "site-snapshot" : "package-snapshot", {
      ...(site
        ? { site: site.slice(0, 12) }
        : { installKey: `${job}`.slice(0, 12) }),
      outcome,
      ms: Date.now() - startedAt,
    });
  }

  /**
   * Restores the packages from their archive, every digest checked. No Theme
   * code ever runs in a snapshot job's container.
   */
  private restorePackages(installKey: string, bucket: R2Bucket) {
    return installThemeDependencies(
      this,
      // Never installed here, so neither file is read.
      {
        installKey,
        root: `${THEME_DEPENDENCY_ROOT}/${installKey}`,
        installManifest: "",
        lockfile: "",
      },
      {
        install: false,
        store: r2ThemeDependencyArchiveStore(bucket),
        link: false,
        addLog: () => undefined,
        pullArchive: (parts) => pullSandboxFiles(this, { archive: parts }),
      },
    );
  }

  /**
   * Removes what filling the container used and keeps the rest. Null where
   * the packages in it are of another archive than the store's.
   */
  private async takeSnapshot(
    name: string,
    installKey: string,
    archiveSha256: string,
  ): Promise<PreviewPackageSnapshot | null> {
    this.fileTransfers.seal();
    const settled = await this.exec(
      `find /tmp /run/morph-processes -mindepth 1 -delete 2>/dev/null; sync; sed -n 2p ${THEME_DEPENDENCY_ROOT}/${installKey}/${THEME_DEPENDENCY_INSTALLED_MARKER}`,
    );
    if (settled.stdout.trim() !== archiveSha256) return null;
    const snapshot = await this.container.snapshotContainer({ name });
    return {
      format: 1,
      id: snapshot.id,
      sizeBytes: Number(snapshot.size),
      archiveSha256,
      createdAt: new Date().toISOString(),
    };
  }

  /** Starts the image, restores the packages, and keeps that. */
  private async makePackageSnapshot(installKey: string): Promise<string> {
    const bucket = this.env.R2_BUCKET;
    if (!bucket) return "no-store";
    const image = this.container.images[IMAGE]!;
    const records = r2PreviewPackageSnapshots(bucket, image);
    const [record, archive] = await Promise.all([
      records.read(installKey),
      r2ThemeDependencyArchiveStore(bucket).readManifest(installKey),
    ]);
    if (!archive?.manifest) return "no-archive";
    if (record?.archiveSha256 === archive.manifest.sha256) return "present";
    await this.ensureStarted();
    const restored = await this.restorePackages(installKey, bucket);
    if (!restored.ok) return restored.message.slice(0, 200);
    const made = await this.takeSnapshot(
      `morph-packages-${installKey.slice(0, 12)}`,
      installKey,
      archive.manifest.sha256,
    );
    if (!made) return "other-archive";
    await records.write(installKey, made);
    return "made";
  }

  /**
   * Starts with the packages, reads the site's files and its stored Vite
   * cache beside them, every digest checked, and keeps that for this preview
   * alone. Nothing where its snapshot has them, or so few are missing that a
   * start soon reads those itself.
   */
  private async makeSiteSnapshot(site: string): Promise<string> {
    const bucket = this.env.R2_BUCKET;
    if (!bucket) return "no-store";
    const records = r2PreviewSiteSnapshots(
      bucket,
      this.container.images[IMAGE]!,
    );
    const plan = await records.readPlan(site);
    if (!plan) return "no-plan";
    const { installKey } = plan;
    const caches = r2PreviewViteCacheStore(bucket);
    const [record, archive, cache] = await Promise.all([
      records.read(site),
      r2ThemeDependencyArchiveStore(bucket).readManifest(installKey),
      plan.viteCache
        ? caches.read(plan.viteCache.scope, plan.viteCache.key)
        : null,
    ]);
    if (!archive?.manifest) return "no-archive";
    const current =
      record?.installKey === installKey &&
      record.archiveSha256 === archive.manifest.sha256
        ? record
        : null;
    let room = SITE_FILES_LIMIT_BYTES;
    const files = [
      ...new Map(plan.files.map((file) => [file.sha256, file])).values(),
    ]
      .sort((a, b) => a.sizeBytes - b.sizeBytes)
      .filter(({ sizeBytes }) => (room -= sizeBytes) >= 0);
    const held = new Set(current?.files);
    const missing = files
      .filter(({ sha256 }) => !held.has(sha256))
      .reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    if (
      missing < SITE_SNAPSHOT_MIN_BYTES &&
      (cache === null || cache.attempt === current?.viteCacheAttempt)
    ) {
      return "present";
    }

    await this.beginWithPackages(installKey, null);
    const restored = await this.restorePackages(installKey, bucket);
    if (!restored.ok) return restored.message.slice(0, 200);
    if (
      files.length > 0 &&
      !(await pullSandboxFiles(this, {
        files: files.map((file) => ({
          ...file,
          path: `${PREVIEW_KEPT_SITE.files}/${file.sha256}`,
        })),
      }))
    ) {
      return "files-not-read";
    }
    let viteCacheAttempt: string | null = null;
    if (cache && plan.viteCache) {
      const { scope, key } = plan.viteCache;
      const directory = `${PREVIEW_KEPT_SITE.viteCache}/${cache.attempt}`;
      const read = await pullSandboxFiles(this, {
        archive: {
          directory,
          compression: "gzip",
          parts: cache.parts.map((part, index) => ({
            key: caches.partKey(scope, key, cache, index),
            sizeBytes: part.sizeBytes,
            sha256: part.sha256,
          })),
        },
      });
      // A newer save replaced it meanwhile: a start reads that one itself.
      if (!read) return "cache-not-read";
      viteCacheAttempt = cache.attempt;
    }
    const made = await this.takeSnapshot(
      `morph-site-${site.slice(0, 12)}`,
      installKey,
      archive.manifest.sha256,
    );
    if (!made) return "other-archive";
    await records.write(site, {
      ...made,
      installKey,
      files: files.map(({ sha256 }) => sha256),
      viteCacheAttempt,
    });
    return "made";
  }

  // --- commands and files ----------------------------------------------

  /**
   * One command and all it wrote. The runtime can stop handing its output on
   * and then answers only once the request is given up, so whoever knows how
   * long a command may take says so.
   */
  private async run(
    argv: string[],
    options: Readonly<{
      cwd?: string;
      env?: Record<string, string>;
      input?: Uint8Array;
      limitMs?: number;
    }> = {},
  ): Promise<{ exitCode: number; stdout: ArrayBuffer; stderr: ArrayBuffer }> {
    const { input, env, limitMs, ...rest } = options;
    let process: ContainerExecProcess | undefined;
    const answered = (async () => {
      process = await this.container.exec(argv, {
        ...rest,
        env: { ...CONTAINER_ENV, ...env },
        ...(input
          ? { stdin: new Blob([input as Uint8Array<ArrayBuffer>]).stream() }
          : {}),
      });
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
            log("command-stalled", { script, limitMs });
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
  private async must(
    argv: string[],
    {
      once = false,
      limitMs = FILE_COMMAND_LIMIT_MS,
      ...options
    }: Parameters<PreviewContainer["run"]>[1] & { once?: boolean } = {},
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
        ...(limitMs ? { limitMs: limitMs + COMMAND_ANSWER_MARGIN_MS } : {}),
      },
    );
    this.markActivity();
    return {
      success: ran.exitCode === 0,
      exitCode: ran.exitCode,
      stdout: text(ran.stdout),
      stderr: text(ran.stderr),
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

  /** Text, or bytes with `encoding: "none"`, or base64. */
  async readFile(
    path: string,
    options?: { encoding?: string } | "utf8" | "binary",
  ): Promise<{ content: string | Uint8Array }> {
    const encoding = typeof options === "string" ? options : options?.encoding;
    const bytes = new Uint8Array(await this.must(["cat", "--", path]));
    if (encoding === "none") return { content: bytes };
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
    const ran = await this.run([
      "find",
      root,
      "-mindepth",
      "1",
      ...(options?.recursive ? [] : ["-maxdepth", "1"]),
      "-printf",
      "%y %p\\0",
    ]);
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
      this.must(processLogCommand(id, "stdout")),
      this.must(processLogCommand(id, "stderr")),
    ]);
    return { stdout: text(stdout), stderr: text(stderr) };
  }

  /** Resolves once the port answers; throws if the process ended first. */
  async waitForPort(
    id: string,
    port: number,
    options: { path?: string; statusMin?: number; statusMax?: number } = {},
  ): Promise<void> {
    await this.ensureStarted();
    const { exitCode } = await this.run(
      waitForPortCommand(id, port, {
        ...options,
        timeoutSeconds: PORT_WAIT_LIMIT_S,
      }),
      { limitMs: PORT_WAIT_LIMIT_S * 1000 + COMMAND_ANSWER_MARGIN_MS },
    );
    if (exitCode === 0) return;
    throw new Error(
      exitCode === PROCESS_PORT_EXITED
        ? `The process ended before port ${port} answered.`
        : `Port ${port} did not answer.`,
    );
  }

  // --- the preview's port ----------------------------------------------

  private async exposed(): Promise<Record<string, ExposedPort>> {
    return (
      (await this.ctx.storage.get<Record<string, ExposedPort>>(PORTS)) ?? {}
    );
  }

  /** The token outlives a container; the port answers only in this one. */
  async exposePort(port: number): Promise<{ port: number; token: string }> {
    if (!isPreviewPort(port)) throw new Error(`Invalid port number: ${port}.`);
    await this.ensureStarted();
    const runtime = await this.ctx.storage.get<string>(RUNTIME);
    if (!runtime) throw new Error("The container stopped.");
    const ports = await this.exposed();
    const token = ports[port]?.token ?? newPortToken();
    await this.ctx.storage.put(PORTS, {
      ...ports,
      [port]: { token, runtime },
    });
    return { port, token };
  }

  async unexposePort(port: number): Promise<void> {
    const { [port]: _removed, ...ports } = await this.exposed();
    await this.ctx.storage.put(PORTS, ports);
  }

  /** Never starts a container: what is asked is whether one answers. */
  async getExposedPorts(): Promise<Array<{ port: number; token: string }>> {
    if (!this.container.running) return [];
    const runtime = await this.ctx.storage.get<string>(RUNTIME);
    return Object.entries(await this.exposed())
      .filter(([, entry]) => entry.runtime === runtime)
      .map(([port, { token }]) => ({ port: Number(port), token }));
  }

  override fetch(request: Request): Promise<Response> {
    return this.socketGrants.fetch(request, (forwarded) =>
      this.fetchPort(forwarded),
    );
  }

  private async fetchPort(request: Request): Promise<Response> {
    const port = Number(request.headers.get(PREVIEW_CONTAINER_PORT_HEADER));
    const token = request.headers.get(PREVIEW_CONTAINER_TOKEN_HEADER);
    const entry = (await this.exposed())[port];
    if (!entry || !token || !sameToken(entry.token, token)) {
      return invalidToken();
    }
    const current = async () =>
      this.container.running &&
      entry.runtime === (await this.ctx.storage.get<string>(RUNTIME));
    if (!(await current())) return staleAddress();

    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete(PREVIEW_CONTAINER_PORT_HEADER);
    headers.delete(PREVIEW_CONTAINER_TOKEN_HEADER);
    headers.set("x-forwarded-host", url.hostname);
    headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
    try {
      // The dev server sees its own host, as it did under the SDK.
      return await this.container
        .getTcpPort(port)
        .fetch(`http://localhost:${port}${url.pathname}${url.search}`, {
          method: request.method,
          headers,
          body: request.body,
          redirect: "manual",
        });
    } catch (error) {
      if (!(await current())) return staleAddress();
      // Both answers are the SDK's, word for word: preview-proxy-response.ts
      // retries a module read that got one.
      if (message(error).includes("Network connection lost.")) {
        return plain("Container suddenly disconnected, try again", 500);
      }
      console.error(`[preview-container] port ${port}: ${message(error)}`);
      return plain(`Could not reach port ${port} in the container`, 502);
    }
  }

  // --- what a start and an author's access rely on ---------------------

  /** A pushed revocation (A6); see `PreviewSocketGrants.close`. */
  async closePreviewGrants(grantIds: readonly string[]): Promise<number> {
    return this.socketGrants.close(grantIds);
  }

  /** The start that is current from now on (preview-start-attempt-guard.ts). */
  async claimPreviewStart(input: {
    attemptId: string;
    deadlineAt: number;
  }): Promise<{ seq: number }> {
    return claimPreviewStartAttempt(this.ctx.storage, input);
  }

  async checkPreviewStart(input: {
    attemptId: string;
    next?: string;
  }): Promise<PreviewStartAttemptStatus> {
    return checkPreviewStartAttempt(this.ctx.storage, input, Date.now());
  }

  /** The preview was stopped: no start in flight may bring it back. */
  async endPreviewStarts(): Promise<void> {
    this.viteCache.cancel();
    await endPreviewStartAttempts(this.ctx.storage);
  }

  /** The container's own file reads; see container-file-transfer.ts. */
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

  /**
   * Called before Theme code runs, whether or not a transfer was opened. The
   * packages are in place by then, so their archive is known to be whole:
   * the time to have a snapshot of them made, for the next start.
   */
  async sealFileTransfers(): Promise<void> {
    this.fileTransfers.seal();
    const installKey = this.packagesToKeep;
    this.packagesToKeep = null;
    if (!installKey) return;
    const { PreviewContainer: namespace } = this.env;
    this.ctx.waitUntil(
      namespace
        .get(namespace.idFromName(`packages-${installKey}`))
        .keepPackagesSoon(installKey)
        .catch((error: unknown) =>
          log("package-snapshot", { outcome: message(error).slice(0, 200) }),
        ),
    );
  }

  /** Keeps this dev server's Vite cache, later. Answers at once. */
  async savePreviewViteCacheSoon(
    plan: PreviewViteCacheSavePlan,
  ): Promise<void> {
    this.ctx.waitUntil(this.viteCache.save(plan));
  }

  /** Has this preview's snapshot made, later. Answers at once. */
  async keepSiteSoon(plan: PreviewSitePlan): Promise<void> {
    const { PreviewContainer: namespace, R2_BUCKET: bucket } = this.env;
    if (!bucket) return;
    const site = this.ctx.id.toString();
    this.ctx.waitUntil(
      r2PreviewSiteSnapshots(bucket, this.container.images[IMAGE]!)
        .writePlan(site, plan)
        .then(() =>
          namespace
            .get(namespace.idFromName(`site-${site}`))
            .makeSiteSnapshotSoon(site),
        )
        .catch((error: unknown) =>
          log("site-snapshot", { outcome: message(error).slice(0, 200) }),
        ),
    );
  }
}

type PreviewContainerEgressProps = Readonly<{ containerId: string }>;

/**
 * Where every HTTP and HTTPS request of a `PreviewContainer` ends: a start
 * reading its own files, before any Theme code runs, or a refusal. The
 * container is named by whoever set the interception, never by the request.
 */
export class PreviewContainerEgress extends WorkerEntrypoint<PreviewContainerBindings> {
  override async fetch(request: Request): Promise<Response> {
    const { containerId } = (
      this.ctx as unknown as { props: PreviewContainerEgressProps }
    ).props;
    const { PreviewContainer: namespace, R2_BUCKET: bucket } = this.env;
    const answered = await answerContainerFileTransfer(request, {
      resolve: async (token, first, last) =>
        namespace
          .get(namespace.idFromString(containerId))
          .resolveFileTransfer(token, first, last),
      get: async (key) => (await bucket?.get(key)) ?? null,
    });
    return answered ?? refusePreviewEgress(request, containerId);
  }
}
