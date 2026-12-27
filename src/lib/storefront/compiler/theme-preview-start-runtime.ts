import { themePreviewContentModuleSource } from "./theme-preview-content";
import { siteD1MigrationsWorkerSource } from "../site-bindings/site-binding-live-preview";
import {
  THEME_PREVIEW_MODULE_FAILED_EVENT,
  themePreviewDiagnosticScriptSource,
} from "./theme-preview-diagnostic-script";
import { previewBridgePreloadLinks } from "./preview-bridge-preload";
import { THEME_PREVIEW_CLIENT_PRELOAD_HEADER } from "./theme-preview-dev-server";
import { THEME_PREVIEW_BRIDGE_PATH } from "./theme-preview-bridge-entry";
import {
  PREVIEW_ADDRESS_PROBE_BODY,
  START_PREVIEW_ADDRESS_PROBE_PATH,
  START_PREVIEW_ID_HEADER,
} from "../service/preview-address-probe";
import {
  THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
  THEME_PREVIEW_CONTENT_MODULE_PATH,
  THEME_PREVIEW_CONTENT_PATH,
  THEME_PREVIEW_CONTENT_UNREADABLE_BODY,
  THEME_PREVIEW_CONTENT_UNREADABLE_STATUS,
} from "./theme-preview-content";
import {
  PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
  PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
  PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
  PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
  PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE,
  THEME_PREVIEW_ROUTE_EVIDENCE_PATH,
  previewRouteEvidenceHandOver,
  previewRouteEvidenceMac,
  previewRouteEvidenceRefusal,
} from "./theme-preview-route-evidence";

/** The address probe's header naming the content snapshot the Worker reads. */
export const PREVIEW_CONTENT_TICKET_HEADER = "x-morph-content-ticket";
/** The address probe's header naming the dev server the Worker belongs to. */
export const PREVIEW_INSTANCE_HEADER = "x-morph-preview-instance";

/**
 * The Live Preview that runs TanStack Start itself (PROTOTYPE).
 *
 * The client-only preview builds the Theme for the browser with no Start
 * server, so a loader calling a server function, a server route, a cookie
 * helper or request middleware cannot run there. This variant serves the same
 * workspace through the Start and Cloudflare Vite plugins, the way the
 * runtime build does, so SSR and every server API run in workerd inside the
 * preview's own container — the same runtime the published Theme Worker uses.
 *
 * Morph adds two platform files, never authored and never shipped:
 *
 * - a Worker entry that wraps Start's own `server-entry`. It is the one place
 *   the platform decides what Theme server code can reach: the draft content
 *   it may read, the outbound requests it may make, and the editor scripts
 *   added to each page.
 * - a client module the entry adds to every page, which loads the editor
 *   bridge once React has hydrated the server's HTML.
 *
 * Paths are platform-owned (see `isPlatformOwnedThemeBuildPath`), so an
 * author cannot write either one.
 */

/** Platform-owned Worker entry of a Start Live Preview. */
export const THEME_PREVIEW_START_WORKER_PATH = "__morph_preview_worker.ts";

/** Platform-owned browser module every Start Live Preview page loads. */
export const THEME_PREVIEW_START_CLIENT_PATH = "__morph_preview_client.ts";

/**
 * Origin Theme server code is told to read draft content from.
 *
 * `.invalid` can never resolve (RFC 2606), so nothing but the preview Worker
 * entry can answer it: a request that escaped the entry would fail rather
 * than reach some other host.
 */
export const THEME_PREVIEW_START_CONTENT_ORIGIN =
  "http://morph-preview-content.invalid";

