import { isPlatformPath, isRootServiceWorkerRequest, retireRootServiceWorker } from "@/lib/storefront/storefront-path";
import type { Register } from "@tanstack/react-router";
import type { RequestHandler } from "@tanstack/react-start/server";
import type { PreviewModuleRetry } from "@/lib/storefront/service/preview-proxy-response";
import { keepImport } from "@/server/keep-import";
import {
  describeHttpMethod,
  describeRequestRoute,
} from "@/auth/auth-log-labels";

/**
 * Worker entry.
 *
 * This replaces `@tanstack/react-start/server-entry`, whose module-scope call
 * crosses a two-level wildcard re-export chain while Vite is rebuilding the
 * SSR graph. During that window the namespace can be incomplete and produce
 * `createStartHandler is not a function` (TanStack/router#7285).
 *
 * Resolve the namespace only on the first cold request. During HMR, preserve
 * the already-working request handler through Vite's hot data instead of
 * rebuilding it inside the incomplete update window. Start resolves the
 * current router and server-function entries per request, so the outer handler
 * itself does not need to be recreated for source updates.
 */
type StartRequestHandler = RequestHandler<Register>;
type WorkerQueueBatch = {
  queue?: string;
  messages: Array<{ body: unknown; ack?: () => void }>;
};

type ServerHotData = {
  handler?: StartRequestHandler;
};

const hotData = import.meta.hot?.data as ServerHotData | undefined;
let handler = hotData?.handler;

const getHandler = async (): Promise<StartRequestHandler> => {
  if (!handler) {
    const { createStartHandler, defaultStreamHandler } =
      await import("@tanstack/react-start/server");
    handler = createStartHandler(defaultStreamHandler);
  }
  return handler;
};

if (import.meta.hot) {
  import.meta.hot.dispose((data: ServerHotData) => {
    data.handler = handler;
  });
}

export { Sandbox } from "@/server/build-sandbox";
export { PreviewSandbox } from "@/server/preview-sandbox";
export {
  PreviewContainer,
  PreviewContainerEgress,
} from "@/server/preview-container";
export { BuildPreviewSandbox } from "@/server/build-preview-sandbox";
export { BuildContainer, BuildContainerEgress } from "@/server/build-container";
export {
  BuildPreviewContainer,
  BuildPreviewContainerEgress,
} from "@/server/build-preview-container";
// Carries a container's outbound requests to its class's outbound policy.
// Without this export the SDK cannot intercept them at all.
export { ContainerProxy } from "@cloudflare/sandbox";

/**
 * Production storefront traffic arrives on merchant hostnames and must never
 * reach the Morph Core router: the dashboard, editor and server functions are
 * platform surface. Hostnames are classified first, and only non-platform hosts
 * pay for storefront resolution.
 *
 * The storefront modules are imported lazily so a dashboard cold start does not
 * pull the release/artifact graph, and so this entry keeps the deferred-import
 * shape that the Start handler comment above depends on.
 */
