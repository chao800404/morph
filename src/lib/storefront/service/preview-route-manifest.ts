import { astroRouteRegistry } from "../compiler/astro-route-registry";
import {
  buildThemeRouteRegistry,
  isStaticThemePageRoute,
} from "../compiler/theme-route-registry";
import { storefrontThemeRouteManifestDal } from "../dal/storefront-theme-route-manifest.dal";
import {
  UNRECORDED_THEME_FRAMEWORK,
  type ThemeFrameworkId,
} from "../theme-framework/theme-framework.types";
import { resolveThemePreviewRuntime } from "../theme-preview-runtime";
import {
  judgeRouteManifest,
  routeManifestCaptureMarker,
  routeManifestSourceDirectory,
  type RouteManifestCapture,
  type RouteRecordRead,
  type RouteSourceFile,
} from "../theme-framework/route-manifest-container";

/**
 * The Host side of a Live Preview's route manifest, in shadow mode
 * (design-route-manifest.md sections 1, 5 and 6, PR2).
 *
 * After a start and after each source sync, the preview Host reads the
 * record its workspace's generator run wrote (or, for an Astro Theme, its
 * `astro:routes:resolved` hook) and judges it against the files it laid out
 * there, with Core's own config and generator version
 * (`judgeRouteManifest`). This module does the rest: it stores an
 * accepted manifest under its Theme and input digest, and logs how the
 * manifest's pages compare with the route registry's.
 *
 * Nothing reads the stored rows, and nothing here decides anything: the
 * route registry (`THEME_FRAMEWORK_ROUTES`) is still the authority for every
 * consumer. So no failure here reaches the caller: a preview starts and a
 * sync lands exactly as they did, and the log line says what happened.
 *
 * The log carries fixed labels, counts, refusal codes and route paths only.
 * A refusal's reason text quotes file paths from the record, which is
 * author-controlled data, so it is never logged.
 */

export const PREVIEW_ROUTE_MANIFEST_LOG_PREFIX = "[morph:route-manifest]";

/** How many differing paths one log line names per side; the rest are counted. */
const SHADOW_DIFF_CAP = 20;
/** After a sync: the first read, then this many more while the record is old. */
const SYNC_REREADS = 3;
const SYNC_REREAD_DELAY_MS = 750;

type RouteManifestStore = Pick<
  typeof storefrontThemeRouteManifestDal,
  "upsert"
>;

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The pages one side has and the other does not, by exact path, sorted. */
export function routeManifestShadowDiff(
  manifestPages: readonly string[],
  registryPages: readonly string[],
): { onlyInManifest: string[]; onlyInRegistry: string[] } {
  const manifest = new Set(manifestPages);
  const registry = new Set(registryPages);
  return {
    onlyInManifest: [...manifest]
      .filter((page) => !registry.has(page))
      .sort(compareText),
    onlyInRegistry: [...registry]
      .filter((page) => !manifest.has(page))
      .sort(compareText),
  };
}

/**
 * The static pages the current route registry finds in a source: what the
 * manifest's static pages are compared with. Start's registry for a Start
 * source; `astroRouteRegistry` for an Astro one, whose static routes that
 * are no endpoint are its pages. A trailing slash is not part of a page's
 * path on either side.
 */
export function registryStaticPagePaths(
  files: readonly Readonly<{ path: string; content: string }>[],
  framework: ThemeFrameworkId = "tanstack-start",
): string[] {
  if (framework === "astro") {
    return [
      ...new Set(
        astroRouteRegistry(files)
          .routes.filter((route) => !route.dynamic && !route.isEndpoint)
          .map((route) => route.path),
      ),
    ].sort(compareText);
  }
  const { routes } = buildThemeRouteRegistry(
    files.map((file) => ({ path: file.path, content: file.content })),
  );
  return [
    ...new Set(
      routes
        .filter((route) => isStaticThemePageRoute(route, routes))
        .map((route) => route.path.replace(/\/+$/, "") || "/"),
    ),
  ].sort(compareText);
}

/**
 * The files a workspace holds after a sync, as the Host judges its record
 * against them: the snapshot's text files as the preview passes leave them,
 * and its binary files by path. The binary ones matter although the sync
 * never writes them: one under the routes directory is a file the generator
 * reads and Core has no digest for, so such a source has no key, at a sync
 * exactly as at a start (`judgeStartRouteManifest`).
 */
