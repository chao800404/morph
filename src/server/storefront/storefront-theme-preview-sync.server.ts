import {
  PREVIEW_CONFIG_PATHS,
  previewConfigIdentity,
} from "@/lib/storefront/compiler/preview-config-identity";
import { env, waitUntil } from "cloudflare:workers";
import type { PreviewContentWriteResult } from "@/lib/storefront/compiler/preview-content-write";
import {
  PREVIEW_INSTANCE_PATH,
  runPreviewContentRequestInSandbox,
  type FenceSandbox,
} from "@/lib/storefront/compiler/preview-write-fence-sandbox";
import { storefrontThemeFileDal } from "@/lib/storefront/dal/storefront-theme-file.dal";
import { previewAddressProbePath } from "@/lib/storefront/service/preview-address-probe";
import {
  previewContentDraftGenerations,
  reportingInstance,
  withConfirmingInstance,
} from "@/lib/storefront/service/preview-content-basis";
import {
  readPreviewContentProbe,
  writeContainerPreviewContent,
  type PreviewContentConfirmDeps,
} from "@/lib/storefront/service/preview-content-confirm";
import {
  warmPreviewContent,
  type WarmPreviewContentResult,
} from "@/lib/storefront/service/preview-content-warm";
import {
  previewProxyEnv,
  previewSandboxBinding,
} from "@/lib/storefront/service/preview-sandbox-binding";
import { fail } from "@/lib/db/server-result";
import { storefrontCollectionDraftDal } from "@/lib/storefront/dal/storefront-collection-draft.dal";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import { storefrontPreviewContentTicketDal } from "@/lib/storefront/dal/storefront-preview-content-ticket.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { storefrontThemeDal } from "@/lib/storefront/dal/storefront-theme.dal";
import type { StorefrontThemeWorkspaceEntryDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  THEME_PREVIEW_SERVER_PORT,
  type PreviewServerTimings,
} from "@/lib/storefront/compiler/cloudflare-sandbox-vite-preview-server";
import {
  createThemePreviewContentSnapshot,
  previewContentDigest,
  type ThemePreviewContentSnapshot,
} from "@/lib/storefront/compiler/theme-preview-content";
import { readConsistentPreviewContent } from "@/lib/storefront/service/preview-content-read";
import { readDraftCollections } from "@/lib/storefront/service/storefront-collection-preview";
import { storefrontCollectionService } from "@/lib/storefront/service/storefront-collection.service";
import { pickPlatformHostnameEnv } from "@/lib/storefront/service/storefront-request-routing";
import {
  astroThemesEnabled,
  nativeStartBuildEnabled,
} from "@/lib/storefront/service/theme-build-service.factory";
import {
  createServerThemePreviewServer,
  type ThemePreviewServerSelection,
} from "@/lib/storefront/service/theme-preview-server.factory";
import { deriveThemePreviewSessionId } from "@/lib/storefront/service/theme-preview-session-id";
import {
  themePreviewEntry,
  themePreviewWorkspaceInput,
} from "@/lib/storefront/service/theme-preview-workspace-files";
import { themeSourceStore } from "@/lib/storefront/storage/theme-storage.server";
import { resolveThemeFramework } from "@/lib/storefront/theme-framework";
import { resolveThemePreviewRuntime } from "@/lib/storefront/theme-preview-runtime";
import { forgetPreviewSdkUrl } from "../preview-access-sandbox";
import { withSignedPreviewMedia } from "./preview-media-urls";
import { recordPreviewStartFailure } from "./preview-start-failure-record";

type PreviewEnv = {
  MORPH_THEME_PREVIEW_RUNTIME?: string;
};

export type WarmPageAddPreviewSyncResult =
  | Readonly<{
      status: "applied";
      attemptId: string;
      sourceGeneration: number;
      verifiedFixedPage: Readonly<{
        routePath: string;
        added: true;
        sourceGeneration: number;
      }>;
      timings: PreviewServerTimings;
      syncMs: number;
    }>
  | Readonly<{
      status: "fallback";
      reason: string;
      detail?: string;
      syncMs: number;
    }>
  | Readonly<{
      status: "failed";
      reason: string;
      detail?: string;
      syncMs: number;
    }>;