async function handleStorefrontRequest(request: Request): Promise<Response> {
  const [
    { StorefrontProductionService },
    routing,
    { env, waitUntil },
    { astroThemesEnabled },
    { imageVariantRuntime },
  ] = await Promise.all(
    [
      import("@/lib/storefront/service/storefront-production.service"),
      import("@/lib/storefront/service/storefront-request-routing"),
      import("cloudflare:workers"),
      import("@/lib/storefront/service/astro-themes-enabled"),
      import("@/lib/storefront/service/storefront-image-variant"),
    ],
  );

  const [{ storefrontContentPublicationDal }, { resolveThemePreviewSecret }] =
    await Promise.all([
      import("@/lib/storefront/dal/storefront-content-publication.dal"),
      import("@/lib/storefront/service/theme-build-preview-token"),
    ]);
  // No secret means no render context is issued, and a content read naming
  // one is refused: an unsigned pin would be any visitor's choice of release.
  // A deployed Theme runtime (service binding, dispatch namespace) then
  // answers 503 RENDER_CONTEXT_UNCONFIGURED instead of rendering unpinned
  // (storefront-production.service.ts); in local development the Theme's
  // SDK refuses the published render instead (`no_content_source`).
  const renderContextSecret = (bindings: unknown): string | undefined => {
    try {
      return resolveThemePreviewSecret(undefined, bindings);
    } catch {
      return undefined;
    }
  };

  const service = new StorefrontProductionService({
    verifyStaff: async (...args) => (await loadStaffAccess()).verifyStaff(...args),
    staffHandler: async (request, site) => {
      const [{ staffRequest }, { resolveAuthBaseURL }] = await Promise.all([
        loadStaffAccess(),
        loadStaffAuth(),
      ]);
      return staffRequest(request, site, new URL(resolveAuthBaseURL(env)).origin);
    },
    astroThemes: astroThemesEnabled(env as unknown as Record<string, unknown>),
    runtime: routing.createThemeRuntime(
      env as unknown as Record<string, unknown>,
    ),
    r2Bucket: (env as any)?.R2_BUCKET,
    imageVariants: imageVariantRuntime(env, waitUntil),
    catalogHandler: async (request, resolved) => {
      const [{ storeContextDal }, { handleStoreCatalogGet }] =
        await Promise.all([
          import("@/lib/storefront/dal/store-context.dal"),
          import("@/lib/storefront/service/store-catalog-request"),
        ]);
      // Do not accept a visitor's publishable key, channel, or host override.
      const context = await storeContextDal.resolveCatalog({
        hostname: resolved.hostname,
      });
      if (!context || context.storefrontId !== resolved.storefrontId) {
        return new Response("Catalog context unavailable", {
          status: 503,
          headers: { "cache-control": "no-store" },
        });
      }
      return handleStoreCatalogGet(
        request,
        context,
        imageVariantRuntime(env, waitUntil),
      );
    },
    storefrontAuthHandler: async (request, resolved) => {
      const { createStorefrontAuth } = await import("@/auth");
      let auth: ReturnType<typeof createStorefrontAuth>;
      try {
        auth = createStorefrontAuth(
          env as never,
          request.url,
          resolved.hostname,
        );
      } catch {
        return new Response("Invalid storefront auth origin", {
          status: 400,
          headers: { "cache-control": "no-store" },
        });
      }
      return auth.handler(request);
    },
    storefrontCustomerApiHandler: async (
      method,
      path,
      request,
      resolved,
    ) => {
      const [
        { storeContextDal },
        { handleStoreCustomerRequest, handleStoreOrderTransferRequest },
      ] = await Promise.all([
        import("@/lib/storefront/dal/store-context.dal"),
        import("@/lib/storefront/service/store-customer-request"),
      ]);
      // Bind every account request to the domain resolved by the platform,
      // not a body, query parameter, or caller-provided storefront header.
      const context = await storeContextDal.resolveCatalog({
        hostname: resolved.hostname,
      });
      if (!context || context.storefrontId !== resolved.storefrontId) {
        return new Response("Store customer context unavailable", {
          status: 503,
          headers: { "cache-control": "no-store" },
        });
      }
      if (path === "customers/me" || path.startsWith("customers/me/")) {
        return handleStoreCustomerRequest(method, path, request, context);
      }
      if (/^orders\/[^/]+\/transfer\/(request|cancel)$/.test(path)) {
        return handleStoreOrderTransferRequest(
          method,
          path,
          request,
          context,
        );
      }
      return null;
    },
    orderTransferConfirmationHandler: async (
      request,
      resolved,
      orderId,
      action,
    ) => {
      const [{ storeContextDal }, { handleStoreOrderTransferRequest }] =
        await Promise.all([
          import("@/lib/storefront/dal/store-context.dal"),
          import("@/lib/storefront/service/store-customer-request"),
        ]);
      // The platform's resolved hostname is authoritative. Never accept a
      // visitor-supplied x-storefront-host when binding a transfer token.
      const context = await storeContextDal.resolveCatalog({
        hostname: resolved.hostname,
      });
      if (!context || context.storefrontId !== resolved.storefrontId) {
        return new Response("Order transfer context unavailable", {
          status: 503,
          headers: { "cache-control": "no-store" },
        });
      }
      return handleStoreOrderTransferRequest(
        "POST",
        `orders/${orderId}/transfer/${action}`,
        request,
        context,
      );
    },
    contentPorts: {
      getPublishedDocument: (args) =>
        storefrontContentPublicationDal.getPublishedTemplateDocument(
          args,
        ) as never,
      getPublishedPageDocument: (args) =>
        storefrontContentPublicationDal.getPublishedPageDocument(args) as never,
      getPublishedRouteDocument: (args) =>
        storefrontContentPublicationDal.getPublishedRouteDocument(
          args,
        ) as never,
    },
    // A release's published collection entries, for morph.collections.
    collectionPorts: {
      getReleaseCollections: async (input) => {
        const [{ storefrontThemeBuildDal }, { themeRevisionStore }, declaration] =
          await Promise.all([
            import("@/lib/storefront/dal/storefront-theme-build.dal"),
            import("@/lib/storefront/storage/theme-storage.server"),
            import("@/lib/storefront/collections/collection-declaration"),
          ]);
        return storefrontThemeBuildDal.readReleaseCollections({
          ...input,
          // Through the revision store: a revision stored as blobs holds no
          // file in its D1 row.
          readDeclarationSource: (source) =>
            themeRevisionStore.readRevisionTextFile(
              input.storefrontId,
              source.themeId,
              source.sourceRevisionId,
              declaration.COLLECTIONS_DECLARATION_PATH,
            ),
        });
      },
    },
    // Library media referenced by the live release, served to anonymous
    // visitors. The CMS `/assets` route needs a session, which a storefront
    // visitor does not have.
    mediaPorts: {
      listPublishedAssetKeys: async (publicationId, source) =>
        storefrontContentPublicationDal.listPublishedAssetKeys(
          publicationId,
          source
            ? { declarationSource: await releaseDeclarationSource(source) }
            : undefined,
        ),
    },
    // Keeps one page render's content reads on its own release (G3). The
    // signature is domain-separated from every other use of this secret.
    renderContextSecret: renderContextSecret(env),
  });
  return service.handleRequest(request);
}

