import { themePreviewFsAllowRoots } from "../compiler/theme-preview-dev-server";
import { registeredThemeToolchains } from "../theme-framework/theme-toolchains";
import {
  conditionalPreviewResponse,
  isPreviewRead,
  REVALIDATION_HEADERS,
} from "./preview-revalidation";
import { THEME_PREVIEW_STUB_MODULE_PATHS } from "../compiler/theme-preview-server-stub";
import { isolateSvgResponse } from "../theme-svg-isolation";
import {
  withoutClearSiteData,
  withoutPlatformCookies,
} from "./preview-proxy-credentials";
import { previewRuntimeInterruptedResponse } from "./preview-runtime-interruption";

const previewRoots = new Set(
  registeredThemeToolchains().flatMap(({ root }) =>
    themePreviewFsAllowRoots({ toolchainRoot: root }),
  ),
);

/** The packages of a Theme that installs its own: Morph installs them under
 * `THEME_DEPENDENCY_ROOT/<install key>` (theme-dependency-install.ts, which
 * refuses any other directory), and the dev server serves its client and the
 * Theme's browser dependencies from that `node_modules`. Only that shape: the
 * 64-hex key, and nothing beside `node_modules` (the install's package.json
 * and npm config stay unreachable). Spelled out here rather than imported so
 * this module stays free of the installer; a test ties the two together. */
const THEME_DEPENDENCY_MODULES =
  /^\/opt\/morph-deps\/[0-9a-f]{64}\/node_modules\//;

/** Vite's explicit filesystem URLs: `/@fs/<abs>`, and `/@id/` followed by an
 * absolute file id (`/@id//etc/passwd`). A virtual or bare id (`/@id/react`,
 * `/@id/__x00__...`, `/@id/virtual:...`) is not a file path. */
const FS_MARKER = /\/@fs(?:\/|$)|\/@id\/(?=\/)/i;
const NESTED_FS_MARKER = /[/\\]@fs(?:[/\\]|$)|[/\\]@id[/\\]{2}/i;

/** Defence in depth, not the boundary. The Theme's own Vite config can widen
 * `server.fs` and its plugins can serve any file themselves, so the Sandbox
 * is what keeps author code from the host. Core still refuses Vite's
 * explicit filesystem URLs outside the preview roots before forwarding,
 * including under the client base, so a widened `server.fs` alone does not
 * expose the container to a preview-link holder. A root-relative path Vite
 * falls back to the filesystem for (`/etc/passwd?raw`) cannot be told from
 * a Theme route here and is not refused. */
function forbiddenFsRead(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // A malformed escape can hide a marker from a whole-path decoder.
    return true;
  }
  const marker = decoded.replaceAll("\\", "/").match(FS_MARKER);
  if (!marker) {
    // Reject ambiguous, multiply encoded filesystem requests. Keep ordinary
    // paths containing a literal percent sign available.
    let nested = decoded;
    for (let depth = 0; depth < 3 && /%[a-f0-9]{2}/i.test(nested); depth++) {
      try {
        nested = decodeURIComponent(nested);
      } catch {
        return true;
      }
      if (NESTED_FS_MARKER.test(nested)) return true;
    }
    return /%[a-f0-9]{2}/i.test(nested);
  }
  const rest = decoded.slice(marker.index! + marker[0].length);
  const path = "/" + rest.replace(/^\/+/, "");
  if (
    /[\\%?#\x00-\x1f]/.test(path) ||
    path.split("/").some((part) => part === "." || part === "..") ||
    /\.server\.[cm]?[jt]sx?(?:\.map)?$/i.test(path)
  )
    return true;
  return (
    !THEME_DEPENDENCY_MODULES.test(path) &&
    ![...previewRoots].some((root) => path.startsWith(root + "/"))
  );
}

/** Revalidation applies to all reads. Replay remains restricted to modules. */
function withoutRevalidation(request: Request): Request {
  if (
    !isPreviewRead(request) ||
    request.headers.has("upgrade") ||
    !REVALIDATION_HEADERS.some((name) => request.headers.has(name))
  )
    return request;
  const headers = new Headers(request.headers);
  for (const name of REVALIDATION_HEADERS) headers.delete(name);
  return new Request(request, { headers });
}