/**
 * Outbound requests Theme server code may make from the Live Preview.
 *
 * Deny first. Everything a hostname can say about being internal is refused:
 * loopback, private, link-local (cloud metadata) and carrier-grade NAT
 * addresses, every IPv6 literal, and names that only resolve inside a
 * machine or a platform. Anything else is a public host and is passed on.
 *
 * This is a JavaScript-level check, so it cannot see where a public name
 * resolves: a name pointing at a private address passes it. It is the first
 * layer only. The container's own egress policy (Cloudflare Containers
 * `enableInternet` / `allowedHosts` / outbound handlers) is where that is
 * enforced, and the design note lists what is still open.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function previewOutboundRefusal(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "invalid-url";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "protocol";
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || host.includes(":")) return "ipv6-literal";
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host.endsWith(".invalid") ||
    host.endsWith(".test") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  ) {
    return "internal-name";
  }
  if (!host.includes(".")) return "single-label-name";
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (/^[0-9.]+$/.test(host) && !ipv4) return "ip-literal";
  if (/^0x|\.0x/i.test(host) || /^\d+$/.test(host)) return "ip-literal";
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return "private-address";
    }
  }
  return null;
}

/**
 * The `Server-Timing` description naming the content snapshot a page was
 * rendered from: `morph-content;desc="<ticket>.<instance>"`, the metric
 * `PREVIEW_SERVED_CONTENT_TIMING` (preview-protocol.ts; tested equal, as this
 * runs in the Worker and names no import). Null for a snapshot that names no
 * usable ticket or instance: nothing is stamped then.
 *
 * Narrowing evidence only (handoff/2026-11-24/astro-presentation-ack-options.md,
 * option B): the page runs author code and can forge it, so the editor accepts
 * an acknowledgement only when it equals what Core itself confirmed, and Core
 * never reads it.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function previewServedContentTiming(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const ticket = (snapshot as { contentTicket?: unknown }).contentTicket;
  const instance = (snapshot as { previewInstance?: unknown }).previewInstance;
  if (
    typeof ticket !== "number" ||
    !Number.isSafeInteger(ticket) ||
    ticket < 1
  ) {
    return null;
  }
  if (typeof instance !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(instance)) {
    return null;
  }
  return 'morph-content;desc="' + ticket + "." + instance + '"';
}

/**
 * Runs one request with ONE content snapshot, read at its entry (option 1 of
 * handoff/2026-11-24/astro-basis-ack-prereq.md). `load` reads the snapshot;
 * a read that fails pins `{ ok: false }`, so the request's content reads are
 * refused rather than served from another read. The pinned value is held in
 * `storage` for the request's whole async extent, including what renders
 * while its body streams, and handed to `handler`.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function runWithPinnedSnapshot<T>(
  storage: {
    run<R>(store: unknown, callback: () => R): R;
  },
  load: () => Promise<unknown>,
  handler: (pinned: { ok: boolean; snapshot: unknown }) => Promise<T>,
): Promise<T> {
  return Promise.resolve()
    .then(load)
    .then(
      (snapshot) => ({ ok: true, snapshot }),
      () => ({ ok: false, snapshot: null }),
    )
    .then((pinned) => storage.run(pinned, () => handler(pinned)));
}

/**
 * The snapshot a content read inside a pinned request is answered from, or
 * why it is refused: no pinned request around it (the read escaped the
 * request's async context), or its entry read failed. Never a live read.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function pinnedSnapshotForRead(storage: {
  getStore(): unknown;
}): { snapshot: unknown } | { refusal: string } {
  const pinned = storage.getStore() as
    | { ok?: unknown; snapshot?: unknown }
    | undefined;
  if (!pinned || typeof pinned !== "object") {
    return { refusal: "no-request-snapshot" };
  }
  if (pinned.ok !== true) return { refusal: "snapshot-unreadable" };
  return { snapshot: pinned.snapshot };
}

/**
 * The header a pinned request's snapshot travels in, explicitly, beside the
 * AsyncLocalStorage: the platform's render-context header, which the SDK's
 * hosted entries already send back on every content read
 * (`MORPH_RENDER_CONTEXT_HEADER`). In a Live Preview it names the request's
 * pin (`morph-preview-pin.<uuid>`), never a release.
 */
export const PREVIEW_PIN_HEADER = "x-morph-render-context";

/**
 * Holds a request's pinned snapshot under a fresh token for as long as its
 * response is being produced, so a content read the AsyncLocalStorage does
 * not reach (workerd runs a response stream's `pull()` outside the
 * request's async context) still finds it by the token the read carries.
 * Bounded: at most 256 held, none older than ten minutes.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function holdPinnedRender(
  pins: Map<string, { pinned: unknown; at: number }>,
  pinned: unknown,
  now: number,
): string {
  for (const [key, held] of pins) {
    if (pins.size < 256 && now - held.at < 600_000) break;
    pins.delete(key);
  }
  const token = "morph-preview-pin." + crypto.randomUUID();
  pins.set(token, { pinned, at: now });
  return token;
}

/**
 * The pinned snapshot a content read names by its token, or why it is
 * refused (`pinnedSnapshotForRead`'s refusals). Only a token this Worker
 * issued and still holds is honoured.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function pinnedRenderForRead(
  pins: Map<string, { pinned: unknown; at: number }>,
  token: string | null,
): { snapshot: unknown } | { refusal: string } {
  if (typeof token !== "string" || !token.startsWith("morph-preview-pin.")) {
    return { refusal: "no-request-snapshot" };
  }
  const held = pins.get(token);
  if (!held) return { refusal: "no-request-snapshot" };
  const pinned = held.pinned as { ok?: unknown; snapshot?: unknown };
  if (!pinned || pinned.ok !== true) return { refusal: "snapshot-unreadable" };
  return { snapshot: pinned.snapshot };
}

/**
 * The response, with its pin released once its body has been produced,
 * read to the end or cancelled: until then every read made for it, from a
 * streamed body included, is answered from the request's snapshot.
 *
 * Self-contained: embedded in the generated Worker entry through `toString()`.
 */
export function releasePinWithBody(
  pins: Map<string, unknown>,
  token: string | null,
  response: Response,
): Response {
  if (token === null) return response;
  if (!response.body) {
    pins.delete(token);
    return response;
  }
  const { readable, writable } = new TransformStream({
    flush() {
      pins.delete(token);
    },
  });
  response.body.pipeTo(writable).catch(() => {
    pins.delete(token);
  });
  return new Response(readable, response);
}