// A source revision is immutable, so its declaration is kept: visitor media
// is authorised by it on every media request of the release.
const RELEASE_DECLARATIONS_KEPT = 4;
const releaseDeclarations = new Map<string, string | null>();
async function releaseDeclarationSource(source: {
  storefrontId: string;
  themeId: string;
  sourceRevisionId: string;
}): Promise<string | null> {
  const key = `${source.storefrontId}:${source.themeId}:${source.sourceRevisionId}`;
  if (releaseDeclarations.has(key)) return releaseDeclarations.get(key)!;
  const [{ themeRevisionStore }, { COLLECTIONS_DECLARATION_PATH }] =
    await Promise.all([
      import("@/lib/storefront/storage/theme-storage.server"),
      import("@/lib/storefront/collections/collection-declaration"),
    ]);
  const text = await themeRevisionStore.readRevisionTextFile(
    source.storefrontId,
    source.themeId,
    source.sourceRevisionId,
    COLLECTIONS_DECLARATION_PATH,
  );
  releaseDeclarations.set(key, text);
  while (releaseDeclarations.size > RELEASE_DECLARATIONS_KEPT) {
    releaseDeclarations.delete(releaseDeclarations.keys().next().value!);
  }
  return text;
}

// Loaded on first use and then kept; see keep-import.ts for why a bare
// `await import()` here cost a round trip to Vite on every request in dev.
// Modules only: `env` and everything read from a request stay per request.
const loadStaffAccess = keepImport(
  () => import("@/lib/storefront/service/staff-access"),
);
const loadStaffAuth = keepImport(() => import("@/auth"));
const loadPlatformHostnames = keepImport(
  () => import("@/lib/storefront/service/platform-hostnames"),
);
const loadStorefrontApi = keepImport(
  () => import("@/lib/storefront/service/storefront-api"),
);
const loadWorkersRuntime = keepImport(() => import("cloudflare:workers"));
const loadStorefrontRouting = keepImport(
  () => import("@/lib/storefront/service/storefront-request-routing"),
);
const loadPreviewCredentials = keepImport(
  () => import("@/lib/storefront/service/preview-proxy-credentials"),
);
const loadPreviewAccessRequest = keepImport(
  () => import("@/server/preview-access-request"),
);
const loadPreviewSession = keepImport(
  () => import("@/lib/storefront/service/preview-session"),
);
const loadPreviewObservation = keepImport(
  () => import("@/lib/storefront/service/preview-proxy-observation"),
);
const loadPreviewResponse = keepImport(
  () => import("@/lib/storefront/service/preview-proxy-response"),
);
const loadPreviewFraming = keepImport(async () => ({
  ...(await import("@/lib/storefront/service/preview-framing")),
  ...(await import(
    "@/lib/storefront/service/preview-access/preview-access-app-origin"
  )),
}));
const loadDevPreviewPassthrough = keepImport(
  () => import("@/server/dev-preview-passthrough"),
);
const loadBuildPreviewRequest = keepImport(
  () => import("@/server/build-preview-request"),
);

