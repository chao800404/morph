import { siteSecretEnvironment } from "@/lib/storefront/secrets/storefront-secrets.server";
import {
  PREVIEW_BRIDGE_SOURCE_HASH,
} from "@/lib/storefront/compiler/preview-bridge-sources.generated";
import {
  previewConfigIdentity,
  previewConfigStaleMessage,
} from "@/lib/storefront/compiler/preview-config-identity";
import { THEME_DEPENDENCY_PREVIEW_STAGE } from "@/lib/storefront/compiler/theme-dependency-install";
import {
  INVALID_THEME_ROUTES,
  themeRoutesPreviewMessage,
} from "@/lib/storefront/theme-route-refusal";
import {
  parsePreviewServing,
  PREVIEW_STARTER_INITIALIZING_ERROR,
} from "@/lib/storefront/editor/preview-serving";
import { POSSIBLE_SAVE_SOURCES } from "@/lib/storefront/editor/source-saved-elsewhere";
import {
  parsePreviewServedInstance,
  type PreviewServedInstance,
} from "@/lib/storefront/editor/preview-protocol";
import {
  astroThemesEnabled,
  nativeStartBuildEnabled,
} from "@/lib/storefront/service/theme-build-service.factory";
import {
  NATIVE_PREVIEW_STAGE,
  previewsWithOwnStartConfig,
} from "@/lib/storefront/theme-framework/tanstack-start-native-preview";
import { env, waitUntil } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { fail, failure, ok, parseInput } from "@/lib/db/server-result";
import { idSchema } from "@/lib/validations/commerce";
import { commerceAdminMiddleware } from "../middleware/auth.middleware";
import { storefrontThemeFileDal } from "@/lib/storefront/dal/storefront-theme-file.dal";
import { isBlobBackedThemeFile } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import { isEmptyStarterAwaitingProvision } from "@/lib/storefront/dal/storefront.dal";
import { storefrontThemeDal } from "@/lib/storefront/dal/storefront-theme.dal";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  themePreviewEntry,
  themePreviewWorkspaceInput,
} from "@/lib/storefront/service/theme-preview-workspace-files";
import { resolveThemeFramework } from "@/lib/storefront/theme-framework";
import { astroParserForFiles } from "@/lib/storefront/source-language/astro-parser-client";
import {
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
  astroHidePreviewPlanText,
  planAstroHidePreviewGuards,
} from "@/lib/storefront/theme-framework/astro-hide-plan";
import {
  resolveThemePreviewRuntime,
  THEME_PREVIEW_RUNTIMES,
} from "@/lib/storefront/theme-preview-runtime";
import { readAtSourceGeneration } from "@/lib/storefront/service/source-generation-snapshot";
import {
  readSandboxRouteRecord,
  THEME_PREVIEW_ROUTE_MANIFEST_PATH,
  THEME_PREVIEW_SERVER_PORT,
  THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
} from "@/lib/storefront/compiler/cloudflare-sandbox-vite-preview-server";
import {
  launchedWithRouteManifestCapture,
  recordPreviewRouteManifest,
  recordPreviewRouteManifestAfterSync,
  registryStaticPagePaths,
  routeSourceAfterSync,
  syncRouteManifestFramework,
} from "@/lib/storefront/service/preview-route-manifest";
import {
  routeManifestCaptureMarker,
  routeManifestSourceDirectory,
} from "@/lib/storefront/theme-framework/route-manifest-container";
import {
  newDirtyWorkspaceMarker,
  refuseReservedPreviewSyncPath,
  refuseThemeWorkspacePath,
} from "@/lib/storefront/compiler/theme-workspace-path";
import { prepareChangedSourcesForLivePreview } from "@/lib/storefront/source-language/tsx-source-language";
import { deriveThemePreviewSessionId } from "@/lib/storefront/service/theme-preview-session-id";
import { createServerThemePreviewServer } from "@/lib/storefront/service/theme-preview-server.factory";
import { validateFramedPreviewOrigin } from "@/lib/storefront/service/theme-preview-server-origin";
import {
  forwardToPreviewContainer,
  previewSession,
} from "@/lib/storefront/service/preview-session";
import {
  containerContentDeps,
  readPreviewContent,
  forgetPreviewEditorSync,
  takePreviewContentTicket,
  writePreviewContentUnderTicket,
} from "./storefront-theme-preview-sync.server";
import { previewContentRefresh } from "@/lib/storefront/service/preview-content-refresh";
import { themePreviewRuntimeReport } from "@/lib/storefront/compiler/theme-client-only-preview-limits";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import {
  recordPreviewStartFailure,
  recordPreviewStartRecovery,
} from "./preview-start-failure-record";
import {
  forgetPreviewSdkUrl,
  previewAccessOriginFor,
  sdkOriginForFramed,
} from "../preview-access-sandbox";
import {
  logPreviewServerEvent,
  previewAddressDigest,
} from "@/lib/storefront/compiler/preview-server-observation";
import {
  classifyPreviewAddressProbe,
  previewAddressProbePath,
  START_PREVIEW_ID_HEADER,
  previewAddressBelongsTo,
  type PreviewAddressState,
} from "@/lib/storefront/service/preview-address-probe";
import { readPreviewErrorCode } from "@/lib/storefront/service/preview-proxy-observation";
import { pickPlatformHostnameEnv } from "@/lib/storefront/service/storefront-request-routing";
import {
  isPreviewSyncSkippedPath,
  syncPreviewFiles,
  type FencedPreviewFileWrite,
  type PreviewFileWrite,
} from "@/lib/storefront/service/preview-file-sync";
import {
  PREVIEW_INSTANCE_PATH,
  runFencedWriteInSandbox,
} from "@/lib/storefront/compiler/preview-write-fence-sandbox";
import type { PreviewContentWriteResult } from "@/lib/storefront/compiler/preview-content-write";
import {
  confirmContainerPreviewContent,
} from "@/lib/storefront/service/preview-content-confirm";
import {
  previewContentDraftGenerations,
  reportingInstance,
  withConfirmingInstance,
} from "@/lib/storefront/service/preview-content-basis";

/**
 * Starts and stops the dev server behind a Theme's Live Preview.
 *
 * Unlike a build, which compiles a frozen revision, the preview serves the
 * mutable workspace: it answers "what am I editing right now", so reading
 * anything else would show the author a Theme they had already moved on from.
 */

const themePreviewServerInputSchema = z.object({
  storefrontId: idSchema("storefront"),
  themeId: idSchema("storefront theme"),
});

const startThemePreviewServerInputSchema = themePreviewServerInputSchema.extend({
  deferIfStarterUninitialized: z.boolean().optional(),
});

const touchThemePreviewServerInputSchema = themePreviewServerInputSchema.extend(
  {
    /**
     * The origin the editor is currently framing.
     *
     * Checked rather than assumed: re-exposing a port mints a new address, so
     * a preview can be reachable at an address the author is not looking at.
     */
    previewOrigin: z.string().url().max(2048),
  },
);

type PreviewEnv = {
  /**
   * PROTOTYPE switch: `start` serves the Live Preview through the Start
   * server in workerd (theme-preview-start-runtime.ts). Unset keeps today's
   * client-only preview. Not for deployment.
   */
  MORPH_THEME_PREVIEW_RUNTIME?: string;
};

