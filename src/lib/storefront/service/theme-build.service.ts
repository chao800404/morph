import { serializeThemeBuildContentDocuments } from "../compiler/theme-compiler-hasher";
import { serializeThemeBuildCollections } from "../collections/collection-projection";
import { assertNoPlatformRoutes } from "../storefront-path";
import type {
  ThemeBuildArtifactStore,
  ThemeBuildArtifactStoreResult,
} from "@/lib/storefront/compiler/theme-build-artifact-store.types";
import type { ThemeBuildTerminator } from "@/lib/storefront/compiler/theme-build-terminator.types";
import { isTerminalThemeBuildStatus } from "@/lib/storefront/theme-build-status";
import {
  THEME_BUILD_ABANDONED,
  THEME_BUILD_ABANDONED_AFTER_MS,
  themeBuildAbandonedMessage,
} from "@/lib/storefront/compiler/theme-build-deadline";
import { materializeThemeBuildInput } from "@/lib/storefront/compiler/theme-build-materializer";
import type {
  AstroHideBuildPlanner,
  AstroHidePlanResult,
} from "@/lib/storefront/theme-framework/astro-hide-plan";
import type {
  ThemeBuildGuardedFiles,
  ThemeBuildRunner,
  ThemeBuildRunnerResult,
} from "@/lib/storefront/compiler/theme-build-runner.types";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
  ThemeBuildContentSnapshot,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import {
  themeRevisionStore,
  themeSourceStore,
} from "@/lib/storefront/storage/theme-storage.server";
import type { ThemeRevisionStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  THEME_FRAMEWORK_IDS,
  ThemeFrameworkUnavailableError,
  UNRECORDED_THEME_FRAMEWORK,
  type ThemeFrameworkId,
} from "@/lib/storefront/theme-framework";
import {
  themeToolchainForFramework,
  themeToolchainsForFramework,
} from "@/lib/storefront/theme-framework/theme-toolchains";
import {
  lockedAstroVersion,
  selectThemeToolchain,
  THEME_TOOLCHAIN_HINT_PATHS,
} from "@/lib/storefront/theme-framework/theme-toolchain-selection";
import { THEME_LOCKFILE_PATHS } from "@/lib/storefront/theme-framework/theme-package-files";
import { COLLECTIONS_DECLARATION_PATH } from "@/lib/storefront/collections/collection-declaration";
import {
  buildReadExternalHosts,
  buildTakesAnyContent,
} from "@/lib/storefront/theme-framework/build-content-independence";
import type { ThemeRevisionFile } from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  buildFromPublicFiles,
  onlyCopiedPublicFilesDiffer,
} from "./theme-build-public-files";

/**
 * The text of a source revision's collection declaration, or null when the
 * revision has no such file: what a build's collection entries are projected
 * by (design B2). Read from the immutable revision, never the workspace.
 */
function collectionsDeclarationSourceOf(revision: {
  snapshot: readonly ThemeRevisionFile[];
}): string | null {
  const file = revision.snapshot.find(
    (candidate) => candidate.path === COLLECTIONS_DECLARATION_PATH,
  );
  return file &&
    file.encoding !== "binary" &&
    file.encoding !== "utf8-blob" &&
    typeof file.content === "string"
    ? file.content
    : null;
}

/**
 * The framework a new build records, from the site's record: none (or no
 * such site, which `createBuild` then refuses) is TanStack Start; a value
 * that names no framework is refused before any build is created.
 */
function recordedThemeFramework(
  recorded: string | null | undefined,
): ThemeFrameworkId {
  if (recorded === null || recorded === undefined) {
    return UNRECORDED_THEME_FRAMEWORK;
  }
  if (!(THEME_FRAMEWORK_IDS as readonly string[]).includes(recorded)) {
    throw new ThemeFrameworkUnavailableError(
      "THEME_FRAMEWORK_UNKNOWN",
      recorded,
    );
  }
  return recorded as ThemeFrameworkId;
}

export type RequestPreviewBuildOptions = {
  storefrontId: string;
  themeId: string;
  sourceRevisionId: string;
  createdBy?: string;
  compilerIdentity?: {
    compilerId?: string;
    compilerVersion?: string;
  };
  reuseExisting?: boolean;
  /** Publish only, after a new draft seal. Never set for explicit rebuilds. */
  publishRetry?: boolean;
  runner?: ThemeBuildRunner;
  artifactStore?: ThemeBuildArtifactStore;
  /** Keep the record queued for a Cloudflare Queue consumer. */
  deferExecution?: boolean;
  /** Exact package map selected for this immutable build. */
  dependencies?: Readonly<Record<string, string>>;
  /** Existing, sealed content publication; never client-supplied documents. */
  contentPublicationId?: string;
};