async function requestPlane(request: Request) {
  const { resolveRequestPlane } = await loadStorefrontRouting();
  const { env } = await loadWorkersRuntime();
  return resolveRequestPlane(request, env as unknown as Record<string, unknown>);
}

function notFound(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Whether a request is addressed to the Sandbox SDK's own preview host
 * (`<port>-<sandboxId>-<token>.…`). That address carries the port token and
 * stays inside this Worker (#214 P2, design §6): from outside it is refused,
 * so a preview is reached only through its `pv-` host, which verifies every
 * request's credential.
 */
async function isSandboxPreviewHostRequest(request: Request): Promise<boolean> {
  try {
    const [{ isSandboxPreviewRequest }, { env }] = await Promise.all([
      loadPreviewCredentials(),
      loadWorkersRuntime(),
    ]);
    return isSandboxPreviewRequest(
      new URL(request.url),
      env as unknown as Record<string, unknown>,
    );
  } catch {
    return false;
  }
}

/**
 * Carries a verified Live Preview request, already addressed to the SDK host
 * and stripped of platform credentials, into the container serving it, and
 * records how it went.
 */
async function forwardToPreviewSandbox(
  request: Request,
): Promise<Response | null> {
  try {
    const { env, waitUntil } = await loadWorkersRuntime();
    const { forwardToPreviewContainer, previewSession } =
      await loadPreviewSession();
    const bindings = env as unknown as Record<string, unknown>;
    const startedAt = Date.now();
    // Platform credentials are removed before the SDK sees the request, so
    // nothing past this point, Theme code included, can receive them.
    const { proxyPreviewModuleRequest, finishPreviewResponse } =
      await loadPreviewResponse();
    const { framableByMorph, morphFrameSources } = await loadPreviewFraming();
    const { watchPendingPreviewRequest } = await loadPreviewObservation();
    const answered = watchPendingPreviewRequest(request);
    const retries: PreviewModuleRetry[] = [];
    const response = await proxyPreviewModuleRequest(
      request,
      (moduleRequest) =>
        forwardToPreviewContainer(moduleRequest, bindings),
      undefined,
      (moduleRetry) => {
        retries.push(moduleRetry);
      },
    ).finally(answered);
    for (const moduleRetry of retries) {
      // A refusal a retry recovered from is otherwise invisible: the response
      // observation below sees only the final answer. Off the response path.
      waitUntil(
        loadPreviewObservation()
          .then(({ observePreviewModuleRetry }) =>
            observePreviewModuleRetry(request, moduleRetry),
          )
          .catch(() => {}),
      );
    }
    if (response) {
      const durationMs = Date.now() - startedAt;
      const { observePreviewProxyResponse, previewResponseObservation } =
        await loadPreviewObservation();
      // Recorded after the response is on its way; the page never waits on it.
      if (previewResponseObservation(response.status, durationMs)) {
        waitUntil(
          observePreviewProxyResponse({
            request,
            responseForBody: response.status >= 400 ? response.clone() : null,
            status: response.status,
            durationMs,
            readContainerState: async (sandboxId) => {
              const session = await previewSession(bindings, sandboxId);
              const state = await session.getState();
              return state?.status ?? null;
            },
            readServerOutput: async (sandboxId) => {
              const session = await previewSession(bindings, sandboxId);
              const server = [...(await session.listProcesses())].reverse().find(
                (process) =>
                  process.status === "running" &&
                  /\/\.bin\/(?:vite|astro dev)\b/.test(process.command ?? ""),
              );
              if (!server?.id || !session.getProcessLogs) return null;
              const logs = await session.getProcessLogs(server.id);
              return `${logs.stdout}\n${logs.stderr}`;
            },
          }).catch(() => {}),
        );
      }
      return framableByMorph(
        finishPreviewResponse(response),
        morphFrameSources(bindings, import.meta.env.DEV),
      );
    }
    return response;
  } catch {
    return null;
  }
}

export default {
  async fetch(...args: Parameters<StartRequestHandler>): Promise<Response> {
    let request = args[0];
    // Dev only: a preview-host request parked past Morph's own Vite; see
    // dev-preview-passthrough.ts. A deployed Worker never restores one.
    if (import.meta.env.DEV) {
      const { restoreDevPreviewRequest } =
        await loadDevPreviewPassthrough();
      const restored = restoreDevPreviewRequest(request);
      if (restored) {
        request = restored;
        args[0] = restored;
      }
      // Test-only, and only where the parser binding exists (the local
      // preview E2E environment); see astro-parser-binding-check.ts.
      if (new URL(request.url).pathname.startsWith("/_morph/e2e/")) {
        const [{ serveAstroParserBindingCheck }, { env }] = await Promise.all([
          import("@/server/dev/astro-parser-binding-check"),
          import("cloudflare:workers"),
        ]);
        const checked = await serveAstroParserBindingCheck(
          request,
          env as unknown as Record<string, unknown>,
        );
        if (checked) return checked;
      }
    }
    const url = new URL(request.url);

    // These namespaces belong to Core even when the preview proxy would
    // normally take every path. Live Preview's own exchange stays with Core.
    if (url.hostname.startsWith("pv-") || url.hostname.startsWith("bp-")) {
      if (isPlatformPath(url.pathname) || isRootServiceWorkerRequest(request, url.pathname)) {
        const { previewHostKind } = await loadPlatformHostnames();
        const { env } = await loadWorkersRuntime();
        const kind = previewHostKind(url.hostname, env as unknown as Record<string, unknown>);
        if ((kind === "build" || kind === "live") &&
            !(kind === "live" && url.pathname.startsWith("/__morph/preview-auth/"))) {
          if (!isPlatformPath(url.pathname)) return retireRootServiceWorker();
          const { dispatchApi } = await loadStorefrontApi();
          return dispatchApi(request, { storefrontId: null, preview: true });
        }
      }
    }

    // A Build Preview host is the build's instance for every path, Store
    // APIs included; it decides for itself (null) when the host is not one.
    if (url.hostname.startsWith("bp-")) {
      const { serveBuildPreviewRequest } = await loadBuildPreviewRequest();
      const buildPreviewResponse = await serveBuildPreviewRequest(request);
      if (buildPreviewResponse) return buildPreviewResponse;
    }

    // A `pv-` Live Preview host asks for its credential on every request and
    // answers it there, refusal included; nothing for it falls through to the
    // handlers below, so an error is a 503 rather than Morph's own app.
    // Store APIs are the exception they always were on a preview host:
    // Morph-owned public catalog reads that bypass the container. Which of
    // them reach the app is `resolveRequestPlane`'s decision below (reads on
    // an exact `pv-` host); the rest of that prefix is the site's own.
    if (
      url.hostname.startsWith("pv-") &&
      !(await loadStorefrontRouting()).isPreviewStoreRead(request.method, url.pathname)
    ) {
      try {
        const { servePreviewAccessRequest } = await loadPreviewAccessRequest();
        const previewAccessResponse = await servePreviewAccessRequest(
          request,
          forwardToPreviewSandbox,
        );
        if (previewAccessResponse) return previewAccessResponse;
      } catch {
        return new Response("Preview access cannot be checked right now.", {
          status: 503,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "private, no-store",
          },
        });
      }
    }

    if (await isSandboxPreviewHostRequest(request)) return notFound();

    // Everything below is decided by a positive reading of the host. The CMS
    // (the Start app, Morph's static files) answers only on an exact
    // configured platform hostname; a storefront host gets the storefront;
    // a `pv-` host gets the Store API reads it shares with the CMS app and
    // nothing else of it. Any other host is a 404, never the CMS: under a
    // wildcard Route the Worker receives names nobody configured (see
    // `resolveRequestPlane`).
    const plane = await requestPlane(request);
    if (plane === "storefront") return handleStorefrontRequest(request);
    if (plane === "refused") return notFound();

    if (plane === "platform") {
      if (url.pathname === "/staff-access/authorize") {
        try {
          const [{ serveStaffAuthorization }, { env }] = await Promise.all([
            import("@/server/staff-authorization"),
            loadWorkersRuntime(),
          ]);
          return await serveStaffAuthorization(request, env);
        } catch {
          return new Response("Sign-in unavailable.", {
            status: 503,
            headers: { "Cache-Control": "private, no-store", Vary: "Cookie, Authorization" },
          });
        }
      }
      // Morph's own static files: public, and read no cookie.
      const [{ servePlatformAsset }, { env }] = await Promise.all([
        import("@/server/platform-assets"),
        import("cloudflare:workers"),
      ]);
      const asset = await servePlatformAsset(
        request,
        env as unknown as Record<string, unknown>,
      );
      if (asset) return asset;

      // A sibling origin of the same site (a preview, the storefront) may
      // navigate to the CMS and read its public routes, and nothing more;
      // see admin-fetch-metadata.ts.
      const { refuseSameSiteAdminRequest } =
        await import("@/server/admin-fetch-metadata");
      const refused = refuseSameSiteAdminRequest(request);
      if (refused) return refused;

      // Library media for Live Preview pages, which hold no session. Answered
      // on the platform host only, and only for a signed address.
      if (url.pathname.startsWith("/_morph/preview-media/")) {
        const { handlePreviewMediaRequest } =
          await import("@/server/preview-media-request");
        return handlePreviewMediaRequest(request);
      }
    }

    let response = await (await getHandler())(...args);

    if (response.status === 500 && import.meta.env.DEV) {
      const { recoverDevDocumentResponse } =
        await import("@/server/server-fn-recovery");
      response = await recoverDevDocumentResponse(request, response, {
        dev: true,
        retry: async () => {
          // A clean process serves this same request; discard only the outer
          // Start handler whose manifest resolver survived the stale HMR
          // generation. The recreated handler still resolves the current
          // router and server-function entries per request.
          console.error(
            `Opaque SSR failure after HMR for ${describeHttpMethod(request.method)} ${describeRequestRoute(url.pathname)}; recreating the Start handler once.`,
          );
          handler = undefined;
          if (hotData) hotData.handler = undefined;
          return (await getHandler())(...args);
        },
      });
    }

    // h3 turns anything that escapes a handler into a 500 carrying no cause,
    // and it *returns* that rather than throwing, so it has to be caught on the
    // way out. Server function calls are the one route where this is common —
    // Start throws out of `getServerFnById` for an id it does not have, which
    // happens when the browser holds one from before an edit
    // (TanStack/router#7363). Replace only that blank body; every other
    // response passes through untouched.
    if (response.status === 500) {
      const { recoverServerFnResponse } =
        await import("@/server/server-fn-recovery");
      response = await recoverServerFnResponse(request, response, {
        dev: import.meta.env.DEV,
      });
    }
    // The CMS's own pages may be framed only by the CMS; see
    // cms-frame-protection.ts. A storefront host never reaches this point.
    const { withCmsFrameProtection } =
      await import("@/server/cms-frame-protection");
    return withCmsFrameProtection(response);
  },
  async scheduled(): Promise<void> {
    // Each sweep on its own: one that throws does not keep the other from
    // running, and the first error is still the invocation's.
    const sweeps: Array<() => Promise<unknown>> = [
      async () => {
        const { sweepStaffStorage } = await import("@/lib/asset/staff-storage");
        await sweepStaffStorage();
      },
      // Builds left "building" by a Queue consumer the platform cut.
      async () => {
        const { sweepAbandonedThemeBuilds } =
          await import("@/server/theme-build-queue");
        await sweepAbandonedThemeBuilds();
      },
    ];
    const results = await Promise.allSettled(sweeps.map((sweep) => sweep()));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  },
  async queue(batch: WorkerQueueBatch): Promise<void> {
    if (batch.queue === "morph-inventory-exports") {
      const { processInventoryExportQueue } =
        await import("@/server/inventory-export-queue");
      await processInventoryExportQueue(batch);
      return;
    }
    const { processThemeBuildQueue } =
      await import("@/server/theme-build-queue");
    await processThemeBuildQueue(batch);
  },
};