async function computePreviewWorkspaceFingerprint(parts: readonly string[]) {
  const bytes = new TextEncoder().encode(parts.join("\0"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export const startThemePreviewServer = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(startThemePreviewServerInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId } = input.data;

    // Resolved before any container or sidecar is touched. A preview with
    // nowhere safe to run should cost nothing and change nothing, and which
    // transport that is comes from the environment rather than from a flag.
    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    if (!selection.enabled) {
      return fail(selection.message, { error: selection.reason });
    }

    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });
    const preflightStartedAt = Date.now();
    const hasBatchedSnapshot =
      typeof themeSourceStore.getWorkspaceSnapshotWithGeneration === "function";
    // Taken before the drafts are read, so this start's snapshot is ordered
    // against every content sync into the same preview (6.5). Meanwhile the
    // workspace snapshot is independent of the ticket and enforces storefront /
    // theme ownership on its own, so both can run in parallel.
    const ticketPromise = (async () => {
      const startedAt = Date.now();
      const ticket = await takePreviewContentTicket({
        storefrontId,
        themeId,
        previewId,
      });
      return { ticket, ms: Date.now() - startedAt };
    })();
    const batchedSnapshotPromise = hasBatchedSnapshot
      ? (async () => {
          const startedAt = Date.now();
          try {
            const snapshot =
              await themeSourceStore.getWorkspaceSnapshotWithGeneration(
                storefrontId,
                themeId,
              );
            return {
              ok: true as const,
              snapshot,
              ms: Date.now() - startedAt,
            };
          } catch (error) {
            return {
              ok: false as const,
              error,
              ms: Date.now() - startedAt,
            };
          }
        })()
      : null;

    // Which collection drafts this start's snapshot holds, for the editor to
    // tell whether an item saved elsewhere is missing from it. Read before
    // the drafts are, so the snapshot is never older than what is named here;
    // unread, the editor syncs once as if it were.
    const collectionDraftsPromise = storefrontContentPublicationDal
      .readCollectionDraftFingerprint(storefrontId)
      .catch(() => null);

    const [{ ticket: contentTicket, ms: ticketMs }, collectionDrafts] =
      await Promise.all([ticketPromise, collectionDraftsPromise]);
    if (contentTicket === null) {
      await batchedSnapshotPromise?.catch(() => null);
      return fail("Storefront theme not found", { error: "NOT_FOUND" });
    }
    const [contentResult, snapshotResult] = await Promise.all([
      (async () => {
        const startedAt = Date.now();
        const read = await readPreviewContent({
          storefrontId,
          themeId,
          contentTicket,
        });
        return { read, ms: Date.now() - startedAt };
      })(),
      batchedSnapshotPromise ??
        (async () => {
          const startedAt = Date.now();
          try {
            const value = await readAtSourceGeneration(
              () => themeSourceStore.getSourceGeneration(storefrontId, themeId),
              () => themeSourceStore.getWorkspaceSnapshot(storefrontId, themeId),
            );
            return {
              ok: true as const,
              snapshot: {
                sourceGeneration: value.generation,
                entries: value.value,
              },
              ms: Date.now() - startedAt,
            };
          } catch (error) {
            return {
              ok: false as const,
              error,
              ms: Date.now() - startedAt,
            };
          }
        })(),
    ]);
    const preflightMs = Date.now() - preflightStartedAt;
    const { read, ms: contentMs } = contentResult;
    if (!read.ok) return read.failure;
    const { editorContext, previewContent } = read;
    // The files together with the generation they are: the preview refuses
    // a start read before a save it has already laid out, which only works
    // if the generation named here is the one these files were read at.
    if (!snapshotResult.ok) {
      const error = snapshotResult.error;
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("SOURCE_GENERATION_UNSTABLE")) {
        return fail("The theme is being saved; try the preview again.", {
          error: "SOURCE_GENERATION_UNSTABLE",
        });
      }
      throw error;
    }
    if (!snapshotResult.snapshot) {
      return fail("Storefront theme not found", { error: "NOT_FOUND" });
    }
    const entries = snapshotResult.snapshot.entries;
    const sourceGeneration = snapshotResult.snapshot.sourceGeneration;
    console.info(
      "[preview-observe] preview-preflight",
      JSON.stringify({
        previewId,
        batchedSnapshot: hasBatchedSnapshot,
        batchedContent: read.timings.batchedContent,
        ticketMs,
        contentMs,
        contentD1Ms: read.timings.d1Ms,
        contentD1SqlMs: read.timings.d1SqlMs,
        contentAssembleMs: read.timings.assembleMs,
        contentSignMediaMs: read.timings.signMediaMs,
        contentHashMs: read.timings.hashMs,
        snapshotMs: snapshotResult.ms,
        preflightMs,
        entryCount: entries.length,
        sourceGeneration,
      }),
    );
    if (entries.length === 0) {
      if (
        input.data.deferIfStarterUninitialized &&
        isEmptyStarterAwaitingProvision({
          framework: editorContext.theme.framework,
          previewRuntime: editorContext.theme.previewRuntime,
          starterVersion: editorContext.theme.starterVersion,
        })
      ) {
        return fail(
          "Initial Starter files are still being prepared before starting Live Preview.",
          { error: PREVIEW_STARTER_INITIALIZING_ERROR },
        );
      }
      return fail("This theme has no files to preview.", {
        error: "THEME_EMPTY",
      });
    }
    // Every file, binary ones by reference; their bytes are read as each is
    // written, through the blob store's digest check.
    const workspace = themePreviewWorkspaceInput(entries, (digest) =>
      themeSourceStore.readBinaryFile(digest),
    );
    // Whether the Theme needs an entry file is its framework's to say: an
    // Astro site is started from its config and has none.
    const astroThemes = astroThemesEnabled(
      env as unknown as Record<string, unknown>,
    );
    const framework = resolveThemeFramework(editorContext.theme.framework, {
      astroThemes,
    });
    const previewEntry = themePreviewEntry(
      workspace.entry,
      framework,
      workspace.files,
    );
    if (!previewEntry.ok) {
      return fail("This theme has no entry file.", {
        error: "THEME_ENTRY_MISSING",
      });
    }
    const entry = previewEntry.entry;

    // The Theme's own record first, read with its editor context above —
    // behind the same session and storefront check as everything else here;
    // a Theme recording none is previewed as the deployment says, as every
    // Theme was before it could record one (R-0, R1).
    const runtime = resolveThemePreviewRuntime({
      recorded: editorContext.theme.previewRuntime,
      deploymentEnvValue: (env as unknown as PreviewEnv)
        .MORPH_THEME_PREVIEW_RUNTIME,
    });
    // A Start Theme carrying its own build configuration is previewed with
    // it while the native build is on (otherwise its start is refused, as
    // its build is; tanstack-start-native-preview.ts), and only by running
    // its Start server: a native Theme has no client-only runtime.
    const nativeStartBuild = nativeStartBuildEnabled(
      env as unknown as Record<string, unknown>,
    );
    const ownStartConfig =
      framework.ok &&
      framework.framework.id === "tanstack-start" &&
      previewsWithOwnStartConfig(workspace.files, nativeStartBuild);
    // `client` is passed as nothing, exactly as before: the transports and
    // `previewContentRefresh` read only `start`.
    const previewRuntime =
      runtime.runtime === "start" || ownStartConfig
        ? ("start" as const)
        : undefined;
    // D3 Hide: an Astro site's guards, planned with the parser on exactly
    // the files laid out. The parser not answering plans every page
    // unguarded, so a page hiding a section fails instead of showing it.
    const astroHidePlan =
      framework.ok && framework.framework.id === "astro"
        ? await (async () => {
            const files = entries.flatMap((file) =>
              isBlobBackedThemeFile(file)
                ? []
                : [{ path: file.path, content: file.content }],
            );
            return planAstroHidePreviewGuards({
              // The parser of the toolchain these files choose, as the
              // preview server chooses it from them.
              binding: astroParserForFiles(env, files),
              files,
            });
          })()
        : undefined;
    // Awaited before the start: what the site may reach is known before any
    // of its code runs. Without it every other host is
    // refused, so a failure is no reason not to start.
    const siteNamed =
      selection.kind === "cloudflare-sandbox"
        ? previewSession(
            env as unknown as Record<string, unknown>,
            previewId,
          )
            .then((session) => session.setSite?.(storefrontId))
            .catch(() =>
              console.warn("[external-hosts] could not name a preview's site"),
            )
        : Promise.resolve();
    const server = selection.server;
    // What this start is planned for; every later sync names the identity of
    // the source it was checked against, and is written only into a server
    // started for the same one (preview-config-identity.ts).
    const previewConfig = await previewConfigIdentity(
      workspace.files,
      nativeStartBuild,
    );
    const externalAssets = "externalAssets" in snapshotResult.snapshot
      ? snapshotResult.snapshot.externalAssets
      : undefined;
    // Without them the site's code finds no secret, as before; a vault that
    // cannot be read is no reason to have no preview.
    const siteEnv = await siteSecretEnvironment(storefrontId, {
      values: true,
    }).catch(() => {
      console.warn("[external-hosts] could not read the site's secrets");
      return {};
    });
    await siteNamed;
    const started = await server.start({
      previewId,
      ...(Object.keys(siteEnv).length > 0 ? { siteEnv } : {}),
      previewConfig,
      files: workspace.files,
      entry,
      previewHostname: selection.previewHostname,
      previewContent,
      ...(astroHidePlan ? { astroHidePlan } : {}),
      ...(externalAssets && externalAssets.length > 0
        ? { externalAssets }
        : {}),
      fileVersions: workspace.fileVersions,
      sourceGeneration,
      loadBinary: workspace.loadBinary,
      // Only the host vars: on the sidecar transport this start leaves the
      // Worker, and the env beside them holds every secret.
      platformHostEnv: pickPlatformHostnameEnv(
        env as unknown as Record<string, unknown>,
      ),
      ...(previewRuntime ? { previewRuntime } : {}),
      // As the site records it: an Astro site is not previewed as Start, and
      // is previewed at all only where this server turns Astro on.
      framework: editorContext.theme.framework,
      astroThemes,
      ...(nativeStartBuild ? { nativeStartBuild } : {}),
    })
      // A start may expose the port again under a new address; this
      // isolate's `pv-` proxy asks for it afresh, whatever the outcome.
      .finally(() => forgetPreviewSdkUrl(previewId));
    if (!started.ok) {
      const traceId = recordPreviewStartFailure({
        stage: started.stage,
        errorMessage: started.errorMessage,
        logs: started.logs,
        attemptId: started.attemptId,
        ...(started.retryOf ? { retryOf: started.retryOf } : {}),
        storefrontId,
        themeId,
        previewId,
      });
      // A Theme's own build configuration that cannot be previewed: the
      // message names the files, the setting and the remedy, and is about
      // the author's own source, so it is the author's to read.
      if (started.stage === NATIVE_PREVIEW_STAGE) {
        return fail(`${started.errorMessage} (reference ${traceId})`, {
          error:
            /^([A-Z][A-Z0-9_]+):/.exec(started.errorMessage)?.[1] ??
            started.stage,
        });
      }
      // A start that stopped at the Theme's own packages: its lockfile is
      // refused, no build has installed it yet, or a root script failed.
      // About the author's own source, so the author reads it; the code is
      // what the editor offers a next step for (`THEME_DEPS_NOT_INSTALLED`:
      // one button that builds, then the preview starts by itself).
      if (started.stage === THEME_DEPENDENCY_PREVIEW_STAGE) {
        return fail(`${started.errorMessage} (reference ${traceId})`, {
          error:
            /^([A-Z][A-Z0-9_]+):/.exec(started.errorMessage)?.[1] ??
            started.stage,
        });
      }
      // An import across Start's client and server sides, by file and line:
      // the author's own source as well.
      if (started.stage === "import-protection") {
        return fail(`${started.errorMessage} (reference ${traceId})`, {
          error: started.stage,
        });
      }
      // A route file that cannot be read, most often saved half-written:
      // the author's own source too, and the editor starts the preview again
      // once a save lands.
      const routesMessage = themeRoutesPreviewMessage(started.errorMessage);
      if (routesMessage) {
        return fail(`${routesMessage} (reference ${traceId})`, {
          error: INVALID_THEME_ROUTES,
        });
      }
      return fail(
        `Could not start the Live Preview server. (reference ${traceId})`,
        { error: started.stage },
      );
    }
    // A start that recovered on its automatic retry (auto-retry v2, §4):
    // the interrupted first attempt is logged with its message, and the
    // answer names it without one. The editor ignores it; M1 acceptance
    // reads it and does not count the start as passed.
    const recoveredFrom = started.recoveredFrom
      ? recordPreviewStartRecovery({
          recoveredFrom: started.recoveredFrom,
          attemptId: started.attemptId,
          logs: started.logs,
          storefrontId,
          themeId,
          previewId,
        })
      : null;

    // The route manifest this start's own generator run recorded, as the
    // transport judged it against the files it laid out: stored and compared
    // with the route registry in shadow mode, after this answer
    // (preview-route-manifest.ts). Nothing below reads it.
    if (started.routeManifest) {
      const capture = started.routeManifest;
      afterResponse(
        recordPreviewRouteManifest({
          storefrontId,
          themeId,
          previewId,
          when: "start",
          capture,
          registryPages: (framework) =>
            registryStaticPagePaths(
              workspace.files.flatMap((file) =>
                "content" in file
                  ? [{ path: file.path, content: file.content }]
                  : [],
              ),
              framework,
            ),
        }),
      );
    }

    // Checked again on this side of the boundary. The URL comes back from the
    // container runtime or the sidecar, and the editor is about to frame it.
    const url = selection.admitAddress({
      url: started.url,
      env: env as unknown as Record<string, unknown>,
    });
    if (!url.ok) {
      await server.stop(previewId, started.processId);
      const traceId = recordPreviewStartFailure({
        stage: "preview-origin-rejected",
        errorMessage: url.reason,
        logs: started.logs,
        storefrontId,
        themeId,
        previewId,
      });
      return fail(
        `The Live Preview server returned an unusable address. (reference ${traceId})`,
        { error: url.reason },
      );
    }

    // On the container transport the editor frames the preview's `pv-` host,
    // which asks for a credential on every request (#214 P2), never the SDK
    // address: that one carries the port token and stays inside the Worker.
    const framed =
      selection.kind === "cloudflare-sandbox"
        ? framedPreviewAddress(url.url, previewId, selection.previewHostname)
        : { url: url.url, origin: url.origin, access: "open" as const };
    // The address above was the SDK's, checked as one. This is the origin a
    // browser is given, checked as what it must be: this preview's own `pv-`
    // host under the preview hostname, and nothing else there (not the
    // storefront, not the CMS, not the SDK host with its token).
    if (selection.kind === "cloudflare-sandbox") {
      const admitted = validateFramedPreviewOrigin({
        url: framed.url,
        hostname: selection.previewHostname,
        env: env as unknown as Record<string, unknown>,
        previewId,
      });
      if (!admitted.ok) {
        await server.stop(previewId, started.processId);
        const traceId = recordPreviewStartFailure({
          stage: "preview-origin-rejected",
          errorMessage: admitted.reason,
          logs: started.logs,
          storefrontId,
          themeId,
          previewId,
        });
        return fail(
          `The Live Preview server returned an unusable address. (reference ${traceId})`,
          { error: admitted.reason },
        );
      }
    }

    const workspaceFingerprint = await computePreviewWorkspaceFingerprint([
      PREVIEW_BRIDGE_SOURCE_HASH,
      previewRuntime ?? "client",
      framework.ok ? framework.framework.id : "unknown",
      entry ?? "",
      String(sourceGeneration),
    ]);
    // What the transport says it laid out and is serving, parsed and passed
    // on. Nothing is filled in here: a transport that reports none, or one
    // this Core cannot read, leaves the bridge unknown, and unknown is never
    // read as "supports". It unlocks no write either; those wait for the
    // page's own acknowledgement.
    const servingBridge = parsePreviewServing(
      (started as { serving?: unknown }).serving,
    );
    const contentRefresh = previewContentRefresh({
      previewRuntime,
      devServer: framework.ok && Boolean(framework.framework.preview.devServer),
    });

    return ok("Live Preview server ready", {
      previewId,
      attemptId: started.attemptId,
      url: framed.url,
      origin: framed.origin,
      // How the frame is admitted: `pv-exchange` frames the access flow first.
      access: framed.access,
      // Which transport served this, for the same reason the build runner now
      // reports it: after a deployment there is no sidecar, so "it must be the
      // container" is a code argument, and a code argument is what a bug breaks.
      // Reported as a name and timings, never the container handle itself.
      kind: selection.kind,
      readyMs: started.readyMs,
      timings: started.timings,
      ...(recoveredFrom ? { recoveredFrom } : {}),
      hoistedContentFields: started.hoistedContentFields,
      workspaceFingerprint,
      // The source generation this start read and laid out. The editor
      // holds an added page's preview proofs until a document of a start
      // at the page's generation is on screen.
      sourceGeneration,
      ...(started.verifiedFixedPage && started.attemptId
        ? {
            verifiedFixedPage: { ...started.verifiedFixedPage, sourceGeneration },
          }
        : {}),
      servingBridge,
      ...(servingBridge
        ? { bridgeCapabilities: [...servingBridge.bridge.capabilities] }
        : {}),
      // Whether the editor syncs saved content into this preview, and how the
      // canvas shows it once the preview confirms (A6b-2).
      contentRefresh,
      collectionDrafts,
      // A page shown only by reload (Astro, option B): the ticket this start's
      // snapshot was written under and Core's draft generation of each
      // template in it, for the editor to compare with the page's own
      // `morph-content` stamp. Narrowing only: Core never reads the stamp,
      // and no write is checked against these. Absent for every other start.
      ...(contentRefresh === "reload"
        ? {
            contentTicket,
            draftGenerations: previewContentDraftGenerations(
              previewContent.contentVersions,
            ),
          }
        : {}),
      // Which runtime served this start, and — for the client-only one —
      // where the Theme uses server functions or server APIs it cannot run,
      // read from the files this start previews (a static reading: it can
      // over- and under-report, is byte-bounded, and says when it could not
      // read everything). It never throws, so it cannot fail a start that has
      // already succeeded. TanStack Start Themes only: an Astro start, or one
      // whose framework did not resolve, gets none of these fields. The
      // editor shows it as a notice; nothing here changes how the preview runs.
      ...themePreviewRuntimeReport({
        previewRuntime,
        frameworkId: framework.ok ? framework.framework.id : null,
        files: workspace.files,
      }),
    });
  });