export function routeSourceAfterSync(input: {
  prepared: readonly Readonly<{ path: string; content: string }>[];
  binaryPaths: readonly string[];
}): RouteSourceFile[] {
  return [
    ...input.prepared.map((file) => ({
      path: file.path,
      content: file.content,
    })),
    ...input.binaryPaths.map((path) => ({ path, binary: true })),
  ];
}

/**
 * Which framework's route manifest a Theme's Live Preview records, if any:
 * the condition a start's plan lays the capture out under, from the Theme's
 * own record.
 * - A TanStack Start Theme, previewed with the full Start runtime
 *   (`planThemeSandboxWorkspace`). A client-only Start preview runs no route
 *   generator.
 * - An Astro Theme, always previewed by its own `astro dev`
 *   (`planAstroPreviewWorkspace`), whatever runtime a Start preview would use.
 * Any other framework is never recorded, and never as another's.
 */
export function previewRouteManifestFramework(input: {
  /** `storefront_themes.framework`; NULL is TanStack Start. */
  framework: string | null | undefined;
  /** `storefront_themes.preview_runtime`. */
  recordedPreviewRuntime: string | null | undefined;
  /** `MORPH_THEME_PREVIEW_RUNTIME`. */
  deploymentPreviewRuntime?: unknown;
}): ThemeFrameworkId | null {
  const framework = input.framework ?? UNRECORDED_THEME_FRAMEWORK;
  if (framework === "astro") return "astro";
  return framework === "tanstack-start" &&
    resolveThemePreviewRuntime({
      recorded: input.recordedPreviewRuntime,
      deploymentEnvValue: input.deploymentPreviewRuntime,
    }).runtime === "start"
    ? "tanstack-start"
    : null;
}

/**
 * Whether the workspace a preview instance is serving from was launched with
 * the framework's capture: it holds that capture's marker, exactly as Morph
 * lays it out (`routeManifestCaptureMarker`): Start's hook, which a start's
 * plan writes only for the Start preview, or the Astro runtime, which only an
 * Astro preview's plan writes. A plan without it removes it. `read` is the
 * marker file, read like a record. Anything but that exact text (no file, a
 * failed read, other content) is no.
 */
export function launchedWithRouteManifestCapture(
  read: RouteRecordRead,
  framework: ThemeFrameworkId = "tanstack-start",
): boolean {
  return (
    read.kind === "text" &&
    read.text === routeManifestCaptureMarker(framework).content
  );
}

/**
 * Which framework a sync records for, or null: the Theme's own record says
 * which (`previewRouteManifestFramework`), a file of that framework's routes
 * changed (when `changed` is given), and the preview instance that is serving
 * right now was launched with that framework's capture. All of them, because
 * the saved runtime can change before the serving preview restarts: saved as
 * `start` while a client-only instance still serves, nothing is recorded.
 * Unknown on any side is no.
 */
export async function syncRouteManifestFramework(input: {
  /** The Theme's row; null when there is none. */
  theme: () => Promise<{
    framework: string | null | undefined;
    recordedPreviewRuntime: string | null | undefined;
  } | null>;
  deploymentPreviewRuntime?: unknown;
  /** The paths the sync changed. */
  changed?: readonly string[];
  /** Of the serving instance, from what it was launched with. */
  serving: (framework: ThemeFrameworkId) => Promise<boolean>;
}): Promise<ThemeFrameworkId | null> {
  try {
    const theme = await input.theme();
    const framework = theme
      ? previewRouteManifestFramework({
          framework: theme.framework,
          recordedPreviewRuntime: theme.recordedPreviewRuntime,
          deploymentPreviewRuntime: input.deploymentPreviewRuntime,
        })
      : null;
    if (!framework) return null;
    const directory = `${routeManifestSourceDirectory(framework)}/`;
    if (
      input.changed &&
      !input.changed.some((path) => path.startsWith(directory))
    ) {
      return null;
    }
    return (await input.serving(framework)) === true ? framework : null;
  } catch {
    return null;
  }
}

type RegistryPages =
  | readonly string[]
  | null
  | ((framework: ThemeFrameworkId) => readonly string[] | null);

type RecordScope = Readonly<{
  storefrontId: string;
  themeId: string;
  previewId: string;
}>;

/**
 * Stores an accepted capture and logs the shadow comparison. Never throws
 * and never rejects.
 */