export class ThemeBuildService {
  constructor(
    private readonly dal: typeof storefrontThemeBuildDal = storefrontThemeBuildDal,
    private readonly defaultRunner?: ThemeBuildRunner,
    private readonly materializer: typeof materializeThemeBuildInput = materializeThemeBuildInput,
    private readonly defaultArtifactStore?: ThemeBuildArtifactStore,
    private readonly revisionStore: ThemeRevisionStore = themeRevisionStore,
    /** Ends the isolated session a running build occupies. */
    private readonly terminator?: ThemeBuildTerminator,
    /**
     * Reads a binary file's bytes by digest, through the blob store's check
     * against it. Handed to the runner, which reads each file as it writes.
     */
    private readonly readBinaryFile: (digest: string) => Promise<Uint8Array> = (
      digest,
    ) => themeSourceStore.readBinaryFile(digest),
    /**
     * D3: plans an Astro build's Hide guards with the `.astro` parser
     * (`planAstroHideGuards`). Absent, an Astro build is refused: its
     * identity names the guard (`nativeAstroCompilerIdentity`), so it is
     * never built without one.
     */
    private readonly astroHidePlanner?: AstroHideBuildPlanner,
  ) {}

  /**
   * D3: an Astro build's files with every page the Hide plan guards replaced
   * by its guarded text (`astro-hide-plan.ts`), planned on these very files,
   * which the build's input hash already names. The runner's synchronous
   * plan (`planNativeAstroBuild`) has no parser, so the guards are computed
   * here. Any doubt refuses the build: never an artifact whose identity
   * names a guard it does not carry. Planned with the parser of the
   * toolchain the build records, the compiler the build compiles with.
   */
  private async guardAstroBuildFiles(
    files: StorefrontThemeBuildInput["files"],
    toolchainId: string | null | undefined,
  ): Promise<ThemeBuildGuardedFiles> {
    const unavailable = (detail: string) => ({
      ok: false as const,
      message: `ASTRO_HIDE_PLAN_UNAVAILABLE: Morph could not plan this Theme's hidden sections (${detail}). The source is not at fault: try again.`,
    });
    if (!this.astroHidePlanner) {
      return unavailable("this server has no .astro parser for builds");
    }
    let result: AstroHidePlanResult;
    try {
      result = await this.astroHidePlanner(
        files.map(({ path, content }) => ({ path, content })),
        { toolchainId: toolchainId ?? null },
      );
    } catch (error) {
      return unavailable(
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!result.ok && !result.retryable) {
      return {
        ok: false,
        message: `ASTRO_HIDE_PLAN_UNSUPPORTED: Morph cannot plan this Theme's hidden sections (${result.detail}). Building again will not change this; the Theme's Astro version needs a toolchain Morph supports.`,
      };
    }
    if (!result.ok) return unavailable(result.detail);
    const paths = new Set(files.map((file) => file.path));
    for (const path of result.guarded.keys()) {
      if (!paths.has(path)) return unavailable(`${path} is not in the build`);
    }
    return {
      ok: true,
      files: files.map((file) => {
        const guarded = result.guarded.get(file.path);
        return guarded === undefined ? file : { ...file, content: guarded };
      }),
    };
  }

  /**
   * The toolchain a new build records. A framework with one toolchain has
   * that one. One with several (Astro: one per supported minor) is chosen by
   * the bound revision's own files (`selectThemeToolchain`): its lockfile,
   * its package.json, its Cloudflare config. Decided once, here; every later
   * step reads the record.
   *
   * Only those files are read: the whole source is read once, by the build.
   *
   * A revision that cannot be read chooses nothing, so the baseline is
   * recorded; the build then fails where it always did, when its revision is
   * materialized.
   */
  private async toolchainForNewBuild(
    framework: Parameters<typeof themeToolchainForFramework>[0],
    revision: Readonly<{
      storefrontId: string;
      themeId: string;
      sourceRevisionId: string;
    }>,
  ) {
    const baseline = themeToolchainForFramework(framework);
    if (themeToolchainsForFramework(framework).length < 2) return baseline;
    try {
      const read = async (path: string) => {
        const content = await this.revisionStore.readRevisionTextFile(
          revision.storefrontId,
          revision.themeId,
          revision.sourceRevisionId,
          path,
        );
        return content === null ? [] : [{ path, content }];
      };
      const files = (await Promise.all(THEME_LOCKFILE_PATHS.map(read))).flat();
      // With competing locks packageManager selects the one installed.
      if (files.length > 1 || lockedAstroVersion(files) === null) {
        files.push(
          ...(await Promise.all(THEME_TOOLCHAIN_HINT_PATHS.map(read))).flat(),
        );
      }
      return selectThemeToolchain(framework, files);
    } catch {
      return baseline;
    }
  }

  /**
   * High-level entry point: requests or orchestrates a theme preview build.
   *
   * Idempotency & Reuse Policy:
   * 1. Default: reuseExisting = false (conservative, prevents stale identity reuse).
   * 2. If reuseExisting === true, performs full 4-tuple identity match:
   *    (sourceRevisionId + inputHash + compilerId + compilerVersion).
   * 3. If a runner is configured or provided, orchestrates the build.
   *    If no runner is configured (e.g. production before Sandbox runner), creates and returns the queued build record.
   */
  async requestPreviewBuild(
    options: RequestPreviewBuildOptions,
  ): Promise<StorefrontThemeBuildDTO> {
    const reuseExisting = options.reuseExisting ?? false;
    // Recorded once, here, and read back from the record by every later step:
    // the framework the site records (TanStack Start when it records none, as
    // before), hash format 2, and that framework's toolchain from the
    // registry. Whether this server builds that framework is the
    // materializer's and the runner's check, made against the record.
    const framework = recordedThemeFramework(
      await this.dal.readThemeFramework(options.storefrontId, options.themeId),
    );
    const recordedIdentity = {
      framework,
      inputHashFormat: 2 as const,
      toolchainId: (await this.toolchainForNewBuild(framework, options)).id,
    };

    // 1. Identity-based reuse check. Revision bytes are obtained through the
    // storage boundary, never from a D1-specific build DAL representation.
    if (reuseExisting || options.publishRetry) {
      try {
        const dummyBuild: StorefrontThemeBuildDTO = {
          id: "temp",
          storefrontId: options.storefrontId,
          themeId: options.themeId,
          sourceRevisionId: options.sourceRevisionId,
          status: "queued",
          inputHash: null,
          compilerId: options.compilerIdentity?.compilerId ?? null,
          compilerVersion: options.compilerIdentity?.compilerVersion ?? null,
          ...recordedIdentity,
          dependencies: options.dependencies ?? null,
          contentPublicationId: options.contentPublicationId ?? null,
          artifactPrefix: null,
          manifestJson: null,
          diagnosticsJson: null,
          errorMessage: null,
          startedAt: null,
          completedAt: null,
          createdBy: options.createdBy ?? null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        const { storefrontId, themeId, sourceRevisionId } = options;
        const retry = options.publishRetry === true;
        // Metadata can rule out reuse, never authorize it. Avoid fetching every
        // blob twice when the queued build must read a new generation anyway.
        const current = await this.revisionStore.getRevision(
          storefrontId, themeId, sourceRevisionId,
        );
        let candidate: StorefrontThemeBuildDTO | undefined;
        if (retry) {
          [candidate] = await this.dal.listBuilds(storefrontId, themeId, {
            limit: 1, succeededOnly: true,
          });
          if (!candidate?.contentPublicationId || !options.contentPublicationId ||
              candidate.storefrontId !== storefrontId || candidate.themeId !== themeId ||
              candidate.status !== "succeeded" || candidate.framework !== framework ||
              candidate.toolchainId !== recordedIdentity.toolchainId ||
              candidate.inputHashFormat !== 2 || current?.sourceGeneration == null) {
            throw new Error("No compatible publish build");
          }
          const previous = await this.revisionStore.getRevision(
            storefrontId, themeId, candidate.sourceRevisionId,
          );
          if (previous?.sourceGeneration !== current.sourceGeneration) {
            throw new Error("Different source generation");
          }
        }
        const revision = retry
          ? await this.revisionStore.materializeRevision(
              storefrontId, themeId, sourceRevisionId,
            )
          : current;

        if (revision) {
          const scope = { storefrontId, themeId };
          const declaration = !options.contentPublicationId ? null : retry
            ? collectionsDeclarationSourceOf(revision)
            : await this.revisionStore.readRevisionTextFile(
                storefrontId, themeId, sourceRevisionId, COLLECTIONS_DECLARATION_PATH,
              );
          let contentSnapshot = options.contentPublicationId
            ? await this.dal.readBuildContentSnapshot({
                ...scope,
                contentPublicationId: options.contentPublicationId,
                collectionsDeclarationSource: declaration,
                ...(retry ? { sealSourceGeneration: revision.sourceGeneration ?? null } : {}),
              })
            : undefined;
          let lookupRevision = sourceRevisionId;
          let candidateId: string | undefined;
          if (retry) {
            if (!candidate?.contentPublicationId || !contentSnapshot ||
                revision.sourceGeneration == null ||
                revision.sourceGeneration !== current?.sourceGeneration) {
              throw new Error("Unverified publish source or content");
            }
            // A seal has its own ID even when nothing changed. Compare the
            // content as publish does (an artifact proven to hold none goes
            // with any) before hashing today's source against the original
            // immutable seal. Never rewrite a build's binding.
            const bound = await this.dal.readBuildContentSnapshot({
              ...scope, contentPublicationId: candidate.contentPublicationId,
              collectionsDeclarationSource: declaration,
            });
            const anyContent = buildTakesAnyContent(
              revision.snapshot.flatMap((file) =>
                file.encoding === "binary" || file.encoding === "utf8-blob"
                  ? []
                  : [{ path: file.path, content: file.content }],
              ),
              candidate,
            );
            if (!bound || (!anyContent && (
                serializeThemeBuildContentDocuments(bound.documents) !==
                  serializeThemeBuildContentDocuments(contentSnapshot.documents) ||
                serializeThemeBuildCollections(bound.collections) !==
                  serializeThemeBuildCollections(contentSnapshot.collections)))) {
              throw new Error("Different publication content");
            }
            candidateId = candidate.id;
            lookupRevision = candidate.sourceRevisionId;
            dummyBuild.contentPublicationId = candidate.contentPublicationId;
            contentSnapshot = bound;
          }
          const computed = this.materializer({
            build: dummyBuild,
            revision,
            compilerIdentity: options.compilerIdentity,
            contentSnapshot,
          });

          const existingSuccess = await this.dal.findSucceededBuildByIdentity({
            storefrontId: options.storefrontId,
            themeId: options.themeId,
            sourceRevisionId: lookupRevision,
            inputHash: computed.inputHash,
            compilerId: computed.compilerId,
            compilerVersion: computed.compilerVersion,
          });

          if (existingSuccess && !buildReadExternalHosts(existingSuccess) && (!retry || (
            existingSuccess.id === candidateId &&
            await (options.artifactStore ?? this.defaultArtifactStore)?.verifyBuild?.(existingSuccess)
          ))) {
            return existingSuccess;
          }
        }
      } catch {
        // If materialization or query fails during reuse check, continue to standard creation.
      }
    }

    // 2. Create a queued build permanently bound to the immutable sourceRevisionId.
    const build = await this.dal.createBuild(
      options.storefrontId,
      options.themeId,
      {
        sourceRevisionId: options.sourceRevisionId,
        createdBy: options.createdBy,
        dependencies: options.dependencies,
        contentPublicationId: options.contentPublicationId,
        ...recordedIdentity,
      },
    );

    // 3. Fallback to default runner.
    const runner = options.runner ?? this.defaultRunner;
    if (!runner || options.deferExecution) {
      return build;
    }

    // 4. Orchestrate execution with runner.
    return this.executeBuildOrchestration({
      storefrontId: options.storefrontId,
      themeId: options.themeId,
      buildId: build.id,
      compilerIdentity: options.compilerIdentity,
      runner,
      artifactStore: options.artifactStore ?? this.defaultArtifactStore,
    });
  }

  /** Execute a queued build using the server-composed runner and artifact store. */
  async executeQueuedBuild(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
  }): Promise<StorefrontThemeBuildDTO> {
    if (!this.defaultRunner) {
      throw new Error(
        "BUILD_RUNNER_UNAVAILABLE: Theme build queue consumer has no Sandbox runner configured.",
      );
    }
    return this.executeBuildOrchestration({
      ...params,
      runner: this.defaultRunner,
      artifactStore: this.defaultArtifactStore,
    });
  }

  /**
   * Runs a queued build here and now when it needs no compiler: only
   * `public/` files the Theme's last build merely copied have changed
   * (theme-build-public-files.ts). Null when it does, or once somebody else
   * took the build; it is then the queue consumer's, untouched.
   *
   * The same orchestration as the consumer's, so the start transition still
   * decides which of the two builds it.
   */
  async executeBuildFromPublicFiles(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    sourceRevisionId: string;
  }): Promise<StorefrontThemeBuildDTO | null> {
    const { storefrontId, themeId, buildId, sourceRevisionId } = params;
    if (!this.defaultRunner) return null;
    const [[previous], revision] = await Promise.all([
      this.dal.listBuilds(storefrontId, themeId, {
        limit: 1,
        succeededOnly: true,
      }),
      this.revisionStore.getRevision(storefrontId, themeId, sourceRevisionId),
    ]);
    if (!previous || !revision?.sourceManifest) return null;
    const before = await this.revisionStore.getRevision(
      storefrontId,
      themeId,
      previous.sourceRevisionId,
    );
    if (
      !onlyCopiedPublicFilesDiffer(
        previous,
        before?.sourceManifest,
        revision.sourceManifest,
      )
    ) {
      return null;
    }
    const build = await this.executeBuildOrchestration({
      storefrontId,
      themeId,
      buildId,
      runner: this.defaultRunner,
      artifactStore: this.defaultArtifactStore,
      publicFilesOnly: true,
      previous: Promise.resolve(previous),
    });
    return build.status === "queued" ? null : build;
  }