/** Options of `themePreviewStartWorkerSource`. Off unless named. */
export type ThemePreviewWorkerOptions = Readonly<{
  /**
   * Pin one content snapshot per request and stamp it on the page
   * (`runWithPinnedSnapshot`, `previewServedContentTiming`). Every Live
   * Preview Worker sets it, Astro's and Start's, so the reads of one render
   * (merged, page-only, layout) come from one snapshot. Off, the Worker is
   * the one before the option, byte for byte (the frozen copy's test).
   */
  pinRequestSnapshot?: boolean;
  /**
   * With `pinRequestSnapshot`: whether the page names its snapshot in
   * `Server-Timing` (`previewServedContentTiming`). On unless `false`. The
   * Astro basis acknowledgement reads it; a Start preview reads none, and a
   * Worker `Server-Timing` replaces the dev server's `morph-instance`, so the
   * Start preview leaves it off.
   */
  stampServedContent?: boolean;
  /**
   * The page's head names every module of the bridge, so the browser fetches
   * them together and ahead of the scripts that run them
   * (preview-bridge-preload.ts).
   */
  preloadBridge?: boolean;
  /**
   * Hand a start's route-evidence probe to Start's own handler
   * (theme-preview-route-evidence.ts). A Start Live Preview only: the module
   * it names is a Start server function, laid out with that workspace.
   */
  routeEvidence?: boolean;
  /**
   * Apply the site's D1 migrations to the dev server's local database before
   * the first page request of each evaluation (site-binding-live-preview.ts).
   * An Astro Live Preview on adapter 15 only: its integration serves the
   * virtual module this imports.
   */
  siteD1Migrations?: boolean;
  /**
   * Read Start client critical-path `<link rel="modulepreload">` URLs from
   * `THEME_PREVIEW_CLIENT_PRELOAD_HEADER` (set by the dev server plugin),
   * delete the header before invoking Theme server code, and inject them
   * immediately after the diagnostic script and before bridge preloads.
   */
  clientPreloadHeader?: boolean;
}>;

/**
 * The Worker's hand-over of a route-evidence probe
 * (`previewRouteEvidenceHandOver`): a GET of the probe path that carries a
 * MAC is judged here, with the dev server's token, before Start is entered,
 * and only then passed to Start's own `fetch` at the server function's own
 * URL, without the token. Start runs the Theme's request middleware around
 * that function, so nothing the Theme is given may be the secret.
 *
 * A request without the MAC's header is not the probe's: it is the Theme's,
 * and takes the page path below exactly as before. The token is imported
 * here, in the branch: a token module that cannot be loaded refuses the
 * probe and leaves every page as it was.
 */
const ROUTE_EVIDENCE_BLOCK = `    if (
      request.method === "GET" &&
      new URL(request.url).pathname === ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_PROBE_PATH)} &&
      request.headers.has(${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)})
    ) {
      const previewRouteEvidenceRefusal = ${previewRouteEvidenceRefusal.toString()};
      const previewRouteEvidenceMac = ${previewRouteEvidenceMac.toString()};
      const previewRouteEvidenceHandOver = ${previewRouteEvidenceHandOver.toString()};
      let token = "";
      try {
        token = (await import(${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE)})).default;
      } catch {
        token = "";
      }
      return previewRouteEvidenceHandOver({
        request,
        token,
        headers: {
          query: ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER)},
          nonce: ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER)},
          mac: ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)},
        },
        mac: previewRouteEvidenceMac,
        refusal: previewRouteEvidenceRefusal,
        target: async () => {
          const { morphPreviewRouteEvidence } = await import("./${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}");
          return morphPreviewRouteEvidence ? morphPreviewRouteEvidence.url : null;
        },
        start: (probe) => startEntry.fetch(probe, env, ctx),
      });
    }
`;

/** The page path of a Start preview, exactly as it was before the option. */
const START_PAGE_BLOCK = `    const headers = new Headers(request.headers);
    headers.set("x-morph-content-origin", CONTENT_ORIGIN);
    const response = await startEntry.fetch(new Request(request, { headers }), env, ctx);
    const type = response.headers.get("content-type") || "";
    if (!type.toLowerCase().startsWith("text/html")) return response;
    // First in <head>; a document written without one (Astro adds none)
    // gets them first in <body>, and one with neither at its end. Once per
    // response either way.
    let injected = false;
    const first = {
      element(element) {
        if (injected) return;
        injected = true;
        element.prepend(HEAD_SCRIPTS, { html: true });
      },
    };
    return new HTMLRewriter()
      .on("head", first)
      .on("body", first)
      .onDocument({
        end(end) {
          if (injected) return;
          injected = true;
          end.append(HEAD_SCRIPTS, { html: true });
        },
      })
      .transform(response);
`;

/**
 * The page path with a pinned snapshot: the same request, scripts and
 * rewriting, run inside one pinned snapshot, and the page response stamped
 * with it beside whatever Server-Timing the response already names.
 */