export async function recordPreviewRouteManifest(
  input: RecordScope &
    Readonly<{
      when: "start" | "sync";
      capture: RouteManifestCapture;
      /**
       * The registry's static pages of the same source, or how to compute
       * them (called only for an accepted capture); null when not compared.
       */
      registryPages: RegistryPages;
      dal?: RouteManifestStore;
      log?: (line: string) => void;
    }>,
): Promise<void> {
  const { capture } = input;
  const line: Record<string, unknown> = {
    when: input.when,
    themeId: input.themeId,
    previewId: input.previewId,
    status: capture.status,
  };
  try {
    if (capture.status !== "ok") {
      // A refusal's code, or an unavailable capture's fixed label.
      line.code = capture.status === "refused" ? capture.code : capture.reason;
      line.stored = false;
    } else {
      let stored = true;
      try {
        await (input.dal ?? storefrontThemeRouteManifestDal).upsert({
          themeId: input.themeId,
          framework: capture.framework,
          inputDigest: capture.inputDigest,
          generatorVersion: capture.generatorVersion,
          manifestJson: capture.manifestJson,
        });
      } catch {
        stored = false;
      }
      line.stored = stored;
      line.manifestPages = capture.pages.length;
      // The comparison is the optional half: a registry that cannot be read
      // leaves the capture stored and logged without it.
      let registryPages: readonly string[] | null = null;
      try {
        registryPages =
          typeof input.registryPages === "function"
            ? input.registryPages(capture.framework)
            : input.registryPages;
      } catch {
        registryPages = null;
      }
      if (registryPages) {
        const diff = routeManifestShadowDiff(capture.pages, registryPages);
        line.registryPages = registryPages.length;
        for (const side of ["onlyInManifest", "onlyInRegistry"] as const) {
          line[side] = diff[side].slice(0, SHADOW_DIFF_CAP);
          if (diff[side].length > SHADOW_DIFF_CAP) {
            line[`${side}More`] = diff[side].length - SHADOW_DIFF_CAP;
          }
        }
      }
    }
    (input.log ?? console.log)(
      `${PREVIEW_ROUTE_MANIFEST_LOG_PREFIX} ${JSON.stringify(line)}`,
    );
  } catch {
    /* Shadow mode: a line that cannot be written changes nothing. */
  }
}

/**
 * After a source sync: reads the workspace's record and judges it against
 * the files the workspace now holds. The preview's dev server runs its
 * generator again when a route file changes, some time after the write, so
 * while the record is still the one from before (stale) it is read again,
 * a bounded number of times, then recorded as it is.
 *
 * Meant to run after the sync has answered. Never throws and never rejects.
 */
export async function recordPreviewRouteManifestAfterSync(
  input: RecordScope &
    Readonly<{
      /**
       * Which framework this preview records for, if at all
       * (`syncRouteManifestFramework`, from the Theme's record and the
       * serving instance). Asked first: where it is null, or cannot be
       * answered, the workspace's record is not read and nothing is stored,
       * whatever a Theme put at the record's path. The record is judged as
       * that framework's.
       */
      captures: () => Promise<ThemeFrameworkId | null>;
      /** The record's text as it is now; null or a throw for none. */
      read: () => Promise<string | null>;
      /** The workspace's files as this sync left them. */
      files: readonly RouteSourceFile[];
      registryPages: RegistryPages;
      dal?: RouteManifestStore;
      log?: (line: string) => void;
      wait?: (ms: number) => Promise<void>;
    }>,
): Promise<void> {
  try {
    const framework = await input.captures();
    if (!framework) return;
    const wait =
      input.wait ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let capture: RouteManifestCapture = {
      status: "unavailable",
      reason: "not-read",
    };
    for (let attempt = 0; attempt <= SYNC_REREADS; attempt += 1) {
      if (attempt > 0) await wait(SYNC_REREAD_DELAY_MS);
      const text = await input.read().catch(() => null);
      // No record at all: a preview whose Vite runs no route generator (the
      // client-only preview, another framework's). Nothing to shadow, and a
      // sync says so by saying nothing; its start already logged why.
      if (text === null && attempt === 0) return;
      capture = judgeRouteManifest({ framework, text, files: input.files });
      if (!(
        capture.status === "refused" && capture.code === "ROUTE_MANIFEST_STALE"
      )) {
        break;
      }
    }
    await recordPreviewRouteManifest({
      storefrontId: input.storefrontId,
      themeId: input.themeId,
      previewId: input.previewId,
      when: "sync",
      capture,
      registryPages: input.registryPages,
      dal: input.dal,
      log: input.log,
    });
  } catch {
    /* Shadow mode: nothing here reaches the sync. */
  }
}