/**
 * Writes the author's current draft content into their running Live Preview,
 * and answers once the preview's Worker reads it (docs/astro-theme-plan.md
 * 6.5). For a page rendered on the server (Astro), which shows a content
 * edit only by reloading: the editor reloads the page after this applies,
 * never before, and never on a refusal.
 *
 * The snapshot is built here, from the saved drafts, as a start builds it —
 * the page never supplies content. Its ticket is taken before the drafts are
 * read, and the preview keeps the highest ticket it is given, so a sync
 * arriving after a newer one changes nothing.
 */
export const syncThemePreviewContent = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(themePreviewServerInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId } = input.data;

    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    if (!selection.enabled) {
      return fail(selection.message, { error: selection.reason });
    }
    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });
    const contentTicket = await takePreviewContentTicket({
      storefrontId,
      themeId,
      previewId,
    });
    if (contentTicket === null) {
      return fail("Storefront theme not found", { error: "NOT_FOUND" });
    }
    const outcome = await writePreviewContentUnderTicket({
      selection,
      storefrontId,
      themeId,
      previewId,
      contentTicket,
    });
    if (outcome.status === "read-failed") return outcome.failure;
    if (outcome.status === "write-threw") {
      return fail("Could not update the Live Preview content.", {
        error:
          outcome.error instanceof Error
            ? outcome.error.message
            : "WRITE_FAILED",
      });
    }
    // For the Astro basis ack (option B): Core's generations in this
    // snapshot, and the instance that confirmed it. Said to the editor only;
    // nothing Core checks reads them.
    const { written, draftGenerations } = outcome;
    logPreviewServerEvent("content-sync", {
      previewId,
      ticket: contentTicket,
      applied: written.applied,
      ...(written.applied ? {} : { reason: written.reason, held: written.ticket }),
    });
    if (!written.applied) {
      return {
        ...fail("The Live Preview is not showing the latest content yet.", {
          error: written.reason,
        }),
        ticket: written.ticket,
        // The ticket this sync was written under: what the editor asks
        // `confirmThemePreviewContent` about, rather than sending it again.
        sentTicket: contentTicket,
        draftGenerations,
      };
    }
    const instance = outcome.instance;
    return ok("Live Preview content applied", {
      ticket: written.ticket,
      // The snapshot this sync wrote, which `draftGenerations` describe; the
      // preview may already read a later one (`ticket`).
      sentTicket: contentTicket,
      draftGenerations,
      ...(instance ? { instance } : {}),
    });
  });