function pinnedPageBlock(
  stamp: boolean,
  clientPreloadHeader = false,
): string {
  const preloadHeaderExtract = clientPreloadHeader
    ? `      const clientPreloadRaw = headers.get(${JSON.stringify(THEME_PREVIEW_CLIENT_PRELOAD_HEADER)});
      headers.delete(${JSON.stringify(THEME_PREVIEW_CLIENT_PRELOAD_HEADER)});
      let clientPreloadHtml = "";
      if (clientPreloadRaw) {
        try {
          const parsed = JSON.parse(clientPreloadRaw);
          if (Array.isArray(parsed)) {
            for (const href of parsed.slice(0, 40)) {
              if (
                typeof href === "string" &&
                href.startsWith("/") &&
                !href.startsWith("//") &&
                href.length <= 512 &&
                !/[\\r\\n"'<>]/.test(href)
              ) {
                clientPreloadHtml += '<link rel="modulepreload" href="' + href.replace(/&/g, "&amp;") + '">';
              }
            }
          }
        } catch {
          // Malformed preload header: ignore and render page normally.
        }
      }
      const pageHeadScripts = clientPreloadHtml
        ? DIAG_SCRIPT + clientPreloadHtml + AFTER_DIAG_SCRIPTS
        : HEAD_SCRIPTS;
`
    : "";
  const headExpr = clientPreloadHeader ? "pageHeadScripts" : "HEAD_SCRIPTS";
  return `    return runWithPinnedSnapshot(requestSnapshots, loadSnapshot, async (pinned) => {
      const headers = new Headers(request.headers);
      headers.set("x-morph-content-origin", CONTENT_ORIGIN);
      // The pin, explicitly, for reads the AsyncLocalStorage does not reach:
      // a forged one from the browser is replaced, and none is sent for a
      // request whose snapshot could not be read.
      headers.delete(PREVIEW_PIN_HEADER);
      const token = pinned.ok ? holdPinnedRender(pinnedRenders, pinned, Date.now()) : null;
      if (token) headers.set(PREVIEW_PIN_HEADER, token);
${preloadHeaderExtract}      let response;
      try {
        response = await startEntry.fetch(new Request(request, { headers }), env, ctx);
      } catch (error) {
        if (token) pinnedRenders.delete(token);
        throw error;
      }
      const type = response.headers.get("content-type") || "";
      if (!type.toLowerCase().startsWith("text/html")) {
        return releasePinWithBody(pinnedRenders, token, response);
      }
      // First in <head>; a document written without one (Astro adds none)
      // gets them first in <body>, and one with neither at its end. Once per
      // response either way.
      let injected = false;
      const first = {
        element(element) {
          if (injected) return;
          injected = true;
          element.prepend(${headExpr}, { html: true });
        },
      };
      const rewritten = new HTMLRewriter()
        .on("head", first)
        .on("body", first)
        .onDocument({
          end(end) {
            if (injected) return;
            injected = true;
            end.append(${headExpr}, { html: true });
          },
        })
        .transform(response);
${stamp ? `      // The snapshot every content read of this request was answered from,
      // fixed before the page started rendering: a header sent before the
      // body streams still names what the whole page read.
      const stamp = pinned.ok ? previewServedContentTiming(pinned.snapshot) : null;
      if (!stamp) return releasePinWithBody(pinnedRenders, token, rewritten);
      const stamped = new Response(rewritten.body, rewritten);
      stamped.headers.append("Server-Timing", stamp);
      return releasePinWithBody(pinnedRenders, token, stamped);
` : `      return releasePinWithBody(pinnedRenders, token, rewritten);
`}    });
`;
}

/**
 * The resolver the content endpoint uses, lifted out of the browser module so
 * the Worker answers a path exactly as the page and the dev server do.
 */
function contentResolverSource(): string {
  const source = themePreviewContentModuleSource();
  const bodyStart = source.indexOf("function templateTypeForPath");
  const bodyEnd = source.indexOf("export function updatePreviewContent");
  if (bodyStart < 0 || bodyEnd < 0) {
    throw new Error("PREVIEW_CONTENT_RESOLVER_CONTRACT_CHANGED");
  }
  return source
    .slice(bodyStart, bodyEnd)
    .replace(
      "export function previewContentForPath",
      "function previewContentForPath",
    );
}

/**
 * Source of the preview Worker entry.
 *
 * Start's own `server-entry` handles every request; this only decides what
 * surrounds it:
 *
 * - The request gains `x-morph-content-origin`, the header the published
 *   runtime uses to tell Theme server code where content comes from. Here it
 *   names an origin only this entry answers, from the draft snapshot laid out
 *   with the workspace: render-only values, never a store capability.
 * - `fetch` from Theme server code goes through `previewOutboundRefusal`.
 * - An HTML page gains the diagnostic script and the client module, first in
 *   `<head>`, so they run before the Theme's own scripts as the client-only
 *   preview's document ordered them; first in `<body>` for a document with
 *   no `<head>`, and at the end of one with neither.
 *
 * The Worker is given no bindings: there is nothing in `env` to reach.
 *
 * `options.pinRequestSnapshot` (every Live Preview) answers every content read of a
 * request from one snapshot read at its entry, and stamps that snapshot on
 * the page (`ThemePreviewWorkerOptions`). Without it the output is exactly
 * what it was before the option existed (tested against a frozen copy).
 */