  /**
   * Fails every build left "building" by a consumer that was cut: started
   * longer ago than any consumer can run (`THEME_BUILD_ABANDONED_AFTER_MS`),
   * and so marked by no one. Without this such a build stays "building" for
   * good: the redelivered message finds a build that is not queued and
   * leaves it (`executeBuildOrchestration`).
   *
   * The transition is the DAL's own `markBuildFailed`, as a runner's failure
   * is: it refuses a terminal build and writes only where the row is still
   * in the state it read, so a build that finishes at the same moment keeps
   * its result and is skipped here. One build that cannot be failed does not
   * stop the rest. The container, if one still runs, is asked to stop, best
   * effort, after the row is decided, as in `cancelBuild`.
   *
   * Returns the builds this call failed.
   */
  async failAbandonedBuilds(
    now: number = Date.now(),
  ): Promise<StorefrontThemeBuildDTO[]> {
    const stale = await this.dal.listBuildingStartedBefore(
      new Date(now - THEME_BUILD_ABANDONED_AFTER_MS).toISOString(),
    );
    const message = themeBuildAbandonedMessage();
    const failed: StorefrontThemeBuildDTO[] = [];
    for (const build of stale) {
      try {
        failed.push(
          await this.dal.markBuildFailed(
            build.storefrontId,
            build.themeId,
            build.id,
            {
              errorMessage: message,
              diagnosticsJson: {
                stage: "build-abandoned",
                errors: [
                  { severity: "error", message, code: THEME_BUILD_ABANDONED },
                ],
              },
            },
          ),
        );
      } catch {
        // It reached a terminal state first (its own result stands), or the
        // write failed and the next sweep reads it again.
        continue;
      }
      try {
        await this.terminator?.terminate(build.id);
      } catch {
        // Best effort: the row is decided either way.
      }
    }
    return failed;
  }