/**
 * The draft content snapshot a start or a content sync writes, built under
 * `contentTicket` from one consistent read of the drafts
 * (`readConsistentPreviewContent`), and bound to it: the snapshot carries
 * the ticket, the hash of its content and the draft versions it was read
 * at (docs/astro-theme-plan.md 6.6).
 */
export type ReadPreviewContentSuccess = Readonly<{
  ok: true;
  editorContext: {
    theme: {
      framework: string | null;
      previewRuntime: "client" | "start" | null;
    };
    templates: Parameters<typeof createThemePreviewContentSnapshot>[0]["templates"];
  };
  previewContent: ThemePreviewContentSnapshot;
  timings: Readonly<{
    batchedContent: boolean;
    d1Ms: number;
    d1SqlMs: number | null;
    assembleMs: number;
    signMediaMs: number;
    hashMs: number;
  }>;
}>;

/** Reads and signs the consistent draft content snapshot bound to `contentTicket`. */
export async function readPreviewContent(input: {
  storefrontId: string;
  themeId: string;
  contentTicket: number;
}): Promise<
  | ReadPreviewContentSuccess
  | Readonly<{ ok: false; failure: ReturnType<typeof fail> }>
> {
  const { storefrontId, themeId } = input;
  const batchedRead =
    typeof storefrontPreviewContentTicketDal.readConsistentContentSnapshot ===
    "function";

  let theme: ReadPreviewContentSuccess["editorContext"]["theme"];
  let templates: ReadPreviewContentSuccess["editorContext"]["templates"];
  let pages: Parameters<typeof createThemePreviewContentSnapshot>[0]["pages"];
  let versions: string;
  let d1SqlMs: number | null = null;

  const d1StartedAt = Date.now();
  if (batchedRead) {
    const snapshot =
      await storefrontPreviewContentTicketDal.readConsistentContentSnapshot({
        storefrontId,
        themeId,
      });
    if (!snapshot) {
      return {
        ok: false,
        failure: fail("Storefront theme not found", { error: "NOT_FOUND" }),
      };
    }
    theme = snapshot.theme;
    templates = snapshot.templates;
    pages = snapshot.pages;
    versions = snapshot.versions;
    d1SqlMs = snapshot.d1SqlMs;
  } else {
    const read = await readConsistentPreviewContent({
      readVersions: () =>
        storefrontPreviewContentTicketDal.readDraftVersions({
          storefrontId,
          themeId,
        }),
      readContent: () =>
        Promise.all([
          storefrontThemeDal.findEditorContext(storefrontId, themeId),
          storefrontPageDal.listDraftDocuments(storefrontId),
        ]),
    });
    if (!read.ok) {
      return {
        ok: false,
        failure: fail("The drafts are being saved; try the preview again.", {
          error: read.error,
        }),
      };
    }
    const [editorContext, draftPages] = read.content;
    if (!editorContext) {
      return {
        ok: false,
        failure: fail("Storefront theme not found", { error: "NOT_FOUND" }),
      };
    }
    theme = editorContext.theme;
    templates = editorContext.templates;
    pages = draftPages;
    versions = read.versions;
  }
  // The draft collection entries, read beside the Documents. They are not
  // part of the Documents' consistent read (`versions`); the snapshot's
  // content hash covers them, so a changed entry is a changed snapshot.
  const collections = await readDraftCollections(
    { storefrontId, themeId },
    {
      overview: (id) => storefrontCollectionService.overview(id),
      listDraftEntries: (id) => storefrontCollectionDraftDal.listDraftEntries(id),
    },
  );
  const d1Ms = Date.now() - d1StartedAt;

  const assembleStartedAt = Date.now();
  const rawSnapshot = await createThemePreviewContentSnapshot({
    templates,
    pages,
    collections,
  });
  const assembleMs = Date.now() - assembleStartedAt;

  // Library media is readable only with a session the preview page lacks,
  // so the snapshot carries signed addresses for it instead.
  const signMediaStartedAt = Date.now();
  const content = await withSignedPreviewMedia(rawSnapshot);
  const signMediaMs = Date.now() - signMediaStartedAt;

  const hashStartedAt = Date.now();
  const contentHash = await previewContentDigest(JSON.stringify(content));
  const hashMs = Date.now() - hashStartedAt;

  return {
    ok: true,
    editorContext: { theme, templates },
    previewContent: {
      ...content,
      contentTicket: input.contentTicket,
      contentHash,
      contentVersions: versions,
    },
    timings: {
      batchedContent: batchedRead,
      d1Ms,
      d1SqlMs,
      assembleMs,
      signMediaMs,
      hashMs,
    },
  };
}