export function themePreviewStartWorkerSource(
  previewId = "",
  serverEntry = "@tanstack/react-start/server-entry",
  options: ThemePreviewWorkerOptions = {},
): string {
  const pin = options.pinRequestSnapshot === true;
  const pinImports = pin
    ? 'import { AsyncLocalStorage } from "node:async_hooks";\n'
    : "";
  const pinHelpers = pin
    ? `
// One snapshot per request (Astro): read once at the request's entry, and
// every content read made while it runs is answered from it, never from a
// newer one written mid-render or from another request's.
// One store for every evaluation of this module: the dev server evaluates it
// again after a full reload, and the newest evaluation's fetch (the global
// one) must find a snapshot pinned by a request still running through an
// earlier evaluation's entry.
const requestSnapshots = (globalThis[Symbol.for("morph.preview.requestSnapshots")] ??= new AsyncLocalStorage());
const runWithPinnedSnapshot = ${runWithPinnedSnapshot.toString()};
const pinnedSnapshotForRead = ${pinnedSnapshotForRead.toString()};
const previewServedContentTiming = ${previewServedContentTiming.toString()};
// The same pins by token, for reads the storage does not reach (a streamed
// body's pull() in workerd), held until the response's body is done.
const PREVIEW_PIN_HEADER = ${JSON.stringify(PREVIEW_PIN_HEADER)};
const pinnedRenders = (globalThis[Symbol.for("morph.preview.pinnedRenders")] ??= new Map());
const holdPinnedRender = ${holdPinnedRender.toString()};
const pinnedRenderForRead = ${pinnedRenderForRead.toString()};
const releasePinWithBody = ${releasePinWithBody.toString()};

// Through readSnapshot, so a request pins the newest snapshot this Worker
// has read: an import settling with an older module never becomes one, and
// a page loaded after the probe named a ticket renders at least that one.
// Pinned as it is, not copied: readSnapshot keeps a fresh copy of each file
// it accepts and never changes one it has kept, so the pinned value stays
// what the request entered with (one copy per request, not two).
async function loadSnapshot() {
  await readSnapshot();
  // Nothing readable kept: none is pinned, and every content read of the
  // request is refused as an unreadable live read is.
  return snapshot;
}
`
    : "";
  const contentRead = pin
    ? `    // Refused exactly as an unreadable live read is: no request pinned one
    // around it, or its entry read found nothing readable. Outside the
    // request's async context, the pin the read names by its token.
    let read = pinnedSnapshotForRead(requestSnapshots);
    if (read.refusal === "no-request-snapshot") {
      read = pinnedRenderForRead(pinnedRenders, request.headers.get(PREVIEW_PIN_HEADER));
    }
    if (read.refusal) {
      console.warn("[morph-preview] content read refused (" + read.refusal + ")");
      return new Response(JSON.stringify(${JSON.stringify(THEME_PREVIEW_CONTENT_UNREADABLE_BODY)}), {
        status: ${THEME_PREVIEW_CONTENT_UNREADABLE_STATUS},
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }
    // Answered from the pinned snapshot, synchronously: nothing can replace
    // it between. The Worker's own newest read, the one the probe names, is
    // put back after, so a request pinned to an older one never lowers it.
    const live = snapshot;
    snapshot = read.snapshot;
    let content = null;
    try {
      content = previewContentForQuery(url.searchParams);
    } catch {
      content = null;
    } finally {
      snapshot = live;
    }
    return new Response(
      JSON.stringify(content || ${JSON.stringify(THEME_PREVIEW_CONTENT_UNREADABLE_BODY)}),
      {
        status: content ? 200 : ${THEME_PREVIEW_CONTENT_UNREADABLE_STATUS},
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      },
    );
`
    : `    // A data file that is missing or not JSON fails its import, and a
    // snapshot without this path's entry resolves to null: either way the
    // read is refused, never answered with empty content.
    let content = null;
    try {
      await readSnapshot();
      content = previewContentForQuery(url.searchParams);
    } catch {
      content = null;
    }
    return new Response(
      JSON.stringify(content || ${JSON.stringify(THEME_PREVIEW_CONTENT_UNREADABLE_BODY)}),
      {
        status: content ? 200 : ${THEME_PREVIEW_CONTENT_UNREADABLE_STATUS},
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      },
    );
`;
  const siteD1 = options.siteD1Migrations === true;
  return `import startEntry from ${JSON.stringify(serverEntry)};
${pinImports}${siteD1 ? siteD1MigrationsWorkerSource() : ""}
const CONTENT_ORIGIN = ${JSON.stringify(THEME_PREVIEW_START_CONTENT_ORIGIN)};
const CONTENT_PATH = ${JSON.stringify(THEME_PREVIEW_CONTENT_PATH)};
const previewOutboundRefusal = ${previewOutboundRefusal.toString()};

// None until one is read: a path is never answered from a snapshot this
// Worker has not read (THEME_PREVIEW_CONTENT_UNREADABLE_BODY).
let snapshot = null;
${contentResolverSource()}${pinHelpers}

async function readSnapshot() {
  // The data file itself, the one the dev server's content endpoint reads
  // too, re-imported on each read: a newer snapshot written by a start or a
  // content sync is picked up by the module runner without a restart, and
  // the two readers never disagree about which one is current.
  //
  // Only a snapshot that passes \`isReadablePreviewSnapshot\` is ever kept,
  // so only such a snapshot sets the ticket later reads are ordered by. A
  // file that fails to import, or that is anything else (null, no default,
  // malformed under any ticket, or valid but with no ticket after one that
  // had one), drops what was kept: the file now says nothing readable, and
  // an earlier answer would be a stale one.
  let read;
  try {
    const module = await import("./${THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH}");
    read = module ? module.default : undefined;
  } catch (error) {
    snapshot = null;
    throw error;
  }
  if (!isReadablePreviewSnapshot(read)) {
    snapshot = null;
    return;
  }
  const ticket = snapshotTicket(read);
  if (ticket === 0 && snapshotTicket(snapshot) > 0) {
    snapshot = null;
    return;
  }
  // Nothing orders two imports: one started before a sync rewrote the file
  // can settle after one started later. Its older snapshot never replaces a
  // newer one; an equal ticket (the same content, restamped for the server
  // now running) or a higher one does.
  if (ticket < snapshotTicket(snapshot)) return;
  snapshot = JSON.parse(JSON.stringify(read));
}

function snapshotTicket(value) {
  const ticket = value && value.contentTicket;
  return Number.isSafeInteger(ticket) && ticket > 0 ? ticket : 0;
}

const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async function morphPreviewFetch(input, init) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === CONTENT_ORIGIN) {
    if (url.pathname !== CONTENT_PATH || request.method !== "GET") {
      return new Response("Not Found", { status: 404 });
    }
${contentRead}  }
  const refusal = previewOutboundRefusal(request.url);
  if (refusal) {
    console.warn("[morph-preview] outbound request refused (" + refusal + "): " + url.protocol + "//" + url.hostname);
    throw new TypeError("Live Preview refused an outbound request to " + url.hostname + " (" + refusal + ").");
  }
  return nativeFetch(request);
};

${
  options.clientPreloadHeader === true
    ? `const DIAG_SCRIPT =
  "<script>" + ${JSON.stringify(themePreviewDiagnosticScriptSource())} + "</script>";
const AFTER_DIAG_SCRIPTS =
${
  options.preloadBridge
    ? `  ${JSON.stringify(previewBridgePreloadLinks())} +
`
    : ""
}  '<script type="module" async src="/${THEME_PREVIEW_START_CLIENT_PATH}"></script>';
const HEAD_SCRIPTS = DIAG_SCRIPT + AFTER_DIAG_SCRIPTS;`
    : `const HEAD_SCRIPTS =
  "<script>" + ${JSON.stringify(themePreviewDiagnosticScriptSource())} + "</script>" +
${
  options.preloadBridge
    ? `  ${JSON.stringify(previewBridgePreloadLinks())} +
`
    : ""
}  '<script type="module" async src="/${THEME_PREVIEW_START_CLIENT_PATH}"></script>';`
}

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === ${JSON.stringify(START_PREVIEW_ADDRESS_PROBE_PATH)}) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD", "cache-control": "no-store" } });
      }
      // The ticket of the snapshot this Worker reads now, and which dev
      // server this Worker belongs to: what a content sync waits for before
      // the page may reload, from the server it wrote to and no other.
      let ticket = 0;
      let instance = "";
      try {
        await readSnapshot();
        // Only a snapshot every content read can be answered from is named:
        // a corrupt file that keeps its ticket must not confirm a sync.
        if (isReadablePreviewSnapshot(snapshot)) {
          ticket = snapshotTicket(snapshot);
          instance = typeof snapshot.previewInstance === "string" ? snapshot.previewInstance : "";
        }
      } catch {
        // Unreadable: the probe still answers, naming no snapshot.
      }
      // A body, never an empty 204; see PREVIEW_ADDRESS_PROBE_BODY.
      return new Response(request.method === "GET" ? ${JSON.stringify(PREVIEW_ADDRESS_PROBE_BODY)} : null, {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "content-type": "text/plain; charset=utf-8",
          ${JSON.stringify(START_PREVIEW_ID_HEADER)}: ${JSON.stringify(previewId)},
          ${JSON.stringify(PREVIEW_CONTENT_TICKET_HEADER)}: String(ticket),
          ${JSON.stringify(PREVIEW_INSTANCE_HEADER)}: instance,
        },
      });
    }
${siteD1 ? "    // Never throws: a failure is logged and the page is served.\n    await ensureSiteD1Migrations(env);\n" : ""}${options.routeEvidence === true ? ROUTE_EVIDENCE_BLOCK : ""}${pin ? pinnedPageBlock(options.stampServedContent !== false, options.clientPreloadHeader === true) : START_PAGE_BLOCK}  },
};
`;
}