/**
 * The confirmation of a content sync alone (docs/astro-theme-plan.md 6.6):
 * whether the preview's running dev server now reads `ticket` or a later
 * one. For a sync whose answer was lost — asked again, never sent again
 * blindly. Writes nothing.
 */
export const confirmThemePreviewContent = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(
      themePreviewServerInputSchema.extend({
        ticket: z.number().int().positive(),
      }),
      data,
    ),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, ticket } = input.data;
    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    if (!selection.enabled) {
      return fail(selection.message, { error: selection.reason });
    }
    if (
      !(await storefrontThemeBuildDal.verifyThemeOwnership(storefrontId, themeId))
    ) {
      return fail("Storefront theme not found", { error: "NOT_FOUND" });
    }
    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });
    let confirmed: PreviewContentWriteResult;
    let confirmingInstance: () => string | null = () => null;
    try {
      confirmed =
        selection.kind === "cloudflare-sandbox"
          ? await (async () => {
              const recorded = withConfirmingInstance(
                await containerContentDeps(previewId, selection.previewHostname),
              );
              confirmingInstance = recorded.instance;
              return confirmContainerPreviewContent(recorded.deps, {
                ticket,
                instancePath: PREVIEW_INSTANCE_PATH,
              });
            })()
          : selection.confirmContent
            ? reportingInstance(
                await selection.confirmContent({ previewId, ticket }),
                (instance) => {
                  confirmingInstance = instance;
                },
              )
            : (() => {
                throw new Error("PREVIEW_CONTENT_SYNC_UNAVAILABLE");
              })();
    } catch (error) {
      return fail("Could not ask the Live Preview what it shows.", {
        error: error instanceof Error ? error.message : "CONFIRM_FAILED",
      });
    }
    if (!confirmed.applied) {
      return {
        ...fail("The Live Preview is not showing that content yet.", {
          error: confirmed.reason,
        }),
        ticket: confirmed.ticket,
      };
    }
    // The instance whose Worker confirmed it (either transport), for the
    // Astro basis ack's comparison in the editor; nothing Core checks.
    const instance = confirmingInstance();
    return ok("Live Preview content confirmed", {
      ticket: confirmed.ticket,
      ...(instance ? { instance } : {}),
    });
  });

