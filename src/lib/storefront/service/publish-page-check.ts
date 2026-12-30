import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import type { FailingPage } from "../publish-failing-pages";
import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
import { matchesProtectedRoute } from "../pages-access-guard";
import { protectedPath } from "../staff-paths";

/**
 * Opens the pages of a build that is about to go live, and names the ones
 * that answer with a server error.
 *
 * A page is a problem only when the new version fails where the live one does
 * not: a page that needs a service that is down, or that never worked, fails
 * in both and is not this release's doing. What cannot be told (no answer in
 * time, a version that has not arrived yet) never stops a publish either.
 */

/** A page's answer, or null when nothing can be concluded from it. */
export type PageAnswer = Readonly<{ status: number; html: boolean }> | null;

export type PublishPageCheckPorts = Readonly<{
  /** Asks the version about to go live. */
  candidate(path: string): Promise<PageAnswer>;
  /** Asks the live version; absent for a site that has none. */
  live?(path: string): Promise<PageAnswer>;
  wait?(ms: number): Promise<void>;
}>;

/** Each page is one server render, so a large site is sampled. */
export const PUBLISH_CHECKED_PAGES_MAX = 8;
const CONCURRENT_PAGES = 4;
const ARRIVAL_POLL_MS = 400;
/** A site's own file may never answer (a sign-in before it), so not for long. */
const ARRIVAL_POLLS = 15;
/**
 * A version's own path always answers in the end. Measured on staging, a
 * version mostly arrived within 6 s, and once took over a minute.
 */
export const VERSION_ARRIVAL_POLLS = 150;
/** For seconds after it first answers, the live version still does at times. */
const ARRIVALS_IN_A_ROW = 3;
/** The same, when the build has no file that would show it. */
const ARRIVAL_WAIT_MS = 3_000;
const RETRY_WAIT_MS = 1_000;

/** Pages that exist to be shown for an error; asking for one proves nothing. */
const ERROR_PAGES = new Set(["/404", "/500"]);

type BuildFacts = Readonly<{
  manifest: CanonicalThemeBuildManifest;
  routeManifestJson?: string | null;
  staffPaths?: readonly string[];
}>;

/**
 * The home page and the build's other fixed pages that its Worker renders: no
 * page with parameters, none a visitor must sign in for, and none Core
 * answers itself from the build's sealed HTML.
 */
export function pagesToCheck(build: BuildFacts): string[] {
  const { manifest } = build;
  const registered = readRegisteredStaticPages(manifest);
  const sealed = new Set(
    registered.ok ? registered.pages.map((page) => page.path) : [],
  );
  const guarded = manifest.runtime?.protectedRoutes ?? [];
  return [
    ...new Set([
      "/",
      ...fixedPages(build.routeManifestJson),
      ...prerenderedPages(manifest),
    ]),
  ]
    .filter(
      (path) =>
        !ERROR_PAGES.has(path) &&
        !sealed.has(path) &&
        !matchesProtectedRoute(path, guarded) &&
        !(build.staffPaths?.length && protectedPath(path, build.staffPaths)),
    )
    .slice(0, PUBLISH_CHECKED_PAGES_MAX);
}

/**
 * The HTML files of a build whose Worker answers before its files do (Pages
 * Functions): the site's own code runs on those pages too.
 */
function prerenderedPages(manifest: CanonicalThemeBuildManifest): string[] {
  const directory = manifest.runtime?.clientAssetsDirectory;
  if (!directory || !manifest.runtime?.runWorkerFirst) return [];
  const root = `${directory}/`;
  return manifest.files.flatMap(({ path }) =>
    path.startsWith(root) && path.endsWith(".html")
      ? [
          `/${path.slice(root.length, -".html".length)}`.replace(
            /\/index$/,
            "",
          ) || "/",
        ]
      : [],
  );
}

function fixedPages(routeManifestJson: string | null | undefined): string[] {
  if (!routeManifestJson) return [];
  try {
    const { pages } = JSON.parse(routeManifestJson) as { pages?: unknown };
    if (!Array.isArray(pages)) return [];
    return (pages as { path?: unknown; dynamic?: unknown }[]).flatMap((page) =>
      typeof page?.path === "string" &&
      page.path.startsWith("/") &&
      page.dynamic !== true
        ? [page.path]
        : [],
    );
  } catch {
    return [];
  }
}

/**
 * A script or stylesheet only the new build has. Cloudflare answers with the
 * live version until the new one has arrived, and says nothing about which
 * one answered; this file does.
 */
export function arrivalProofPath(
  next: CanonicalThemeBuildManifest,
  live: CanonicalThemeBuildManifest | null,
): string | null {
  const clientFiles = (manifest: CanonicalThemeBuildManifest) => {
    const root = `${manifest.runtime?.clientAssetsDirectory}/`;
    return manifest.runtime?.clientAssetsDirectory
      ? manifest.files.flatMap((file) =>
          file.path.startsWith(root) && /\.(?:js|css)$/.test(file.path)
            ? [`/${file.path.slice(root.length)}`]
            : [],
        )
      : [];
  };
  const known = new Set(live ? clientFiles(live) : []);
  return clientFiles(next).find((path) => !known.has(path)) ?? null;
}

export async function checkPublishPages(args: {
  paths: readonly string[];
  proofPath: string | null;
  /** How often to ask for `proofPath` before giving up. */
  arrivalPolls?: number;
  ports: PublishPageCheckPorts;
}): Promise<{ checked: boolean; failing: FailingPage[] }> {
  const { ports } = args;
  const wait =
    ports.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (args.paths.length === 0) return { checked: false, failing: [] };
  if (
    !(await arrived(
      args.proofPath,
      args.arrivalPolls ?? ARRIVAL_POLLS,
      ports,
      wait,
    ))
  ) {
    return { checked: false, failing: [] };
  }

  const failing: (FailingPage | null)[] = [];
  let answered = 0;
  let next = 0;
  const worker = async () => {
    while (next < args.paths.length) {
      const index = next++;
      const path = args.paths[index]!;
      let answer = await ports.candidate(path);
      if (isServerError(answer)) {
        await wait(RETRY_WAIT_MS);
        answer = await ports.candidate(path);
      }
      if (answer) answered += 1;
      if (!isServerError(answer)) continue;
      if (ports.live && isServerError(await ports.live(path))) continue;
      failing[index] = { path, status: answer.status };
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_PAGES }, worker));
  return {
    checked: answered > 0,
    failing: failing.filter((page) => page !== null && page !== undefined),
  };
}

async function arrived(
  proofPath: string | null,
  polls: number,
  ports: PublishPageCheckPorts,
  wait: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (proofPath === null) {
    await wait(ARRIVAL_WAIT_MS);
    return true;
  }
  let inARow = 0;
  for (let poll = 0; poll < polls; poll += 1) {
    const answer = await ports.candidate(proofPath);
    // A site may answer an unknown address with a page of its own.
    inARow = answer?.status === 200 && !answer.html ? inARow + 1 : 0;
    if (inARow === ARRIVALS_IN_A_ROW) return true;
    await wait(ARRIVAL_POLL_MS);
  }
  return false;
}

function isServerError(
  answer: PageAnswer,
): answer is NonNullable<PageAnswer> {
  return answer !== null && answer.status >= 500;
}
