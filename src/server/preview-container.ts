import { WorkerEntrypoint } from "cloudflare:workers";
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
import { answerContainerFileTransfer } from "@/lib/storefront/service/container-file-transfer";
import {
  isPreviewPort,
  PREVIEW_CONTAINER_PORT_HEADER,
  PREVIEW_CONTAINER_TOKEN_HEADER,
} from "@/lib/storefront/service/preview-container-address";
import { refusePreviewEgress } from "@/lib/storefront/service/preview-egress-policy";
import {
  ADMISSION_REFUSED,
  type ContainerEgressProps,
  ContainerObject,
  type ContainerSettings,
  FILE_COMMAND_LIMIT_MS,
  INTERCEPTED_CONTAINER_ENV,
  message,
  plain,
  text,
} from "./container-object";
import type { ContainerSource } from "./container-platform";
import { answerContainerExternalHost } from "./external-host-egress";
import { PreviewSocketGrants } from "./preview-socket-grants";
import { PreviewViteCacheSaver } from "./preview-vite-cache-saver";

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
/**
 * For every snapshot a start tries, together. Past this they cost more than
 * the packages' own restore.
 */
const SNAPSHOT_START_LIMIT_MS = 60_000;
/**
 * How long a page's open socket alone keeps a container, counted from its
 * last use. A tab left open would otherwise be paid for until it is closed;
 * an editor in use renews its preview every minute by itself.
 */
const SOCKET_HOLD_MS = 30 * 60_000;
const SNAPSHOT_JOB_LIMIT_MS = 10 * 60_000;
/** The preview's Vite cache is stored within about a minute of its start. */
const SITE_SNAPSHOT_DELAY_MS = 3 * 60_000;
/** Less than this a start reads in about a second, beside its text files. */
const SITE_SNAPSHOT_MIN_BYTES = 16 * 1024 * 1024;
/** The disk also holds the packages, the workspace and the dev server's own. */
const SITE_FILES_LIMIT_BYTES = 4 * 1024 ** 3;
const PORTS = "morph:container-ports";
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

export type PreviewContainerBindings = Readonly<{
  PreviewContainer: DurableObjectNamespace<PreviewContainer>;
  R2_BUCKET?: R2Bucket;
}>;

/** The packages of an install key, or what one preview's start reads. */
type SnapshotJob = string | Readonly<{ site: string }>;

type ExposedPort = Readonly<{ token: string; runtime: string }>;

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
export class PreviewContainer extends ContainerObject<PreviewContainerBindings> {
  /** Set once a snapshot job ended: what it left running starts nothing. */
  private jobOver = false;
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

  protected settings(): ContainerSettings {
    return {
      scope: "storefront.preview.container",
      enableInternet: false,
      env: INTERCEPTED_CONTAINER_ENV,
      instance: INSTANCE,
    };
  }

  protected async guardEgress(): Promise<void> {
    const outbound = this.egress("PreviewContainerEgress");
    await this.container.interceptAllOutboundHttp(outbound);
    await this.container.interceptOutboundHttps("*", outbound);
  }

  protected override containerEnded(): void {
    this.viteCache.cancel();
  }

  protected override refuseStart(): void {
    if (this.jobOver) throw new Error("The snapshot job is over.");
  }

  // --- starting and stopping -------------------------------------------