/**
 * An editor is opening: its preview's container is started now, while the
 * page reads what `startThemePreviewServer` needs. Only a preview this
 * account started before is; nothing of the Theme is read or written.
 */
export const wakeThemePreviewServer = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(themePreviewServerInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId } = input.data;
    const bindings = env as unknown as Record<string, unknown>;
    const selection = createServerThemePreviewServer(bindings);
    if (selection.enabled && selection.kind === "cloudflare-sandbox") {
      if (
        !(await storefrontThemeBuildDal.verifyThemeOwnership(
          storefrontId,
          themeId,
        ))
      ) {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      const previewId = await deriveThemePreviewSessionId({
        storefrontId,
        themeId,
        userId: context.user.id,
      });
      // The start that follows says what is wrong, if anything is.
      waitUntil(
        Promise.resolve(previewSession(bindings, previewId))
          .then((session) => session.wake())
          .catch(() => undefined),
      );
    }
    return ok("Live Preview is being prepared", null);
  });

export const getThemePackagesState = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    parseInput(
      themePreviewServerInputSchema.extend({
        installKey: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      }),
      data,
    ),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, installKey } = input.data;
    if (
      !(await storefrontThemeBuildDal.verifyThemeOwnership(
        storefrontId,
        themeId,
      ))
    ) {
      return fail("Storefront theme not found", { error: "NOT_FOUND" });
    }
    const { readThemePackagesState } = await import(
      "@/lib/storefront/service/theme-packages-ahead"
    );
    return ok(
      "Packages read",
      await readThemePackagesState(storefrontId, themeId, installKey),
    );
  });

export const stopThemePreviewServer = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(themePreviewServerInputSchema, data))
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId } = input.data;

    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });
    // First, so an admin save's warm that lands while this stops leaves
    // the preview alone instead of waking it (preview-content-warm.ts).
    await forgetPreviewEditorSync(previewId);
    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    // Stopping something that is not running is the same outcome as stopping
    // it, so a failure here is not worth surfacing to the author — and neither
    // is having no transport to stop, which is the same nothing.
    if (selection.enabled) {
      await selection.server.stop(previewId).catch(() => {});
    }
    forgetPreviewSdkUrl(previewId);

    return ok("Live Preview server stopped", { previewId });
  });

const setThemePreviewRuntimeInputSchema = themePreviewServerInputSchema.extend({
  /** The runtime to record, or null to inherit the deployment's again. */
  previewRuntime: z.enum(THEME_PREVIEW_RUNTIMES).nullable(),
  /**
   * What the author last saw the Theme record (null: none). Required: the
   * write is a compare-and-set on it, never a blind overwrite.
   */
  expectedPreviewRuntime: z.enum(THEME_PREVIEW_RUNTIMES).nullable(),
});

/**
 * Records the Live Preview runtime a Theme is previewed with, or clears it
 * back to the deployment's (R-0, R1; the author's choice, D1 (b)). A Theme
 * of another framework (Astro) is refused `start`. Written only while the
 * Theme still records what the author saw; otherwise refused as
 * `PREVIEW_RUNTIME_CONFLICT` with what it does record. Leaving start is
 * refused as `PREVIEW_RUNTIME_START_REQUIRED` (with the paths) while the
 * Theme holds files only the full Start preview can run, and answered as
 * `PREVIEW_RUNTIME_SOURCE_CHANGED` (with the generation) when the files
 * changed under that check. Takes effect on the
 * preview's next start, which the editor asks for once this answers;
 * nothing here touches a running preview.
 */
export const setThemePreviewRuntime = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(setThemePreviewRuntimeInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, previewRuntime, expectedPreviewRuntime } =
      input.data;
    try {
      const result = await storefrontThemeDal.setPreviewRuntime({
        storefrontId,
        themeId,
        previewRuntime,
        expectedPreviewRuntime,
      });
      if (!result) {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      if (!result.ok && result.error === "PREVIEW_RUNTIME_CONFLICT") {
        return {
          ...fail(
            "The Live Preview runtime was changed elsewhere. Showing the current one.",
            { error: result.error },
          ),
          // What the Theme records now, so the editor shows it rather than
          // sending its stale choice again.
          previewRuntime: result.previewRuntime,
        };
      }
      if (!result.ok && result.error === "PREVIEW_RUNTIME_START_REQUIRED") {
        return {
          ...fail(
            `This Theme holds files that only the full Start preview can run (${result.paths.join(", ")}), so it stays on Start. Nothing was switched.`,
            { error: result.error },
          ),
          // Which files hold it there, for the editor to name.
          paths: result.paths,
        };
      }
      if (!result.ok && result.error === "PREVIEW_RUNTIME_SOURCE_CHANGED") {
        return {
          ...fail(
            "The Theme's files changed while its preview runtime was being switched. Nothing was switched; try again.",
            { error: result.error },
          ),
          sourceGeneration: result.sourceGeneration,
        };
      }
      if (!result.ok) {
        return fail(
          "Only a TanStack Start Theme can use the full Start preview.",
          { error: result.error },
        );
      }
      return ok("Live Preview runtime saved", {
        previewRuntime: result.previewRuntime,
      });
    } catch (error) {
      return failure(
        "Set theme preview runtime error",
        error,
        "UPDATE_FAILED",
        "Failed to save the Live Preview runtime",
      );
    }
  });

const setThemeFrameworkInputSchema = themePreviewServerInputSchema.extend({
  /** The only framework this records: there is no way back from it. */
  framework: z.literal("astro"),
  /**
   * What the author last saw the Theme record. Required, and only null: the
   * write is a compare-and-set from "records no framework", never a blind
   * overwrite and never a conversion of a recorded one.
   */
  expectedFramework: z.null(),
});

/**
 * Records the site's Theme as an Astro project
 * (`storefront_themes.framework`), where Astro Themes are available: local
 * development, and a deployment that says it is staging
 * (`astroThemesEnabled`). Everywhere else, production included, it answers
 * `THEME_FRAMEWORK_UNAVAILABLE` before it reads its input or the database,
 * so the write path does not exist there.
 *
 * One way only, from recording none to `astro`, as a compare-and-set
 * (`storefrontThemeDal.setFramework`); a Theme that already records a
 * framework is answered `THEME_FRAMEWORK_CONFLICT` with what it records. The
 * Theme's files, templates, Documents, builds and releases are left as they
 * are; the recorded Live Preview runtime is cleared with it. Takes effect on
 * the preview's next start, which the editor asks for once this answers.
 */
export const setThemeFramework = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(setThemeFrameworkInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input }) => {
    if (!astroThemesEnabled(env as unknown as Record<string, unknown>)) {
      return fail("Astro Themes are not available on this deployment.", {
        error: "THEME_FRAMEWORK_UNAVAILABLE",
      });
    }
    if (!input.success) return input;
    const { storefrontId, themeId, framework, expectedFramework } = input.data;
    try {
      const result = await storefrontThemeDal.setFramework({
        storefrontId,
        themeId,
        framework,
        expectedFramework,
      });
      if (!result) {
        return fail("Storefront theme not found", { error: "NOT_FOUND" });
      }
      if (!result.ok && result.error === "THEME_FRAMEWORK_CONFLICT") {
        return {
          ...fail(
            "This site already records a framework. Showing the current one.",
            { error: result.error },
          ),
          // What the Theme records now, for the editor to show.
          framework: result.framework,
        };
      }
      if (!result.ok) {
        return fail("A site can only be recorded as Astro here.", {
          error: result.error,
        });
      }
      return ok("Site recorded as Astro", {
        framework: result.framework,
        // Cleared with it: an Astro site records no Live Preview runtime.
        previewRuntime: null,
      });
    } catch (error) {
      return failure(
        "Set theme framework error",
        error,
        "UPDATE_FAILED",
        "Failed to record the site as Astro",
      );
    }
  });