/**
 * Source of the client module every Start Live Preview page loads.
 *
 * The bridge reads DOM the Theme renders and marks the page root. Run before
 * React hydrates the server's HTML, those marks would be differences between
 * the HTML and the first client render, and a navigation it issues before
 * Start's hydrate() has settled aborts that hydrate. So it waits for the
 * router Start created (the bridge navigates with it), for the document to
 * finish loading, for React to have hydrated <body> and for Start to say it
 * has hydrated ($_TSR), then two frames, and only then loads the content
 * module and the bridge.
 */
export function themePreviewStartClientSource(): string {
  return `import { documentPreviewIdentity, documentPreviewRuntimeChannel, parseEditorToPreviewWindowEvent } from "/src/morph/preview/preview-runtime.ts";

// Read before anything can navigate: Start uses browser history, and the
// first navigation drops the query the editor's channel is carried in.
documentPreviewRuntimeChannel();

// SSR can paint the editor's selectable sections before React has hydrated.
// Keep those early, authenticated edits in the existing content snapshot,
// without touching the SSR DOM. The bridge takes over after hydration.
const contentModule = import("/${THEME_PREVIEW_CONTENT_MODULE_PATH}");
let contentChangedBeforeBridge = false;

// Starter 32's client loader reads through a server function, which answers
// from the saved drafts only. Where its build says it runs in this preview
// (__MORPH_START_LIVE_PREVIEW__), it lays the edits this page received over
// that answer, read through this accessor: read-only, over the page's own
// preview content, and only in a framed page the editor's channel opened.
if (window.parent !== window && documentPreviewRuntimeChannel()) {
  void contentModule.then(({ livePreviewContentOverlay }) => {
    if (typeof livePreviewContentOverlay !== "function") return;
    Object.defineProperty(window, "__morphLivePreviewContent", {
      value: Object.freeze({
        overlay: (pathname, base) => livePreviewContentOverlay(pathname, base),
      }),
      configurable: false,
      enumerable: false,
      writable: false,
    });
  }, () => {}); // The awaited module below reports an import failure once.
}
const earlyPresentationQueue = (window.__morphEarlyPresentationQueue =
  window.__morphEarlyPresentationQueue || []);
const receiveEarlyContent = (event) => {
  const message = parseEditorToPreviewWindowEvent(event);
  if (message?.type !== "morph:storefront-preview-update-section-props") return;
  if (message.presentationToken) {
    for (const queued of earlyPresentationQueue) {
      if (queued.sectionId === message.sectionId && !queued.superseded) {
        queued.superseded = true;
      }
    }
    earlyPresentationQueue.push({
      sectionId: message.sectionId,
      enabled: message.enabled,
      presentationToken: message.presentationToken,
      superseded: false,
    });
  }
  void contentModule.then(({ updatePreviewContent }) => {
    updatePreviewContent(message.sectionId, message.props, message.enabled, message.resetKeys);
    contentChangedBeforeBridge = true;
  }, () => {}); // The awaited module below reports an import failure once.
};
window.addEventListener("message", receiveEarlyContent);

const HYDRATION_WAIT_LIMIT_MS = 30_000;
// One frame gets this long to arrive. A page that cannot paint gets none: the
// two frames below let React commit before the bridge reads the DOM, they are
// not there to hold the bridge until someone looks at the tab.
const FRAME_WAIT_LIMIT_MS = 250;

// Chrome stops animation frames in a background tab, so waiting for one there
// has no deadline of its own. A preview opened in a background tab (a reload,
// a link, an editor in another window) would never load its bridge.
function pageCannotPaint() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function nextFrame() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(undefined);
    };
    if (pageCannotPaint()) return finish();
    const timer =
      typeof setTimeout === "function"
        ? setTimeout(finish, FRAME_WAIT_LIMIT_MS)
        : null;
    requestAnimationFrame(() => {
      if (timer !== null && typeof clearTimeout === "function") {
        clearTimeout(timer);
      }
      finish();
    });
  });
}

// React has hydrated the document once <body> carries its fiber. The router
// alone does not say so: Start creates it, as __TSR_ROUTER__, before its own
// hydrate() has finished, and React renders the document only after that. In
// development React compares the server's <html> and <body> attributes with
// its own when it reaches each, so a bridge that marks <body> first is a
// hydration mismatch (loader-data-binding.spec.ts, the hidden plain section,
// CI run 46878180466). React puts the fiber on <body> when it completes it,
// after both comparisons, so from then on writing to either is no difference.
//
// "__reactFiber$<random>" is React's private property, not an API. Neither
// React 19 nor Start documents a "document hydrated" signal, and the one
// public way to get one, an effect in the committed document shell, would
// need code in the Theme. So the key is read, and its absence is never a
// reason to hang: after HYDRATION_WAIT_LIMIT_MS the bridge loads as it did
// before this wait existed, and says it did (the warning below). React DOM
// 19.2 sets the key in development and production alike, during the render
// and before the commit. A render React throws away after completing <body>
// leaves the key behind, and its retry would compare <body> again, after the
// bridge's marks. React only does that when an update interrupts the render
// between <body> and the root's commit; the two frames waited after the key
// leave that commit time to happen.
//
// ssr: false routes and an SPA shell: the root route's shell (<html>,
// <body>) is server-rendered in every Start mode and hydrated by React; a
// route without SSR renders its own subtree on the client, after the fiber
// is on <body>. The bridge may then load before that subtree exists. That is
// no mismatch: what the client renders there is created by the client, not
// compared with server HTML, and the bridge's only marks before an author
// acts are the ones on <html> and <body>, which React has already compared.
// The same holds for a Suspense boundary that hydrates after the shell: the
// bridge writes nothing inside it until the author selects something there.
function documentHydrated() {
  const body = document.body;
  if (!body) return false;
  return Object.keys(body).some((key) => key.startsWith("__reactFiber$"));
}

// Start's own hydration, as its bootstrap object $_TSR tells it. The router
// alone does not: the Router constructor names itself __TSR_ROUTER__ before
// Start's hydrate() has run, and a navigation issued in between (the bridge
// navigates for the editor) aborts that hydrate(): the page keeps the
// server's layout tree and renders a second one beside it (diag spec on
// diag/preview-dup-tree-race, 3 of 3 with the route's code slow).
// hydrateStart().finally(() => $_TSR.h()) sets $_TSR.hydrated once hydrate()
// has settled, however it ended; $_TSR is deleted once that and the end of
// the stream have both happened. "hydrated" is read rather than the deletion,
// so a stream that ends late (a held deferred value) or never says so adds
// no wait of its own. A document Start did not server-render has no $_TSR at
// all, and nothing to wait for.
function startHydration() {
  const tsr = window.$_TSR;
  if (typeof tsr === "undefined" || tsr === null) return "gone";
  return tsr.hydrated === true ? "hydrated" : "pending";
}

async function whenHydrated() {
  const started = performance.now();
  let timedOut = false;
  while (
    !window.__TSR_ROUTER__ ||
    // A held server stream keeps readyState at loading even after
    // Start and React have both hydrated the shell.
    (document.readyState !== "complete" && startHydration() !== "hydrated") ||
    !documentHydrated() ||
    startHydration() === "pending"
  ) {
    if (performance.now() - started > HYDRATION_WAIT_LIMIT_MS) {
      timedOut = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // The frames are only meaningful on a page that can paint them. A wait that
  // timed out, or a tab in the background, has nothing to commit first.
  if (!timedOut && !pageCannotPaint()) {
    await nextFrame();
    await nextFrame();
  }
  return {
    timedOut,
    router: Boolean(window.__TSR_ROUTER__),
    hydrated: documentHydrated(),
    tsr: startHydration(),
    readyState: document.readyState,
    waitedMs: Math.round(performance.now() - started),
  };
}

// One [preview-frame] line about this page's start, read beside the
// bridge's and the editor's lines by the document id's first 8 hex. Once per
// page load; no content, no session.
function traceFrameStart(text) {
  if (typeof console === "undefined" || typeof console.info !== "function") return;
  const doc =
    typeof documentPreviewIdentity === "function"
      ? String(documentPreviewIdentity()).slice(0, 8)
      : "none";
  console.info("[preview-frame] frame " + text + " doc=" + doc);
}

/** The same line, as a warning: something the author may see go wrong. */
function traceFrameWarning(text) {
  if (typeof console === "undefined" || typeof console.warn !== "function") return;
  const doc =
    typeof documentPreviewIdentity === "function"
      ? String(documentPreviewIdentity()).slice(0, 8)
      : "none";
  console.warn("[preview-frame] frame " + text + " doc=" + doc);
}

// The bridge navigates with the router the preview hands it. Start creates
// its own, so the name the bridge reads points at it.
Object.defineProperty(window, "__morphPreviewRouter", {
  configurable: true,
  get() {
    return window.__TSR_ROUTER__;
  },
});

// An import that fails stops this page before the bridge can tell the editor.
// No script element reports a failed import(), so name the module to the
// page's first script, which tells the editor now rather than after its load
// watchdog's silence. The failure itself is rethrown, unchanged.
function reportFailedImport(path) {
  return (error) => {
    window.dispatchEvent(
      new CustomEvent("${THEME_PREVIEW_MODULE_FAILED_EVENT}", { detail: { path } }),
    );
    throw error;
  };
}

const hydration = await whenHydrated();
traceFrameStart(
  "hydration " +
    (hydration.timedOut ? "timed-out" : "waited") +
    " router=" + (hydration.router ? "yes" : "no") +
    " react=" + (hydration.hydrated ? "yes" : "no") +
    " tsr=" + hydration.tsr +
    " readyState=" + hydration.readyState +
    " waitedMs=" + hydration.waitedMs +
    " earlyTokens=" + earlyPresentationQueue.length,
);
if (hydration.timedOut && !hydration.hydrated) {
  traceFrameWarning(
    "hydration not confirmed after " + HYDRATION_WAIT_LIMIT_MS +
      " ms (no React fiber on <body>): the bridge loads anyway, and if React" +
      " has yet to hydrate the document its marks on <html> and <body> will" +
      " be reported as a hydration mismatch",
  );
}
await contentModule.catch(reportFailedImport("/${THEME_PREVIEW_CONTENT_MODULE_PATH}"));
await import("/${THEME_PREVIEW_BRIDGE_PATH}").catch(reportFailedImport("/${THEME_PREVIEW_BRIDGE_PATH}"));
window.removeEventListener("message", receiveEarlyContent);
if (contentChangedBeforeBridge && window.__morphPreviewRouter) {
  await window.__morphPreviewRouter.invalidate({ sync: true });
}
await window.__morphFlushEarlyPresentation?.();
traceFrameStart(
  "bridge loaded contentBeforeBridge=" + (contentChangedBeforeBridge ? "yes" : "no"),
);
`;
}