  /**
   * Cancels a build that has not finished.
   *
   * Order matters. The row is claimed first so the outcome is decided by a
   * compare-and-set the runner also competes in; only then is the Sandbox
   * destroyed. Destroying first would make the runner fail before anything
   * recorded why, and the cancellation would surface as a build failure.
   *
   * A build that settled first simply wins: `cancelled: false` is returned
   * with its own status, which is a normal outcome rather than an error.
   */
  async cancelBuild(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    reason?: string;
  }): Promise<{ cancelled: boolean; build: StorefrontThemeBuildDTO }> {
    const claimed = await this.dal.markBuildCancelled(
      params.storefrontId,
      params.themeId,
      params.buildId,
      { reason: params.reason },
    );

    if (!claimed) {
      const current = await this.dal.getBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
      );
      if (!current) {
        throw new Error(`Build ${params.buildId} not found`);
      }
      return { cancelled: false, build: current };
    }

    // Best effort: the build is already cancelled as far as every reader is
    // concerned, so a session that cannot be reached must not turn a completed
    // cancellation into an error. The runner is bounded by its own timeout.
    try {
      await this.terminator?.terminate(params.buildId);
    } catch {
      // Intentionally ignored; see above.
    }

    return { cancelled: true, build: claimed };
  }

  /**
   * Orchestrates the complete build lifecycle with stage-specific error handling:
   * 1. Retrieve build metadata from the Build DAL and immutable source from ThemeRevisionStore
   * 2. Pure Materialization
   * 3. Atomic CAS Start Transition (Start loser does NOT fail winner)
   * 4. Runner execution
   * 5. Artifact persistence via ThemeBuildArtifactStore
   * 6. Finalize state
   */
  async executeBuildOrchestration(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    compilerIdentity?: { compilerId?: string; compilerVersion?: string };
    runner: ThemeBuildRunner;
    artifactStore?: ThemeBuildArtifactStore;
    /** Leave the build queued, and answer it so, if it needs the runner. */
    publicFilesOnly?: boolean;
    /** The Theme's latest succeeded build, if the caller has it already. */
    previous?: Promise<StorefrontThemeBuildDTO | null>;
  }): Promise<StorefrontThemeBuildDTO> {
    const { runner } = params;
    const artifactStore = params.artifactStore ?? this.defaultArtifactStore;

    // Stage 1a: Retrieve build metadata only. Build lifecycle state remains a
    // responsibility of the build DAL.
    // One clock for the whole orchestration, so the line emitted on success can
    // say what the build actually cost rather than being derivable only from
    // `completed_at - started_at`, which also contains the artifact upload.
    const orchestrationStartedAt = Date.now();

    let build: StorefrontThemeBuildDTO;
    try {
      const found = await this.dal.getBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
      );
      if (!found) {
        throw new Error(
          `BUILD_NOT_FOUND: Theme build "${params.buildId}" not found for storefront "${params.storefrontId}" and theme "${params.themeId}".`,
        );
      }
      build = found;
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      try {
        return await this.dal.markBuildFailed(
          params.storefrontId,
          params.themeId,
          params.buildId,
          { errorMessage: errMessage },
        );
      } catch {
        throw error;
      }
    }

    // Lifecycle ownership gate: Only queued builds are eligible for source
    // materialization and runner start. Another orchestrator owns all other states.
    if (build.status !== "queued") {
      return build;
    }

    // The last build is asked for once, now: its stored files are looked up
    // while this build is prepared and run, so storing it need not wait.
    const scope = { storefrontId: params.storefrontId, themeId: params.themeId };
    let latest = params.previous;
    const previous = () =>
      (latest ??= this.dal
        .listBuilds(scope.storefrontId, scope.themeId, {
          limit: 1,
          succeededOnly: true,
        })
        .then(([found]) => found ?? null));
    const reuse = artifactStore?.findReusableArtifacts?.({
      ...scope,
      buildId: params.buildId,
      previous: previous(),
    });
    // A failure is told where the answer is used: the store then looks for
    // itself, and a build from public files runs in full.
    reuse?.catch(() => undefined);
    latest?.catch(() => undefined);

    const revisionStartedAt = Date.now();
    // Stage 1b: Materialize the immutable bound revision through the storage
    // abstraction. There is deliberately no fallback to mutable working files.
    let revision;
    try {
      revision = await this.revisionStore.materializeRevision(
        params.storefrontId,
        params.themeId,
        build.sourceRevisionId,
      );
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      const current = await this.dal.getBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
      );
      if (current && current.status !== "queued") {
        return current;
      }
      return await this.failBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          errorMessage: errMessage,
          diagnosticsJson: {
            stage: "source-revision-storage",
            error: errMessage,
          },
        },
      );
    }

    const revisionMs = Date.now() - revisionStartedAt;
    const createdToOrchestrationMs = Number.isFinite(Date.parse(build.createdAt))
      ? Math.max(0, orchestrationStartedAt - Date.parse(build.createdAt))
      : null;
    // What the last build was sealed with, which a build from public files is
    // compared with, is read beside this build's own content.
    const boundContent = params.publicFilesOnly
      ? previous().then((last) =>
          last?.contentPublicationId &&
          last.contentPublicationId !== build.contentPublicationId
            ? this.readBoundContent(build, revision, last.contentPublicationId)
            : undefined,
        )
      : undefined;
    boundContent?.catch(() => undefined);
    let contentSnapshotMs = 0;
    let materializeMs = 0;
    let guardMs = 0;
    // Stage 2: Pure materialization from build identity + immutable revision DTO.
    let buildInput: StorefrontThemeBuildInput;
    try {
      const contentSnapshotStartedAt = Date.now();
      const contentSnapshot = build.contentPublicationId
        ? await this.dal.readBuildContentSnapshot({
            storefrontId: build.storefrontId,
            themeId: build.themeId,
            contentPublicationId: build.contentPublicationId,
            collectionsDeclarationSource:
              collectionsDeclarationSourceOf(revision),
            // The seal: a declaration that breaks the stored items fails
            // the build here (COLLECTION_SCHEMA_BREAKING).
            sealSourceGeneration: revision.sourceGeneration ?? null,
          })
        : undefined;
      contentSnapshotMs = Date.now() - contentSnapshotStartedAt;
      const materializeStartedAt = Date.now();
      buildInput = this.materializer({
        build,
        revision,
        compilerIdentity: params.compilerIdentity,
        contentSnapshot,
      });
      materializeMs = Date.now() - materializeStartedAt;
    } catch (materializerError) {
      const errMessage =
        materializerError instanceof Error
          ? materializerError.message
          : String(materializerError);

      // Guard: If another worker started the build concurrently, return current state without failing winner.
      const current = await this.dal.getBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
      );
      if (current && current.status !== "queued") {
        return current;
      }

      return await this.failBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          errorMessage: errMessage,
          diagnosticsJson: {
            stage: "materializer",
            error: errMessage,
          },
        },
      );
    }

    // Stage 2a: only static files the last build merely copied have changed.
    // The build then needs no compiler, and none of what prepares for one.
    const publicFilesStartedAt = Date.now();
    const fromPublicFiles = await this.fromPublicFiles({
      build,
      buildInput,
      revision,
      compilerIdentity: params.compilerIdentity,
      artifactStore,
      previous,
      boundContent,
    });
    const publicFilesMs = Date.now() - publicFilesStartedAt;
    if (!fromPublicFiles && params.publicFilesOnly) return build;

    // Stage 2b (D3): an Astro build carries the Hide guards its identity
    // names. Planned after the input hash, which names the source the plan
    // is a function of. A refusal is known before anything is compiled.
    //
    // A runner that prepares a container first does that meanwhile, and
    // waits for the plan before any of the Theme's files are laid out.
    let guarding: Promise<ThemeBuildGuardedFiles> | undefined;
    if (buildInput.framework === "astro" && !fromPublicFiles) {
      const guardStartedAt = Date.now();
      guarding = this.guardAstroBuildFiles(
        buildInput.files,
        buildInput.toolchainId,
      ).finally(() => {
        guardMs = Date.now() - guardStartedAt;
      });
    }
    if (guarding && !runner.takesPendingFiles) {
      const guarded = await guarding;
      guarding = undefined;
      if (!guarded.ok) {
        const current = await this.dal.getBuild(
          params.storefrontId,
          params.themeId,
          params.buildId,
        );
        if (current && current.status !== "queued") {
          return current;
        }
        return await this.failBuild(
          params.storefrontId,
          params.themeId,
          params.buildId,
          {
            errorMessage: guarded.message,
            diagnosticsJson: {
              stage: "astro-hide-plan",
              error: guarded.message,
            },
          },
        );
      }
      buildInput = { ...buildInput, files: guarded.files };
    }

    // Stage 3: Transition queued -> building with atomic identity freeze.
    let startedBuild: StorefrontThemeBuildDTO;
    try {
      startedBuild = await this.dal.markBuildStarted(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          inputHash: buildInput.inputHash,
          compilerId: buildInput.compilerId,
          compilerVersion: buildInput.compilerVersion,
        },
      );
    } catch (startError) {
      // Start CAS loser: another worker took lifecycle ownership of this build.
      // DO NOT markBuildFailed. Re-read current build state.
      const current = await this.dal.getBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
      );
      // Losing the start CAS is only an error when nothing explains it. A build
      // that is already running, has settled, or was cancelled between creation
      // and start has a legitimate owner, and reporting that as a start failure
      // would replace a real outcome with a spurious one.
      if (
        current &&
        (current.status === "building" ||
          isTerminalThemeBuildStatus(current.status))
      ) {
        return current;
      }
      throw startError;
    }

    // Stage 4: Run Build via Runner.
    let runnerResult: ThemeBuildRunnerResult;
    try {
      assertNoPlatformRoutes({ files: buildInput.files });
      assertNoPlatformRoutes({ files: buildInput.binaryFiles });
      runnerResult =
        fromPublicFiles ??
        (await runner.run({
          ...buildInput,
          readBinaryFile: this.readBinaryFile,
          ...(guarding ? { guardedFiles: guarding } : {}),
          stillRunning: async () =>
            (
              await this.dal.getBuild(
                params.storefrontId,
                params.themeId,
                params.buildId,
              )
            )?.status === "building",
        }));
    } catch (runnerException) {
      const exceptionMessage =
        runnerException instanceof Error
          ? runnerException.message
          : String(runnerException);

      return await this.failBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          errorMessage: `Runner exception: ${exceptionMessage}`,
          diagnosticsJson: {
            stage: "runner",
            exception: exceptionMessage,
          },
        },
      );
    }

    if (runnerResult.success && guarding) {
      const guarded = await guarding;
      // A build of anything but the guarded files is not this build.
      if (guarded.ok) buildInput = { ...buildInput, files: guarded.files };
      else {
        await releaseRunnerResult(runnerResult, params.buildId);
        runnerResult = {
          success: false,
          errorMessage: guarded.message,
          diagnosticsJson: { stage: "astro-hide-plan", error: guarded.message },
        };
      }
    }

    if (!runnerResult.success) {
      return await this.failBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          errorMessage:
            runnerResult.errorMessage ||
            "Theme build failed during runner execution",
          diagnosticsJson: runnerResult.diagnosticsJson,
        },
      );
    }

    // Stage 5: Persist Artifacts via ThemeBuildArtifactStore.
    //
    // The runner lists its outputs where the build wrote them and keeps that
    // place (the container, the workspace) for the artifacts to be read
    // from. It is let go exactly once, when the reading is over: after the
    // store returns, throws, or is found missing. Nobody waiting for the
    // build waits for that: the outcome is recorded beside it, and only this
    // call ends after it.
    let storeResult: ThemeBuildArtifactStoreResult;
    let artifactMs = 0;
    let releaseRunnerMs = 0;
    let released: Promise<void> = Promise.resolve();
    let stored = false;
    const artifactStartedAt = Date.now();
    try {
      if (!artifactStore) {
        return await this.failBuild(
          params.storefrontId,
          params.themeId,
          params.buildId,
          {
            errorMessage:
              "NO_ARTIFACT_STORE_CONFIGURED: ThemeBuildArtifactStore is required to persist build artifacts and obtain a verified artifactPrefix.",
            diagnosticsJson: {
              stage: "artifact-storage",
              error: "Missing artifactStore dependency",
            },
          },
        );
      }

      try {
        assertNoPlatformRoutes({
          files: runnerResult.artifacts,
          routeManifest: runnerResult.routeManifest?.json,
        });
        storeResult = await artifactStore.persistBuildArtifacts({
          build: startedBuild,
          buildInput,
          artifacts: runnerResult.artifacts ?? [],
          runnerManifest: runnerResult.manifestJson,
          ...(reuse ? { reuse } : {}),
        });
        assertNoPlatformRoutes(storeResult.manifest);
        stored = true;
        artifactMs = Date.now() - artifactStartedAt;
      } catch (storeException) {
        const exceptionMessage =
          storeException instanceof Error
            ? storeException.message
            : String(storeException);

        return await this.failBuild(
          params.storefrontId,
          params.themeId,
          params.buildId,
          {
            errorMessage: `Artifact persistence failed: ${exceptionMessage}`,
            diagnosticsJson: {
              stage: "artifact-storage",
              error: exceptionMessage,
            },
          },
        );
      }
    } finally {
      const releaseStartedAt = Date.now();
      released = releaseRunnerResult(runnerResult, params.buildId).then(() => {
        releaseRunnerMs = Date.now() - releaseStartedAt;
      });
      if (!stored) await released;
    }

    // Stage 6: Finalize state.
    //
    // One structured line, emitted where the build's own cost is still known.
    // Keep revision reads, runner work, artifact storage and runner cleanup
    // separate. The runner identity distinguishes local from sandbox samples.
    const totalMs = Date.now() - orchestrationStartedAt;
    const over = released.then(() =>
      console.log(
        JSON.stringify({
          scope: "storefront.theme.build.timings",
          storefrontId: params.storefrontId,
          themeId: params.themeId,
          buildId: params.buildId,
          runner: {
            isolation: runner.isolation,
            id: runner.id,
            ran: !fromPublicFiles,
            durationMs: runnerResult.durationMs ?? null,
          },
          artifactMs,
          revisionMs,
          contentSnapshotMs,
          materializeMs,
          publicFilesMs,
          guardMs,
          createdToOrchestrationMs,
          releaseRunnerMs,
          totalMs,
        }),
      ),
    );

    let outcome: StorefrontThemeBuildDTO;
    try {
      outcome = await this.dal.markBuildSucceeded(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          artifactPrefix: storeResult.artifactPrefix,
          manifestJson: storeResult.manifest,
          diagnosticsJson: runnerResult.diagnosticsJson,
          ...(runnerResult.contentDependency
            ? { contentDependency: runnerResult.contentDependency }
            : {}),
          // The manifest of this same run, or none: never one read later.
          ...(runnerResult.routeManifest
            ? { routeManifest: runnerResult.routeManifest }
            : {}),
        },
      );
    } catch (finalizeError) {
      const finalizeMessage =
        finalizeError instanceof Error
          ? finalizeError.message
          : String(finalizeError);

      outcome = await this.failBuild(
        params.storefrontId,
        params.themeId,
        params.buildId,
        {
          errorMessage: `DB finalize failed: ${finalizeMessage}`,
          diagnosticsJson: {
            stage: "finalize",
            error: finalizeMessage,
          },
        },
      );
    }
    await over;
    return outcome;
  }

  /**
   * Records that this run failed, unless the build was settled first: a
   * cancel destroys the container the run is in, so the failure that follows
   * is the cancel's own, and the build is answered as it was settled.
   */
  private async failBuild(
    ...[storefrontId, themeId, buildId, options]: Parameters<
      typeof this.dal.markBuildFailed
    >
  ): Promise<StorefrontThemeBuildDTO> {
    try {
      return await this.dal.markBuildFailed(
        storefrontId,
        themeId,
        buildId,
        options,
      );
    } catch (error) {
      const current = await this.dal
        .getBuild(storefrontId, themeId, buildId)
        .catch(() => null);
      if (current && isTerminalThemeBuildStatus(current.status)) return current;
      throw error;
    }
  }

  /** The content an earlier build was sealed with, by its publication. */
  private readBoundContent(
    build: StorefrontThemeBuildDTO,
    revision: Parameters<typeof collectionsDeclarationSourceOf>[0],
    contentPublicationId: string,
  ) {
    return this.dal.readBuildContentSnapshot({
      storefrontId: build.storefrontId,
      themeId: build.themeId,
      contentPublicationId,
      collectionsDeclarationSource: collectionsDeclarationSourceOf(revision),
    });
  }

  /** A failure here only means the build runs in full. */
  private async fromPublicFiles(params: {
    build: StorefrontThemeBuildDTO;
    buildInput: StorefrontThemeBuildInput;
    revision: Parameters<typeof materializeThemeBuildInput>[0]["revision"];
    compilerIdentity?: { compilerId?: string; compilerVersion?: string };
    artifactStore: ThemeBuildArtifactStore | undefined;
    previous(): Promise<StorefrontThemeBuildDTO | null>;
    /** The last build's content, if it is being read already. */
    boundContent?: Promise<ThemeBuildContentSnapshot | undefined>;
  }) {
    const { build, buildInput, revision } = params;
    if (!buildInput.binaryFiles?.length) return null;
    try {
      const previous = await params.previous();
      return await buildFromPublicFiles({
        input: buildInput,
        previous,
        readContentSnapshot: (contentPublicationId) =>
          params.boundContent ??
          this.readBoundContent(build, revision, contentPublicationId),
        inputHashWith: (binaryFiles, contentSnapshot) => {
          const byPath = new Map(binaryFiles.map((file) => [file.path, file]));
          return this.materializer({
            // This build as the last one was sealed.
            build: {
              ...build,
              contentPublicationId: contentSnapshot?.publicationId ?? null,
              inputHash: null,
            },
            compilerIdentity: params.compilerIdentity,
            contentSnapshot,
            revision: {
              ...revision,
              snapshot: revision.snapshot.map((file) => {
                const other =
                  file.encoding === "binary" ? byPath.get(file.path) : undefined;
                return other
                  ? {
                      ...file,
                      blobDigest: other.digest,
                      sizeBytes: other.sizeBytes,
                    }
                  : file;
              }),
            },
          }).inputHash;
        },
        artifactStore: params.artifactStore,
        readBinaryFile: this.readBinaryFile,
        onFullBuild: (reason) =>
          console.info(
            JSON.stringify({
              scope: "storefront.theme.build.public-files",
              buildId: build.id,
              previousBuildId: previous?.id ?? null,
              reason,
            }),
          ),
      });
    } catch (error) {
      console.warn(
        JSON.stringify({
          scope: "storefront.theme.build.public-files",
          buildId: build.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return null;
    }
  }

  async getThemeBuild(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
  }): Promise<StorefrontThemeBuildDTO | null> {
    return this.dal.getBuild(
      params.storefrontId,
      params.themeId,
      params.buildId,
    );
  }

  async listThemeBuilds(params: {
    storefrontId: string;
    themeId: string;
    limit?: number;
    offset?: number;
  }): Promise<StorefrontThemeBuildDTO[]> {
    return this.dal.listBuilds(params.storefrontId, params.themeId, {
      limit: params.limit,
      offset: params.offset,
    });
  }
}

export const themeBuildService = new ThemeBuildService();

/**
 * Lets go of what a successful run kept for its artifacts to be read from.
 * A release that fails is logged and nothing more: the build's outcome was
 * decided by what was stored, and the runner bounds its own teardown.
 */
async function releaseRunnerResult(
  result: ThemeBuildRunnerResult,
  buildId: string,
): Promise<void> {
  if (!result.success || !result.release) return;
  try {
    await result.release();
  } catch (error) {
    console.warn(
      JSON.stringify({
        scope: "storefront.theme.build.release",
        buildId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