/**
 * Keeps a preview someone is watching awake, and reports whether it still is.
 *
 * Called on a timer while the editor holds a healthy preview. Both halves
 * matter: the call renews the sandbox's idle deadline, which an open preview
 * page does not, and its answer is the only way to learn that the sandbox
 * died — the page stays loaded in the browser and keeps answering the
 * editor's heartbeat long after the container behind it has gone.
 *
 * The answer is about the address the editor named, not about the container
 * in general. A dev server can keep running behind an exposed port that has
 * lapsed, and re-exposing mints a new address while the old one stops
 * resolving; in both cases the process list says yes and the author is
 * looking at a preview that returns 410.
 *
 * An editor that closes simply stops calling, and the preview sleeps on its
 * own schedule. Nothing here pins a container awake for an author who left.
 */
export const touchThemePreviewServer = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(touchThemePreviewServerInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, previewOrigin } = input.data;

    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    if (!selection.enabled) {
      return ok("Live Preview server checked", {
        previewId: null,
        serving: false,
      });
    }

    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });
    // The frame names the stable `pv-` host; the checks compare against the
    // SDK's current address for it.
    const expectedOrigin =
      selection.kind === "cloudflare-sandbox"
        ? await sdkOriginForFramed(
            env as unknown as Record<string, unknown>,
            previewOrigin,
            previewId,
            selection.previewHostname,
          )
        : previewOrigin;
    if (expectedOrigin === null) {
      return ok("Live Preview server checked", {
        previewId: previewId as string | null,
        serving: false,
      });
    }
    const servingInput = {
      previewId,
      previewHostname: selection.previewHostname,
      expectedOrigin,
    };
    // The same question; a transport that names its dev server instances
    // also says which one is serving, so the editor can tell a restarted
    // server on the same address from the one its frame was loaded from.
    const described = selection.describeServing
      ? await selection.describeServing(servingInput)
      : {
          serving: await selection.server.isServing(servingInput),
          servedInstance: null,
        };
    // Not a failure of this request: "the preview is gone" is an answer, and
    // the editor decides what to do about it.
    return ok("Live Preview server checked", {
      previewId: previewId as string | null,
      serving: described.serving,
      ...(described.servedInstance
        ? { servedInstance: described.servedInstance }
        : {}),
    });
  });

const probeThemePreviewAddressInputSchema =
  touchThemePreviewServerInputSchema.extend({
    /**
     * How far the frame says it has come, for the log only: which wait this
     * is, and why the editor has not given up on it.
     */
    waiting: z
      .object({
        phase: z.enum(["loading-frame", "syncing-source"]),
        visible: z.boolean(),
        reached: z.array(z.string().max(20)).max(10),
        resources: z.number().int().min(0),
        elapsedMs: z.number().min(0),
      })
      .optional(),
  });

/**
 * Whether the address a loading preview frame uses still answers.
 *
 * Asked while a frame is loading — early, and again when the frame reports a
 * refused request — so an address left stale by a container restart is
 * noticed in seconds rather than at the load timeout. The answer comes from
 * one request sent through the same Sandbox proxy the frame's requests use,
 * so it covers the page itself as well as its modules. It is an answer for
 * the editor to act on, never an action: nothing here restarts anything.
 */
export const probeThemePreviewAddress = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(probeThemePreviewAddressInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, previewOrigin, waiting } = input.data;

    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    const answer = (state: PreviewAddressState, status: number | null) =>
      ok("Live Preview address checked", { state, status });
    if (!selection.enabled) return answer("unknown", null);

    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });

    // The local sidecar has no preview proxy and no refusal to observe; its
    // own liveness answer is the whole of what can be asked.
    if (selection.kind !== "cloudflare-sandbox") {
      const serving = await selection.server.isServing({
        previewId,
        previewHostname: selection.previewHostname,
        expectedOrigin: previewOrigin,
      });
      return answer(serving ? "serving" : "stale", null);
    }

    const sdkOrigin = await sdkOriginForFramed(
      env as unknown as Record<string, unknown>,
      previewOrigin,
      previewId,
      selection.previewHostname,
    );
    if (sdkOrigin === null) return answer("stale", null);
    const address = previewAddressBelongsTo({
      previewOrigin: sdkOrigin,
      previewId,
      previewHostname: selection.previewHostname,
      port: THEME_PREVIEW_SERVER_PORT,
    });
    if (!address) return answer("unknown", null);

    try {
      const response = await forwardToPreviewContainer(
        new Request(new URL(previewAddressProbePath(), address), {
          headers: { Accept: "*/*" },
          signal: AbortSignal.timeout(10_000),
        }),
        env as unknown as Record<string, unknown>,
      );
      if (!response) return answer("unknown", null);
      const code =
        response.status >= 400 ? await readPreviewErrorCode(response) : null;
      if (response.status < 400) await response.body?.cancel();
      const state = classifyPreviewAddressProbe(response.status, code, {
        expected: previewId,
        actual: response.headers.get(START_PREVIEW_ID_HEADER),
      });
      logPreviewServerEvent("probe", {
        previewId,
        framedAddress: previewAddressDigest(previewOrigin),
        status: response.status,
        code,
        state,
        ...(waiting ? { waiting } : {}),
      });
      return answer(state, response.status);
    } catch {
      return answer("unknown", null);
    }
  });

const applyThemePreviewFilesInputSchema = themePreviewServerInputSchema.extend({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(1024),
        content: z.string().max(2_000_000),
        /** The saved version this copy was edited from; `null` if never saved. */
        baseVersion: z.number().int().positive().nullable(),
      }),
    )
    .min(1)
    .max(200),
});

/**
 * Writes edited Theme files into the container already serving the preview.
 *
 * Updates reach a real preview as files, not as a message: Vite is watching
 * that workspace, so writing them is what makes the page update, and it
 * updates by hot module replacement rather than by reloading — which is the
 * whole reason for running a real Theme, since a reload would throw away the
 * state the author is looking at.
 *
 * The bridge confirms afterwards, when the page has actually updated. Nothing
 * here reports success on the author's behalf: this says the files were
 * written, which is a different claim from the preview showing them.
 */