/**
 * The next content ticket for a preview of a theme this storefront has, or
 * null when it has no such theme. Take it before reading the drafts a
 * snapshot is built from (storefront.schema.ts,
 * `storefrontThemePreviewContentTickets`).
 */
export async function takePreviewContentTicket(
  input: {
    storefrontId: string;
    themeId: string;
    previewId: string;
  },
  options: { by?: "editor" | "warm" } = {},
): Promise<number | null> {
  if (
    !(await storefrontThemeBuildDal.verifyThemeOwnership(
      input.storefrontId,
      input.themeId,
    ))
  ) {
    return null;
  }
  return storefrontPreviewContentTicketDal.next(input, options);
}

/**
 * The preview was stopped: an admin save's warm leaves it alone until the
 * editor takes a ticket again (preview-content-warm.ts). Never throws; a
 * failure is logged, as the stop it belongs to answers the same either way.
 */
export async function forgetPreviewEditorSync(previewId: string): Promise<void> {
  try {
    await storefrontPreviewContentTicketDal.forgetEditorSync(previewId);
  } catch (error) {
    console.warn(
      "[preview-observe] forget-editor-sync-failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * A container preview's content requests and its Worker's address probe,
 * reached through the Sandbox proxy at the address the preview is exposed
 * on (docs/astro-theme-plan.md A6c).
 */
export async function containerContentDeps(
  previewId: string,
  previewHostname: string,
): Promise<PreviewContentConfirmDeps> {
  const { getSandbox, proxyToSandbox } = await import("@cloudflare/sandbox");
  const sandbox = getSandbox(
    previewSandboxBinding(env as unknown as Record<string, unknown>) as never,
    previewId,
  ) as unknown as FenceSandbox & {
    getExposedPorts?(
      hostname: string,
    ): Promise<Array<{ port: number; status: string; url: string }>>;
  };
  return {
    run: (request) => runPreviewContentRequestInSandbox(sandbox, request),
    probe: async () => {
      const exposed = await sandbox.getExposedPorts?.(previewHostname).catch(() => []);
      const address = exposed?.find(
        (entry) =>
          entry.port === THEME_PREVIEW_SERVER_PORT && entry.status === "active",
      )?.url;
      if (!address) return null;
      const response = await proxyToSandbox(
        new Request(new URL(previewAddressProbePath(), address), {
          headers: { Accept: "*/*", "cache-control": "no-store" },
          signal: AbortSignal.timeout(5_000),
        }),
        previewProxyEnv(env as unknown as Record<string, unknown>) as never,
      );
      if (!response || response.status >= 400) {
        await response?.body?.cancel();
        return null;
      }
      await response.body?.cancel();
      return readPreviewContentProbe(response.headers);
    },
  };
}

/**
 * The content sync's write (`syncThemePreviewContent`): the saved drafts,
 * read under `contentTicket`, written into the preview and confirmed through
 * its Worker. One function for the editor's sync and for an admin save's
 * warm (`tryWarmPreviewContent`), so the two can never write differently.
 * The ticket is taken by the caller, before this reads the drafts.
 */
export async function writePreviewContentUnderTicket(input: {
  selection: Extract<ThemePreviewServerSelection, { enabled: true }>;
  storefrontId: string;
  themeId: string;
  previewId: string;
  contentTicket: number;
}): Promise<
  | Readonly<{ status: "read-failed"; failure: ReturnType<typeof fail> }>
  | Readonly<{ status: "write-threw"; error: unknown }>
  | Readonly<{
      status: "written";
      written: PreviewContentWriteResult;
      draftGenerations: ReturnType<typeof previewContentDraftGenerations>;
      /** The dev server instance that confirmed it, when one did. */
      instance: string | null;
    }>
> {
  const { selection, storefrontId, themeId, previewId, contentTicket } = input;
  const [read, savedConfig] = await Promise.all([
    readPreviewContent({
      storefrontId,
      themeId,
      contentTicket,
    }),
    // The saved build configuration: the snapshot is written only into a
    // server started for it (preview-config-identity.ts).
    storefrontThemeFileDal.listSavedFiles(
      storefrontId,
      themeId,
      PREVIEW_CONFIG_PATHS,
    ),
  ]);
  if (!read.ok) return { status: "read-failed", failure: read.failure };
  const content = read.previewContent;
  const previewConfig = await previewConfigIdentity(
    [...savedConfig].map(([path, file]) => ({ path, content: file.content })),
    nativeStartBuildEnabled(env as unknown as Record<string, unknown>),
  );
  const draftGenerations = previewContentDraftGenerations(
    content.contentVersions,
  );
  let confirmingInstance: () => string | null = () => null;

  let written: PreviewContentWriteResult;
  try {
    written =
      selection.kind === "cloudflare-sandbox"
        ? await (async () => {
            const recorded = withConfirmingInstance(
              await containerContentDeps(previewId, selection.previewHostname),
            );
            confirmingInstance = recorded.instance;
            return writeContainerPreviewContent(recorded.deps, {
              content: JSON.stringify(content),
              instancePath: PREVIEW_INSTANCE_PATH,
              config: previewConfig,
            });
          })()
        : selection.writeContent
          ? reportingInstance(
              await selection.writeContent({
                previewId,
                content: JSON.stringify(content),
                config: previewConfig,
              }),
              (instance) => {
                confirmingInstance = instance;
              },
            )
          : (() => {
              throw new Error("PREVIEW_CONTENT_SYNC_UNAVAILABLE");
            })();
  } catch (error) {
    return { status: "write-threw", error };
  }
  return {
    status: "written",
    written,
    draftGenerations,
    instance: confirmingInstance(),
  };
}

/**
 * An admin save's write into the author's running Live Preview
 * (preview-content-warm.ts): the editor's content sync, made from the
 * server because the editor is in another tab. Never throws.
 */
export async function tryWarmPreviewContent(input: {
  storefrontId: string;
  userId: string;
}): Promise<WarmPreviewContentResult> {
  const startedAt = Date.now();
  const selection = createServerThemePreviewServer(
    env as unknown as Record<string, unknown>,
  );
  const outcome = await warmPreviewContent(input, {
    previewAvailable: () =>
      selection.enabled
        ? { available: true }
        : { available: false, reason: selection.reason },
    activeThemeId: (storefrontId) =>
      storefrontPreviewContentTicketDal.activeThemeId(storefrontId),
    previewId: deriveThemePreviewSessionId,
    lastEditorSyncAt: (previewId) =>
      storefrontPreviewContentTicketDal.lastEditorSyncAt(previewId),
    now: Date.now,
    takeTicket: (scope) => takePreviewContentTicket(scope, { by: "warm" }),
    write: async (scope) => {
      if (!selection.enabled) return { applied: false, reason: selection.reason };
      const result = await writePreviewContentUnderTicket({
        selection,
        ...scope,
      });
      if (result.status === "read-failed") {
        return { applied: false, reason: "content-read-failed" };
      }
      if (result.status === "write-threw") {
        return {
          applied: false,
          reason:
            result.error instanceof Error
              ? result.error.message
              : "WRITE_FAILED",
        };
      }
      return result.written.applied
        ? { applied: true }
        : { applied: false, reason: result.written.reason };
    },
  });
  console.info(
    "[preview-observe] warm-content-sync",
    JSON.stringify({ ...outcome, syncMs: Date.now() - startedAt }),
  );
  return outcome;
}

/**
 * `tryWarmPreviewContent` after the save has answered, where the runtime
 * can keep it alive; otherwise it simply runs. The save never waits for it.
 */
export function scheduleWarmPreviewContent(input: {
  storefrontId: string;
  userId: string;
}): void {
  const work = tryWarmPreviewContent(input).then(
    () => undefined,
    () => undefined,
  );
  try {
    waitUntil(work);
  } catch {
    void work;
  }
}

/**
 * Applies a newly committed single fixed-page add directly onto the caller's
 * warm Full Start preview container so the editor can confirm the new page
 * without launching a second `startThemePreviewServer` request. Falls back
 * cleanly whenever the container/process/fingerprint is ineligible, and never
 * throws back to `createStorefrontThemePage` (the page write already committed).
 */
export async function tryWarmAddPagePreviewSync(input: {
  storefrontId: string;
  themeId: string;
  userId: string;
  entries: readonly StorefrontThemeWorkspaceEntryDTO[];
  sourceGeneration: number;
  addedSourcePath: string;
  addedRoutePath: string;
}): Promise<WarmPageAddPreviewSyncResult> {
  const syncStartedAt = Date.now();
  let previewId = "";
  let ticketMs = 0;
  let contentMs = 0;
  let startMs = 0;
  const logOutcome = (
    outcome: WarmPageAddPreviewSyncResult,
  ): WarmPageAddPreviewSyncResult => {
    console.info(
      "[preview-observe] warm-page-sync",
      JSON.stringify({
        previewId,
        routePath: input.addedRoutePath,
        sourceGeneration: input.sourceGeneration,
        status: outcome.status,
        reason: outcome.status === "applied" ? "applied" : outcome.reason,
        ticketMs,
        contentMs,
        startMs,
        syncMs: outcome.syncMs,
      }),
    );
    return outcome;
  };

  try {
    const selection = createServerThemePreviewServer(
      env as unknown as Record<string, unknown>,
    );
    if (!selection.enabled) {
      return logOutcome({
        status: "fallback",
        reason: selection.reason,
        syncMs: Date.now() - syncStartedAt,
      });
    }
    if (selection.kind !== "cloudflare-sandbox") {
      return logOutcome({
        status: "fallback",
        reason: "non-sandbox-transport",
        syncMs: Date.now() - syncStartedAt,
      });
    }

    previewId = await deriveThemePreviewSessionId({
      storefrontId: input.storefrontId,
      themeId: input.themeId,
      userId: input.userId,
    });

    const ticketStartedAt = Date.now();
    const contentTicket = await takePreviewContentTicket({
      storefrontId: input.storefrontId,
      themeId: input.themeId,
      previewId,
    });
    ticketMs = Date.now() - ticketStartedAt;
    if (contentTicket === null) {
      return logOutcome({
        status: "fallback",
        reason: "NOT_FOUND",
        syncMs: Date.now() - syncStartedAt,
      });
    }

    const contentStartedAt = Date.now();
    const read = await readPreviewContent({
      storefrontId: input.storefrontId,
      themeId: input.themeId,
      contentTicket,
    });
    contentMs = Date.now() - contentStartedAt;
    if (!read.ok) {
      return logOutcome({
        status: "failed",
        reason: "content-read-failed",
        syncMs: Date.now() - syncStartedAt,
      });
    }

    const workspace = themePreviewWorkspaceInput(input.entries, (digest) =>
      themeSourceStore.readBinaryFile(digest),
    );
    const astroThemes = astroThemesEnabled(
      env as unknown as Record<string, unknown>,
    );
    const framework = resolveThemeFramework(read.editorContext.theme.framework, {
      astroThemes,
    });
    const previewEntry = themePreviewEntry(workspace.entry, framework);
    if (!previewEntry.ok) {
      return logOutcome({
        status: "fallback",
        reason: "THEME_ENTRY_MISSING",
        syncMs: Date.now() - syncStartedAt,
      });
    }
    const runtime = resolveThemePreviewRuntime({
      recorded: read.editorContext.theme.previewRuntime,
      deploymentEnvValue: (env as unknown as PreviewEnv)
        .MORPH_THEME_PREVIEW_RUNTIME,
    });
    if (
      runtime.runtime !== "start" ||
      !framework.ok ||
      framework.framework.id !== "tanstack-start"
    ) {
      return logOutcome({
        status: "fallback",
        reason: "not-full-start",
        syncMs: Date.now() - syncStartedAt,
      });
    }

    const startStartedAt = Date.now();
    const nativeStartBuild = nativeStartBuildEnabled(
      env as unknown as Record<string, unknown>,
    );
    const started = await selection.server
      .start({
        previewId,
        // As every start records it (preview-config-identity.ts).
        previewConfig: await previewConfigIdentity(
          workspace.files,
          nativeStartBuild,
        ),
        files: workspace.files,
        entry: previewEntry.entry,
        previewHostname: selection.previewHostname,
        previewContent: read.previewContent,
        fileVersions: workspace.fileVersions,
        sourceGeneration: input.sourceGeneration,
        loadBinary: workspace.loadBinary,
        platformHostEnv: pickPlatformHostnameEnv(
          env as unknown as Record<string, unknown>,
        ),
        previewRuntime: "start",
        framework: read.editorContext.theme.framework,
        astroThemes,
        // A Theme with its own build configuration is planned natively and
        // never takes the warm delta (it restarts); refused while off.
        nativeStartBuild,
        warmRouteDeltaOnly: {
          addedSourcePath: input.addedSourcePath,
          addedRoutePath: input.addedRoutePath,
        },
      })
      .finally(() => forgetPreviewSdkUrl(previewId));
    startMs = Date.now() - startStartedAt;

    if (
      started.ok &&
      started.timings?.reusedProcess === true &&
      started.verifiedFixedPage?.routePath === input.addedRoutePath &&
      started.verifiedFixedPage.added === true &&
      started.attemptId
    ) {
      return logOutcome({
        status: "applied",
        attemptId: started.attemptId,
        sourceGeneration: input.sourceGeneration,
        verifiedFixedPage: {
          routePath: input.addedRoutePath,
          added: true,
          sourceGeneration: input.sourceGeneration,
        },
        timings: started.timings,
        syncMs: Date.now() - syncStartedAt,
      });
    }

    if (
      !started.ok &&
      (started.stage === "preview-warm-fallback" ||
        started.stage === "preview-start-superseded" ||
        started.stage === "preview-start-stale")
    ) {
      return logOutcome({
        status: "fallback",
        reason: started.stage,
        detail: started.errorMessage,
        syncMs: Date.now() - syncStartedAt,
      });
    }

    if (!started.ok) {
      recordPreviewStartFailure({
        stage: started.stage,
        errorMessage: started.errorMessage,
        logs: started.logs,
        attemptId: started.attemptId,
        ...(started.retryOf ? { retryOf: started.retryOf } : {}),
        storefrontId: input.storefrontId,
        themeId: input.themeId,
        previewId,
      });
    }
    return logOutcome({
      status: "failed",
      reason: started.ok ? "warm-sync-unverified" : started.stage,
      ...(started.ok ? {} : { detail: started.errorMessage }),
      syncMs: Date.now() - syncStartedAt,
    });
  } catch (error) {
    return logOutcome({
      status: "failed",
      reason: "warm-sync-threw",
      detail: error instanceof Error ? error.message : String(error),
      syncMs: Date.now() - syncStartedAt,
    });
  }
}