/**
 * The SDK's own answers for a module read it could not carry to the
 * container, each matched as the whole body of a short plain-text response
 * with exactly this status:
 *
 * - `500 Proxy routing error`: `proxyToSandbox` caught a rejected
 *   `sandbox.fetch`, a runtime interruption included.
 * - `502 Could not reach port <port> in the container`: since SDK 0.12.12
 *   (cloudflare/sandbox-sdk#996) a failed fetch to the container port, such
 *   as "Container port connection closed unexpectedly.", is answered with
 *   this inside the Sandbox instead of escaping it as the 500 above. It is the
 *   same failure the 500 used to carry, so it gets the same bounded retry.
 * - `500 Container suddenly disconnected, try again`: the same Sandbox
 *   forwarding answers a container-port fetch that failed with "Network
 *   connection lost." with this (SDK 0.12.14 `fetchPreviewIfRunning`). On
 *   staging (12-03) a cold Start preview's whole burst of module reads got a
 *   500 with no JSON code at one instant, the readiness probe too, and the
 *   frame never hydrated. The SDK says to try again, so it gets the same
 *   bounded retry.
 */
const SDK_ROUTING_FAILURES = [
  { status: 500, body: /^Proxy routing error$/, reason: "proxy-routing-error" },
  {
    status: 502,
    body: /^Could not reach port \d{1,5} in the container$/,
    reason: "port-unreachable",
  },
  {
    status: 500,
    body: /^Container suddenly disconnected, try again$/,
    reason: "container-disconnected",
  },
] as const satisfies ReadonlyArray<
  Readonly<{ status: number; body: RegExp; reason: string }>
>;

/** A short label for which of the SDK's refusals above a module read got. */
export type SdkRoutingFailureReason =
  (typeof SDK_ROUTING_FAILURES)[number]["reason"];

/**
 * How a module read the SDK refused went: the refusal each refused attempt
 * got, in order, how many attempts were made, whether a later attempt got an
 * answer that was not one of those refusals, and the status sent on.
 */
export type PreviewModuleRetry = Readonly<{
  reasons: ReadonlyArray<SdkRoutingFailureReason>;
  attempts: number;
  recovered: boolean;
  status: number | null;
}>;

/**
 * The SDK answers a runtime interruption with one of the exact, opaque
 * refusals above. A failed ESM import poisons that document's module graph even if the runtime
 * is healthy again a moment later. Retry only reads of Vite's module assets,
 * never a page, API, server function or write. An interruption that outlasts
 * the retries still reaches the browser, as the proxy's own interruption
 * status rather than the SDK's 500, so the editor can tell it from a Theme's
 * compile error and load the page again; see preview-runtime-interruption.ts.
 * This is bounded recovery, not evidence of a healthy runtime.
 */