  protected override async startFrom(
    source: ContainerSource,
    limitMs: number,
    stops: number,
  ): Promise<void> {
    const lessMemory =
      "containerSnapshot" in source &&
      !(await this.ctx.storage.get<boolean>(NEEDS_MEMORY));
    await this.ctx.storage.put(LESS_MEMORY, lessMemory);
    await super.startFrom(
      source,
      limitMs,
      stops,
      lessMemory ? PACKAGES_IN_PLACE_INSTANCE : INSTANCE,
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
        this.log("wake-failed", { reason: message(error).slice(0, 200) });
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
        const image = this.image;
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
            this.log("start", { from, ms: Date.now() - startedAt });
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
      this.log("start", { from: "image", miss, ms: Date.now() - startedAt });
    });
  }

  override async destroy(): Promise<void> {
    this.wokenFor = null;
    this.viteCache.cancel();
    await super.destroy();
  }

  override async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<SnapshotJob>(SNAPSHOT_JOB);
    if (!job) return super.alarm();
    // Removed first: a job that fails is asked for again by a later start,
    // never repeated by itself.
    await this.ctx.storage.delete(SNAPSHOT_JOB);
    return this.runSnapshotJob(job);
  }

  /**
   * A request is use. A relayed socket is not, but one that is open keeps the
   * container for up to `SOCKET_HOLD_MS` after the last.
   */
  protected override idleLimitMs(sleepAfterMs: number): number {
    return this.socketGrants.open
      ? Math.max(sleepAfterMs, SOCKET_HOLD_MS)
      : sleepAfterMs;
  }

  protected override async mustStop(): Promise<boolean> {
    if (!(await this.ranOutOfMemory())) return false;
    // What was killed is most often the dev server: the editor starts the
    // preview again, in a container of the image's size.
    await this.ctx.storage.put(NEEDS_MEMORY, true);
    this.log("out-of-memory", {
      memoryMib: PACKAGES_IN_PLACE_INSTANCE.memoryMib,
    });
    return true;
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
    this.log(site ? "site-snapshot" : "package-snapshot", {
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
    const image = this.image;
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
    const records = r2PreviewSiteSnapshots(bucket, this.image);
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
    const runtime = await this.runtime();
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
    const runtime = await this.runtime();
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
      this.container.running && entry.runtime === (await this.runtime());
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

  /**
   * Called before Theme code runs, whether or not a transfer was opened. The
   * packages are in place by then, so their archive is known to be whole:
   * the time to have a snapshot of them made, for the next start.
   */
  override async sealFileTransfers(): Promise<void> {
    await super.sealFileTransfers();
    const installKey = this.packagesToKeep;
    this.packagesToKeep = null;
    if (!installKey) return;
    const { PreviewContainer: namespace } = this.env;
    this.ctx.waitUntil(
      namespace
        .get(namespace.idFromName(`packages-${installKey}`))
        .keepPackagesSoon(installKey)
        .catch((error: unknown) =>
          this.log("package-snapshot", {
            outcome: message(error).slice(0, 200),
          }),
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
      r2PreviewSiteSnapshots(bucket, this.image)
        .writePlan(site, plan)
        .then(() =>
          namespace
            .get(namespace.idFromName(`site-${site}`))
            .makeSiteSnapshotSoon(site),
        )
        .catch((error: unknown) =>
          this.log("site-snapshot", { outcome: message(error).slice(0, 200) }),
        ),
    );
  }
}

/**
 * Where every HTTP and HTTPS request of a `PreviewContainer` ends: a start
 * reading its own files, before any Theme code runs, a host an admin allowed
 * for its site (external-host-egress.ts), or a refusal. The
 * container is named by whoever set the interception, never by the request.
 */
export class PreviewContainerEgress extends WorkerEntrypoint<PreviewContainerBindings> {
  override async fetch(request: Request): Promise<Response> {
    const { containerId } = (
      this.ctx as unknown as { props: ContainerEgressProps }
    ).props;
    const { PreviewContainer: namespace, R2_BUCKET: bucket } = this.env;
    const answered = await answerContainerFileTransfer(request, {
      resolve: async (token, first, last) =>
        namespace
          .get(namespace.idFromString(containerId))
          .resolveFileTransfer(token, first, last),
      get: async (key) => (await bucket?.get(key)) ?? null,
    });
    if (answered) return answered;
    const external = await answerContainerExternalHost(request, {
      containerId,
      readSite: () => namespace.get(namespace.idFromString(containerId)).site(),
      env: this.env as unknown as Record<string, unknown>,
      waitUntil: (work) => this.ctx.waitUntil(work),
    });
    return external.kind === "answered"
      ? external.response
      : refusePreviewEgress(request, containerId, { reason: external.reason });
  }
}
