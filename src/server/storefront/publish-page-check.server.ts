import { env } from "cloudflare:workers";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import type { CanonicalThemeBuildManifest } from "@/lib/storefront/compiler/theme-build-artifact-store.types";
import {
  failingPagesMessage,
  type FailingPage,
} from "@/lib/storefront/publish-failing-pages";
import {
  arrivalProofPath,
  checkPublishPages,
  pagesToCheck,
  VERSION_ARRIVAL_POLLS,
  type PageAnswer,
} from "@/lib/storefront/service/publish-page-check";
import {
  resolveStorefrontHost,
  type ResolvedStorefrontHost,
} from "@/lib/storefront/service/storefront-host-resolver";
import {
  signStorefrontRenderContext,
  type UnreleasedSource,
} from "@/lib/storefront/service/storefront-render-context";
import { createThemeRuntime } from "@/lib/storefront/service/storefront-request-routing";
import { resolveThemePreviewSecret } from "@/lib/storefront/service/theme-build-preview-token";
import type { ThemeRuntime } from "@/lib/storefront/service/theme-runtime.types";

type Refusal = { message: string; failingPages: readonly FailingPage[] };

const PAGE_LIMIT_MS = 8_000;
/** Publishing waits for this; past it the release goes live unchecked. */
const CHECK_LIMIT_MS = 80_000;

/**
 * Opens the pages of a release that is not in the database yet, in the
 * version a trial put beside the live one.
 */
export function checkUnreleasedPages(args: {
  storefrontId: string;
  release: Readonly<{
    releaseId: string;
    themeId: string;
    themeBuildId: string;
    sourceRevisionId: string;
    contentPublicationId: string | null;
  }>;
  headers: Readonly<Record<string, string>>;
  /** A path only the new version answers (`ThemeWorkerTrial`). */
  proofPath?: string;
}): Promise<Refusal | null> {
  return neverBlocking(async () => {
    const live = await servedHost(args.storefrontId);
    if (!live) return null;
    const { release } = args;
    const build = await storefrontThemeBuildDal.getBuildById(
      release.themeBuildId,
    );
    if (!build?.manifestJson || !build.artifactPrefix) return null;
    const next: ResolvedStorefrontHost = {
      ...live,
      ...release,
      artifactPrefix: build.artifactPrefix,
      manifest: build.manifestJson as CanonicalThemeBuildManifest,
      routeManifestJson: build.routeManifestJson,
    };
    return run(
      next,
      live,
      args.headers,
      {
        themeId: release.themeId,
        sourceRevisionId: release.sourceRevisionId,
      },
      args.proofPath,
    );
  });
}

/** Opens the pages of a site's first release, which is live by now. */
export function checkFirstReleasePages(args: {
  storefrontId: string;
  releaseId: string;
}): Promise<Refusal | null> {
  return neverBlocking(async () => {
    const served = await servedHost(args.storefrontId);
    return served?.releaseId === args.releaseId ? run(served, null) : null;
  });
}

/**
 * A check that cannot be made is no reason to refuse a publish that would
 * have gone through without it.
 */
async function neverBlocking(
  check: () => Promise<Refusal | null>,
): Promise<Refusal | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.warn("Publish page check took too long; publishing unchecked.");
          resolve(null);
        }, CHECK_LIMIT_MS);
      }),
    ]);
  } catch (error) {
    console.warn(
      "Publish page check failed; publishing unchecked:",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The site at its own domain; null when no visitor can reach it there. */
async function servedHost(
  storefrontId: string,
): Promise<ResolvedStorefrontHost | null> {
  const storefront = await storefrontDal.findActive(storefrontId);
  if (!storefront?.domain) return null;
  const found = await resolveStorefrontHost(storefront.domain);
  return found.success && found.value.storefrontId === storefrontId
    ? found.value
    : null;
}

async function run(
  next: ResolvedStorefrontHost,
  live: ResolvedStorefrontHost | null,
  headers: Readonly<Record<string, string>> = {},
  unreleasedSource?: UnreleasedSource,
  versionProofPath?: string,
): Promise<Refusal | null> {
  const bindings = env as unknown as Record<string, unknown>;
  const runtime = createThemeRuntime(bindings);
  // Only a deployed Worker has versions to tell apart.
  if (runtime.kind !== "service-binding") return null;
  const secret = resolveThemePreviewSecret(undefined, bindings);

  const { checked, failing } = await checkPublishPages({
    paths: pagesToCheck(next),
    proofPath:
      versionProofPath ??
      arrivalProofPath(next.manifest, live?.manifest ?? null),
    ...(versionProofPath ? { arrivalPolls: VERSION_ARRIVAL_POLLS } : {}),
    ports: {
      candidate: (path) =>
        open(runtime, secret, next, path, headers, unreleasedSource),
      ...(live
        ? { live: (path: string) => open(runtime, secret, live, path) }
        : {}),
    },
  });
  if (!checked) console.warn("Publish page check got no answer.");
  return failing.length > 0
    ? { message: failingPagesMessage(failing), failingPages: failing }
    : null;
}

/** One page, asked the way a visitor's request reaches the Theme Worker. */
async function open(
  runtime: ThemeRuntime,
  secret: string,
  resolved: ResolvedStorefrontHost,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  unreleasedSource?: UnreleasedSource,
): Promise<PageAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    runtime.handle({
      request: new Request(new URL(path, `https://${resolved.hostname}`), {
        headers: {
          accept: "text/html",
          "user-agent": "Morph-Publish-Check",
          ...headers,
        },
        redirect: "manual",
      }),
      resolved,
      uncached: true,
      renderContext: await signStorefrontRenderContext({
        pin: {
          storefrontId: resolved.storefrontId,
          hostname: resolved.hostname,
          releaseId: resolved.releaseId,
          contentPublicationId: resolved.contentPublicationId,
          ...(unreleasedSource ? { unreleasedSource } : {}),
        },
        secret,
        now: Date.now(),
      }),
    }),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PAGE_LIMIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));

  if (answer === null) return null;
  if (answer.success) {
    const { status } = answer.response;
    const html = /text\/html/i.test(
      answer.response.headers.get("content-type") ?? "",
    );
    await answer.response.body?.cancel().catch(() => {});
    return { status, html };
  }
  // The Worker threw instead of answering; a visitor gets this status.
  return answer.reason === "RUNTIME_ERROR"
    ? { status: answer.status, html: false }
    : null;
}