export async function proxyPreviewModuleRequest(
  request: Request,
  proxy: (request: Request) => Promise<Response | null>,
  pause: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  /**
   * Told once, after the fact, about a module read that got at least one of
   * the SDK's refusals, so a retry is not invisible. Observation only: what
   * it does, or throws, never changes the answer.
   */
  onRetry?: (retry: PreviewModuleRetry) => void,
): Promise<Response | null> {
  // The client-only runtime's Vite modules live under its base; Start's are
  // at the origin root. Classify the module path, never alter the request URL.
  const path = new URL(request.url).pathname.replace(
    /^\/__morph-theme-preview__(?=\/)/,
    "",
  );
  if (forbiddenFsRead(path)) {
    return new Response(null, {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const moduleRead =
    request.method === "GET" &&
    (path === "/@react-refresh" ||
      path === "/@vite/client" ||
      path === "/@vite/env" ||
      // Start serves these client assets outside the extension-based Vite
      // paths below. Keep exact names: other virtual IDs may validate server
      // functions and must not become eligible for replay.
      path === "/@id/virtual:tanstack-start-dev-client-entry" ||
      path === "/@tanstack-start/styles.css" ||
      path === "/__morph_preview_client.ts" ||
      // The client-only runtime's own entry and the stubs Morph puts in the
      // place of server-only modules. Platform code, and pure module source;
      // the stubs' paths carry no extension for the test below to find.
      path === "/__entry.tsx" ||
      THEME_PREVIEW_STUB_MODULE_PATHS.includes(path) ||
      ((path.startsWith("/src/") ||
        path.startsWith("/@fs/") ||
        path.startsWith("/node_modules/.vite/") ||
        // The same optimized packages where a local dev server keeps them
        // (localPreviewViteCacheDir).
        path.startsWith("/.morph/vite-cache/node_modules/.vite/") ||
        path.startsWith("/@id/")) &&
        /\.(?:[cm]?[jt]sx?|css)$/.test(path)));
  const forwarded = withoutRevalidation(request);
  const reasons: SdkRoutingFailureReason[] = [];
  const answer = (
    response: Response | null,
    recovered: boolean,
  ): Response | null => {
    if (reasons.length > 0 && onRetry) {
      try {
        onRetry({
          reasons,
          attempts: reasons.length + (recovered ? 1 : 0),
          recovered,
          status: response?.status ?? null,
        });
      } catch {
        // Observation never changes the answer.
      }
    }
    if (!response || request.headers.has("upgrade")) return response;
    return conditionalPreviewResponse(request, response);
  };
  for (let attempt = 0; ; attempt++) {
    const response = await proxy(forwarded);
    const candidates = moduleRead
      ? SDK_ROUTING_FAILURES.filter(({ status }) => status === response?.status)
      : [];
    if (!response || candidates.length === 0)
      return answer(response, response !== null);
    // Only inspect a bounded text body. The SDK uses a short plain-text
    // response, but the container can also return arbitrary 500/502 bodies.
    if (!response.headers.get("content-type")?.startsWith("text/plain"))
      return answer(response, true);
    const copy = response.clone();
    const reader = copy.body?.getReader();
    if (!reader) return answer(response, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const matches = await Promise.race([
      (async () => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > 64) return false;
          chunks.push(chunk.value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const text = new TextDecoder().decode(bytes);
        return candidates.find(({ body }) => body.test(text))?.reason ?? false;
      })(),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 250);
      }),
    ])
      .catch((): false => false)
      .finally(() => {
        clearTimeout(timer);
        void reader.cancel().catch(() => {});
      });
    if (!matches) return answer(response, true);
    reasons.push(matches);
    void response.body?.cancel().catch(() => {});
    if (attempt === 2)
      return answer(previewRuntimeInterruptedResponse(), false);
    await pause(attempt === 0 ? 100 : 250);
  }
}

/**
 * Makes a refused Live Preview request something a browser will ask again.
 *
 * A preview page imports its modules from a URL that outlives any one
 * container: the address is kept across restarts, so the same module URL is
 * requested over and over. When the Sandbox SDK briefly refused one of those
 * requests — its runtime was restarting — the browser kept the refusal and
 * answered every later load of that module from its own cache, without asking
 * again. A module that fails stops its whole graph, so the preview never came
 * up again in that browser, however healthy the container became, until the
 * cache was cleared by hand.
 *
 * An error from the preview is a statement about that moment, never about the
 * resource, so none of them is stored. Successful responses are left alone:
 * Vite sets their caching itself.
 */
export function uncacheablePreviewError(response: Response): Response {
  if (response.status < 400) return response;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * What the preview proxy sends for a container's response: no cookie under a
 * platform credential's name and no `Clear-Site-Data`; a refusal that is never stored, since it is
 * about this moment and a browser that kept it would stop asking; and an SVG,
 * whatever in the container sent it, with the platform's isolation headers.
 */
export function finishPreviewResponse(response: Response): Response {
  return isolateSvgResponse(
    uncacheablePreviewError(
      withoutClearSiteData(withoutPlatformCookies(response)),
    ),
  );
}