export const applyThemePreviewFiles = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(applyThemePreviewFilesInputSchema, data),
  )
  .middleware([commerceAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { storefrontId, themeId, files } = input.data;

    for (const file of files) {
      // Saved in the Theme but never part of the preview's workspace; the
      // sync below reports it as skipped instead of refusing the whole save.
      if (isPreviewSyncSkippedPath(file.path)) continue;
      const refusal = refuseThemeWorkspacePath(file.path);
      if (refusal) {
        return fail(refusal, { error: "RESERVED_THEME_PATH" });
      }
    }

    const previewId = await deriveThemePreviewSessionId({
      storefrontId,
      themeId,
      userId: context.user.id,
    });
    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    // The Theme's framework, by its own record (one owned row, no Document
    // read: a legacy draft that no longer parses cannot block an unrelated
    // Start sync; Codex D2 diff review). Only an Astro site's sync derives
    // its Hide plan; a failed read fails the sync, never skips the plan.
    let themeFramework: string | null;
    try {
      themeFramework = await storefrontThemeFileDal.readOwnedFramework(
        storefrontId,
        themeId,
      );
    } catch (error) {
      return fail("Could not update the Live Preview server.", {
        error: error instanceof Error ? error.message : "FRAMEWORK_READ_FAILED",
      });
    }

    // How the files reach the preview; everything before it — the check
    // against what is saved and the preview passes — is `syncPreviewFiles`.
    // `generation` is the one the saved files this sync was checked against
    // were read at, handed over by `syncPreviewFiles` — never read again
    // here, where a save landing in between would stamp these files with a
    // generation they do not belong to.
    // The dev server instance the sidecar wrote for, when it names one: the
    // editor compares it with the one its frame was loaded from.
    let servedInstance: PreviewServedInstance | null = null;
    // The config identity of the saved source this sync was checked against,
    // read with it in `readSaved` below (preview-config-identity.ts).
    let syncedConfig: string | null = null;
    const write = async (
      writable: readonly FencedPreviewFileWrite[],
      generation: number | null,
    ): Promise<{
      changed: string[];
      unchanged: string[];
      refused: string[];
    }> => {
      // The write boundary's own check, as the sidecar's: a sync skips a
      // Theme file under `.morph/` or `.wrangler/` before it gets here, and
      // none may ever reach a workspace, where it could replace the
      // generated config a running preview reloads.
      for (const file of writable) {
        const reserved = refuseReservedPreviewSyncPath(file.path, file, generation);
        if (reserved) throw new Error(reserved);
      }
      if (selection.enabled && selection.applyFiles) {
        // A sidecar's filesystem is in another process. It applies the same
        // fence and "only write what differs" rule on its side, because there
        // it is what decides whether Vite rebuilds.
        const applied = await selection.applyFiles({
          previewId,
          files: writable,
          generation,
          ...(syncedConfig !== null ? { config: syncedConfig } : {}),
        });
        servedInstance = parsePreviewServedInstance(applied.servedInstance);
        return {
          changed: [...applied.changed],
          unchanged: [...applied.unchanged],
          refused: [...(applied.refused ?? [])],
        };
      }

      const sandbox = await previewSession(
        env as unknown as Record<string, unknown>,
        previewId,
      );
      let reexposedAddress: string | null = null;
      // One step in the container: compare each file's version with the
      // newest written, write only what differs, record the versions. Done as
      // separate calls from here, another request could land between them.
      // Only files that differ are written: Vite rebuilds on every write, and
      // a rebuild the author did not ask for costs them the state they were
      // looking at. Before the first one, the workspace marker is set dirty,
      // so a start that runs meanwhile, or after a write that stopped
      // halfway, reads the disk back instead of trusting it.
      const fenced = await runFencedWriteInSandbox(sandbox, {
        op: "write",
        root: "/workspace",
        files: writable,
        generation,
        ...(syncedConfig !== null ? { config: syncedConfig } : {}),
        marker: {
          path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
          content: newDirtyWorkspaceMarker(),
        },
      });
      // Laid out for another build configuration (a config save whose
      // restart has not landed, or was refused): nothing was written, and
      // the editor reconnects.
      if (fenced.configStale) throw new Error(previewConfigStaleMessage());
      const { changed, unchanged, refused } = fenced;
      const workspaceFingerprintInvalidated = changed.length > 0;

      // Re-exposed through the same selection that chose the transport, so
      // the host a preview is reached on is decided in one place rather than
      // re-derived here from a binding.
      if (
        selection.enabled &&
        selection.kind === "cloudflare-sandbox" &&
        typeof sandbox.exposePort === "function"
      ) {
        const exposed =
          typeof sandbox.getExposedPorts === "function"
            ? await sandbox
                .getExposedPorts(selection.previewHostname)
                .catch(() => [])
            : [];
        const isPortActive = exposed.some(
          (entry) =>
            entry.port === THEME_PREVIEW_SERVER_PORT &&
            entry.status === "active",
        );
        if (!isPortActive) {
          const reexposed = await sandbox
            .exposePort(THEME_PREVIEW_SERVER_PORT, {
              hostname: selection.previewHostname,
              name: "live-preview",
            })
            .finally(() => forgetPreviewSdkUrl(previewId));
          reexposedAddress =
            previewAddressDigest(
              (reexposed as { url?: string } | undefined)?.url,
            ) ?? "unknown";
        }
      }

      // An incremental write leaves the marker `dirty`, so the next start
      // from any tab rewrites the workspace and restarts Vite; a re-expose
      // replaces the address every tab is framing. Both reach beyond this
      // tab, so both are recorded.
      logPreviewServerEvent("sync", {
        previewId,
        changed: changed.length,
        unchanged: unchanged.length,
        markedWorkspaceDirty: workspaceFingerprintInvalidated,
        reexposedAddress,
        refused: refused.length,
      });
      return { changed, unchanged, refused };
    };

    let syncedBinaryPaths: string[] = [];
    const routesDirectories = (["tanstack-start", "astro"] as const).map(
      (framework) => `${routeManifestSourceDirectory(framework)}/`,
    );
    const touchesRoutesDirectory = (path: string) =>
      routesDirectories.some((directory) => path.startsWith(directory));
    let syncedSnapshot: {
      prepared: Array<{ path: string; content: string }>;
      saved: Array<{ path: string; content: string }>;
    } | null = null;
    let result: Awaited<ReturnType<typeof syncPreviewFiles>>;
    try {
      result = await syncPreviewFiles({
        files,
        readSaved: async (paths) => {
          const buildRead = async (
            workspaceEntries: readonly (Awaited<
              ReturnType<typeof themeSourceStore.getWorkspaceSnapshot>
            >[number])[],
            savedFiles: ReadonlyMap<
              string,
              { version: number; content: string }
            >,
          ) => {
            // Not part of the sync's source graph, but part of what
            // the workspace holds: the route manifest's Host check needs
            // to know of a binary file under the routes directory.
            syncedBinaryPaths = workspaceEntries.flatMap((entry) =>
              isBlobBackedThemeFile(entry) ? [entry.path] : [],
            );
            syncedConfig = await previewConfigIdentity(
              workspaceEntries.flatMap((entry) =>
                isBlobBackedThemeFile(entry)
                  ? []
                  : [{ path: entry.path, content: entry.content }],
              ),
              nativeStartBuildEnabled(
                env as unknown as Record<string, unknown>,
              ),
            );
            return {
              files: savedFiles,
              sourceFiles: workspaceEntries.flatMap((entry) =>
                isBlobBackedThemeFile(entry)
                  ? []
                  : [
                      {
                        path: entry.path,
                        content: entry.content,
                        version: entry.version,
                      },
                    ],
              ),
            };
          };
          if (
            typeof themeSourceStore.getSourceFilesWithGeneration === "function"
          ) {
            const snapshot =
              await themeSourceStore.getSourceFilesWithGeneration(
                storefrontId,
                themeId,
              );
            if (!snapshot) {
              return {
                files: new Map<string, { version: number; content: string }>(),
                sourceFiles: [],
                generation: null,
              };
            }
            const wanted = new Set(paths);
            const savedFiles = new Map<
              string,
              { version: number; content: string }
            >();
            for (const entry of snapshot.files) {
              if (wanted.has(entry.path)) {
                savedFiles.set(entry.path, {
                  version: entry.version,
                  content: entry.content,
                });
              }
            }
            syncedBinaryPaths = snapshot.binaryRoutePaths;
            syncedConfig = await previewConfigIdentity(
              snapshot.files.map((entry) => ({
                path: entry.path,
                content: entry.content,
              })),
              nativeStartBuildEnabled(
                env as unknown as Record<string, unknown>,
              ),
            );
            return {
              files: savedFiles,
              sourceFiles: snapshot.files.map((entry) => ({
                path: entry.path,
                content: entry.content,
                version: entry.version,
              })),
              generation: snapshot.sourceGeneration,
            };
          }
          if (
            typeof themeSourceStore.getWorkspaceSnapshotWithGeneration ===
            "function"
          ) {
            const snapshot =
              await themeSourceStore.getWorkspaceSnapshotWithGeneration(
                storefrontId,
                themeId,
              );
            if (!snapshot) {
              return {
                files: new Map<string, { version: number; content: string }>(),
                sourceFiles: [],
                generation: null,
              };
            }
            const wanted = new Set(paths);
            const savedFiles = new Map<
              string,
              { version: number; content: string }
            >();
            for (const entry of snapshot.entries) {
              if (!isBlobBackedThemeFile(entry) && wanted.has(entry.path)) {
                savedFiles.set(entry.path, {
                  version: entry.version,
                  content: entry.content,
                });
              }
            }
            const value = await buildRead(snapshot.entries, savedFiles);
            return { ...value, generation: snapshot.sourceGeneration };
          }
          const { value, generation } = await readAtSourceGeneration(
            () => themeSourceStore.getSourceGeneration(storefrontId, themeId),
            async () => {
              const [savedFiles, workspaceEntries] = await Promise.all([
                storefrontThemeFileDal.listSavedFiles(
                  storefrontId,
                  themeId,
                  paths,
                ),
                themeSourceStore.getWorkspaceSnapshot(storefrontId, themeId),
              ]);
              return buildRead(workspaceEntries, savedFiles);
            },
          );
          return { ...value, generation };
        },
        // The same passes the workspace was laid out with. A file written
        // without them would lose its editor identity the moment it was saved,
        // and the preview would quietly stop being selectable.
        prepare: (changedFiles, sourceFiles) => {
          const prepared = prepareChangedSourcesForLivePreview(
            changedFiles,
            sourceFiles,
            {
              includeSnapshot: changedFiles.some((file) =>
                touchesRoutesDirectory(file.path),
              ),
            },
          );
          // Every file of this snapshot as the passes leave it, and as it
          // was saved: kept only when a routes directory path is involved,
          // since `recordPreviewRouteManifestAfterSync` only runs then.
          if (
            changedFiles.some((file) => touchesRoutesDirectory(file.path)) ||
            prepared.files.some((file) => touchesRoutesDirectory(file.path))
          ) {
            const changed = new Map(
              changedFiles.map((file) => [file.path, file.content]),
            );
            syncedSnapshot = {
              prepared: prepared.snapshot.map((file) => ({
                path: file.path,
                content: file.content,
              })),
              saved: [
                ...sourceFiles
                  .filter((file) => !changed.has(file.path))
                  .map((file) => ({ path: file.path, content: file.content })),
                ...changedFiles.map((file) => ({
                  path: file.path,
                  content: file.content,
                })),
              ],
            };
          }
          return prepared.files;
        },
        isGenerated: isPreviewSyncSkippedPath,
        // D3 Hide: the plan is a function of every source file (a reader in
        // any module can make a section unhideable), so any change but a
        // stylesheet's plans again. The parser not answering plans every
        // page unguarded (fail closed), never keeps an older plan.
        ...(themeFramework === "astro"
          ? {
              derive: async (snapshotFiles: readonly PreviewFileWrite[]) => {
                if (files.every((file) => file.path.endsWith(".css"))) return [];
                const plan = await planAstroHidePreviewGuards({
                  binding: astroParserForFiles(env, snapshotFiles),
                  files: snapshotFiles,
                });
                return [
                  {
                    path: ASTRO_HIDE_PREVIEW_PLAN_PATH,
                    content: astroHidePreviewPlanText(plan),
                  },
                ];
              },
            }
          : {}),
        write,
      });
    } catch (error) {
      return fail("Could not update the Live Preview server.", {
        error: error instanceof Error ? error.message : "WRITE_FAILED",
      });
    }

    if (!result.ok) {
      return {
        ...fail(
          `Newer versions of these files were saved elsewhere, possibly from ${POSSIBLE_SAVE_SOURCES}; this tab's copy is out of date.`,
          { error: "PREVIEW_SOURCE_STALE" },
        ),
        stalePaths: result.stalePaths,
      };
    }

    // A sync that changed a file under a routes directory (Start's
    // src/routes/, Astro's src/pages/): the preview records again (Start's
    // generator, or Astro's astro:routes:resolved hook), and its new record
    // is read, judged against the files this sync left and stored in shadow
    // mode, after this answer (preview-route-manifest.ts). Which framework's
    // directory counts is decided with the Theme's record, below. Nothing
    // here waits for it or reads it.
    const snapshot = syncedSnapshot as {
      prepared: Array<{ path: string; content: string }>;
      saved: Array<{ path: string; content: string }>;
    } | null;
    if (
      snapshot &&
      selection.enabled &&
      result.changed.some(touchesRoutesDirectory)
    ) {
      const sandboxRecord = async (file: string) => {
        // Bounded like a start's read: one step in the container, and timed.
        return readSandboxRouteRecord(
          await previewSession(
            env as unknown as Record<string, unknown>,
            previewId,
          ),
          file,
        );
      };
      const readRecord = selection.readRouteManifest
        ? () => selection.readRouteManifest!(previewId)
        : async () => {
            const read = await sandboxRecord(THEME_PREVIEW_ROUTE_MANIFEST_PATH);
            return read.kind === "text" ? read.text : null;
          };
      afterResponse(
        recordPreviewRouteManifestAfterSync({
          storefrontId,
          themeId,
          previewId,
          // Only where a start laid the capture out: a Start Theme in the
          // Start preview, or an Astro Theme in its Astro preview, by the
          // Theme's own record, a change to that framework's routes, and a
          // serving instance that was launched that way. The saved runtime
          // alone is not enough: it can change before the serving preview
          // restarts.
          captures: () =>
            syncRouteManifestFramework({
              theme: async () => {
                const editor = await storefrontThemeDal.findEditorContext(
                  storefrontId,
                  themeId,
                );
                return editor
                  ? {
                      framework: editor.theme.framework,
                      recordedPreviewRuntime: editor.theme.previewRuntime,
                    }
                  : null;
              },
              deploymentPreviewRuntime: (env as unknown as PreviewEnv)
                .MORPH_THEME_PREVIEW_RUNTIME,
              changed: result.changed,
              serving: selection.readRouteManifest
                ? // The sidecar answers a record only for an instance it
                  // started with a capture (readRouteManifest).
                  async () => true
                : // The container's workspace holds a framework's capture
                  // marker only when its start laid that capture out.
                  async (framework) =>
                    launchedWithRouteManifestCapture(
                      await sandboxRecord(
                        `/workspace/${routeManifestCaptureMarker(framework).path}`,
                      ),
                      framework,
                    ),
            }),
          read: readRecord,
          files: routeSourceAfterSync({
            prepared: snapshot.prepared,
            binaryPaths: syncedBinaryPaths,
          }),
          registryPages: (framework) =>
            registryStaticPagePaths(snapshot.saved, framework),
        }),
      );
    }

    return ok("Live Preview files written", {
      previewId,
      changed: result.changed,
      unchanged: result.unchanged,
      skipped: result.skipped,
      ...(servedInstance ? { servedInstance } : {}),
    });
  });

/**
 * Runs shadow-mode work after the request has answered, where the runtime
 * can keep it alive; otherwise it simply runs. `work` never rejects.
 */
function afterResponse(work: Promise<void>): void {
  try {
    waitUntil(work);
  } catch {
    void work;
  }
}

/** The `pv-` address the editor frames for an SDK address: same path and port. */
function framedPreviewAddress(
  sdkUrl: string,
  previewId: string,
  previewParentHostname: string,
): { url: string; origin: string; access: "pv-exchange" } {
  const origin = previewAccessOriginFor(sdkUrl, previewId, previewParentHostname);
  const sdk = new URL(sdkUrl);
  return {
    url: `${origin}${sdk.pathname}${sdk.search}`,
    origin,
    access: "pv-exchange",
  };
}
