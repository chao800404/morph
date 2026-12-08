/**
 * What the running Start server's own router says about a route delta
 * (handoff/2026-12-08/route-match-evidence-gate-design.md, as corrected by
 * codex-routematch-answer.md).
 *
 * A start that lays route files out under a running dev server answers ready
 * only once that server serves the new plan (`awaitRouteGate`). The page's
 * HTML cannot say so for every route: `ssr: false` and `ssr: "data-only"`
 * pages never carry their file's marker, an old splat's loader can answer 404
 * and then 200 on an unchanged tree, and a route that is still mounted can
 * answer 404 from its loader. The router can: whether it holds the route's
 * id, and which id it matches the page's path to.
 *
 * The answer has to come from the handler that serves pages. Start caches
 * its router module (`entriesPromise`, createStartHandler.ts), so a separate
 * import of the route tree can be newer than what pages are served from.
 * So the evidence is a Start server function, platform-owned and laid out
 * only in a Start Live Preview, that Start's own handler runs: it reads
 * `getRouterInstance()`, the request-scoped router of that handler, and
 * answers membership and the match for the ids and paths it was asked for.
 * No loader runs and nothing is rendered. It adds no route to the Theme's
 * tree and no request middleware.
 *
 * Guard: a token made per dev server, written outside the workspace Vite
 * serves, handed to the platform's two server modules only
 * (`previewRouteEvidenceTokenPluginSource`). The start's own probe reads it
 * inside the container; a browser never gets one.
 *
 * The token is never sent. Start runs a Theme's own request middleware
 * (`src/start.ts`) around every server function, this one included
 * (createStartHandler.ts, `executeMiddleware`): that code is given the
 * request and can answer in the function's place. So:
 *
 * - The probe proves it knows the token with a MAC (HMAC-SHA-256, keyed by
 *   the token) over a nonce of its own and what it asks
 *   (`previewRouteEvidenceMac`, purpose `ask`).
 * - The Worker entry, Morph's own code, checks that MAC before Start is
 *   entered (`previewRouteEvidenceHandOver`). A request that fails never
 *   reaches the Theme; one that passes carries the question, the nonce and
 *   that MAC, which let their holder ask this one question again and
 *   nothing else.
 * - The function checks it again (its URL can be called directly), and
 *   signs its answer: a MAC over the same nonce and the answer's very
 *   bytes, purpose `answer`. The probe, outside the Worker, takes only an
 *   answer whose MAC it can make itself. What a middleware was shown makes
 *   neither that MAC nor one for another nonce.
 *
 * What this covers, and what it does not. It covers the request path: code
 * that is handed the request and may answer it (a Theme's request
 * middleware) is shown no secret and cannot make an answer the probe takes.
 * It is not a boundary against Theme code as such. Theme server modules run
 * in the Worker's isolate beside the platform's, and code there can change
 * what the platform's modules call: wrap `crypto.subtle` and see the key
 * the MAC is made with, replace `Response`, or hand Start a router that
 * answers what it likes. The token module resolves for the platform's two
 * files only, and is loaded under an id made per config load that no Theme
 * source can name; that is containment within one isolate, nothing more.
 * The evidence is a readiness signal for the Theme's own preview: a Theme
 * that sets out to defeat it gets a preview that answers ready too early,
 * and nothing of anyone else's.
 */

/** Platform-owned module of a Start Live Preview holding the server function. */
export const THEME_PREVIEW_ROUTE_EVIDENCE_PATH =
  "__morph_preview_route_evidence.ts";

/**
 * Where the start's probe asks, on the container's loopback, under the
 * platform's reserved namespace. Only a request that carries a MAC is the
 * probe's; any other is the Theme's, as before.
 */
export const PREVIEW_ROUTE_EVIDENCE_PROBE_PATH = "/_morph/route-evidence";
/** The ids and paths asked for: URI-encoded JSON (`previewRouteEvidenceQuery`). */
export const PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER = "x-morph-route-evidence";
/** The probe's own nonce for one request: what its answer is signed for. */
export const PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER =
  "x-morph-route-evidence-nonce";
/**
 * On a request, the MAC of the nonce and the question; on an answer, of the
 * nonce and the answer's bytes (`previewRouteEvidenceMac`).
 */
export const PREVIEW_ROUTE_EVIDENCE_MAC_HEADER = "x-morph-route-evidence-mac";
/**
 * The most pairs one request may ask about (`previewRouteEvidenceQuery`
 * reads no more). A start with a larger delta asks in as many requests as
 * it takes (`ROUTE_GATE_PROBE_SCRIPT`).
 */
export const PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS = 32;
/** The module the server graph reads the dev server's token from. */
export const PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE =
  "virtual:morph-preview-route-evidence-token";

/** One thing asked of the router: does `path` match the route `routeId`. */
export type PreviewRouteEvidenceAsk = Readonly<{
  path: string;
  routeId: string;
}>;

/** The router's answer for one ask. */
export type PreviewRouteEvidenceItem = PreviewRouteEvidenceAsk &
  Readonly<{
    /** The router holds a route with this id. */
    inRouter: boolean;
    /** The id of the route the path matches, after Start's input rewrite. */
    matchedId: string | null;
    /** The match left part of the path over (`rawParams["**"]` is set). */
    fuzzy: boolean;
  }>;

/**
 * The file a dev server's token is kept in: under `/tmp`, outside every
 * workspace, so no dev server can be asked for it (Vite serves its root and
 * nothing above it), one file per workspace.
 */
export function previewRouteEvidenceTokenPath(hostWorkspaceRoot: string): string {
  return `/tmp/morph-preview-route-evidence/${encodeURIComponent(hostWorkspaceRoot)}.token`;
}

/**
 * Why a value is not the expected secret one, or null: there is none to
 * expect (nothing can be proven, so nothing is answered), or the given one
 * is not it. The whole value is compared whatever differs.
 *
 * Self-contained: embedded in the generated modules through `toString()`.
 */
export function previewRouteEvidenceRefusal(
  expected: unknown,
  given: string | null,
): string | null {
  if (typeof expected !== "string" || expected.length < 32) return "no-token";
  if (typeof given !== "string" || given.length !== expected.length) {
    return "token";
  }
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ given.charCodeAt(index);
  }
  return difference === 0 ? null : "token";
}

/**
 * The MAC only a holder of the dev server's token can make: HMAC-SHA-256,
 * keyed by the token, over what it is for (`ask`, a probe's question;
 * `answer`, the function's answer), the request's nonce and the text, as
 * lowercase hex. Null without a token, a nonce or a text: the nonce is 16 to
 * 128 characters of `A-Z a-z 0-9 _ -`, so it cannot run into the text.
 *
 * Web Crypto, which workerd, Node and the browser all have. The start's
 * probe makes the same with Node's `crypto` (`ROUTE_GATE_PROBE_SCRIPT`).
 *
 * Self-contained: embedded in the generated modules through `toString()`.
 */
export async function previewRouteEvidenceMac(
  token: unknown,
  purpose: "ask" | "answer",
  nonce: string | null,
  text: string | null,
): Promise<string | null> {
  if (
    typeof token !== "string" ||
    token.length < 32 ||
    typeof nonce !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) ||
    typeof text !== "string"
  ) {
    return null;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(purpose + "\n" + nonce + "\n" + text),
    ),
  );
  let hex = "";
  for (let index = 0; index < signature.length; index += 1) {
    hex += (signature[index]! < 16 ? "0" : "") + signature[index]!.toString(16);
  }
  return hex;
}

/**
 * The Worker entry's part: a probe is judged before Start is entered, and
 * handed to Start's own `fetch`, the entry every page goes through, at the
 * server function's own URL (`url`, which Start gives every server
 * function), with nothing of the incoming request but the question, the
 * nonce and their MAC. `Origin` is the request's own, as a same-origin
 * caller's is, for Start's CSRF check of server functions.
 *
 * - A probe whose MAC the token does not make is refused here (403): the
 *   Theme's request middleware, which Start runs first, never sees it.
 * - The token is in nothing Start is given.
 * - Start's answer is returned as it is. Whose it is, the probe judges, by
 *   the answer's own MAC: this code runs beside the Theme's and could not
 *   vouch for it any better.
 * - A function that names no URL of this origin, or cannot be imported,
 *   answers that there is no evidence.
 *
 * Self-contained: embedded in the generated Worker entry through
 * `toString()`, which hands it the two helpers above and the header names.
 */
export async function previewRouteEvidenceHandOver(input: {
  request: Request;
  token: unknown;
  headers: { query: string; nonce: string; mac: string };
  mac: (
    token: unknown,
    purpose: "ask" | "answer",
    nonce: string | null,
    text: string | null,
  ) => Promise<string | null>;
  refusal: (expected: unknown, given: string | null) => string | null;
  target: () => Promise<unknown>;
  start: (request: Request) => Promise<Response>;
}): Promise<Response> {
  const answer = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  const asked = input.request.headers.get(input.headers.query);
  const nonce = input.request.headers.get(input.headers.nonce);
  const given = input.request.headers.get(input.headers.mac);
  let expected: string | null = null;
  try {
    expected = await input.mac(input.token, "ask", nonce, asked);
  } catch {
    expected = null;
  }
  if (input.refusal(expected, given)) {
    return answer({ v: 1, refused: true }, 403);
  }
  try {
    const target = await input.target();
    if (
      typeof target === "string" &&
      target.startsWith("/") &&
      !target.startsWith("//")
    ) {
      const origin = new URL(input.request.url).origin;
      const headers = new Headers({ origin });
      headers.set(input.headers.query, asked!);
      headers.set(input.headers.nonce, nonce!);
      headers.set(input.headers.mac, given!);
      return await input.start(
        new Request(origin + target, { method: "GET", headers }),
      );
    }
  } catch {
    // Answered below: no evidence, which a start takes as none.
  }
  return answer({ v: 1, available: false }, 200);
}

/**
 * What a request asks for, or null for anything that does not read as at
 * most 32 pairs of a same-origin path and a route id.
 *
 * Self-contained: embedded in the generated module through `toString()`.
 */
export function previewRouteEvidenceQuery(
  raw: string | null,
): Array<{ path: string; routeId: string }> | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 65536) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 32) {
    return null;
  }
  const asked: Array<{ path: string; routeId: string }> = [];
  for (const entry of parsed as Array<{ path?: unknown; routeId?: unknown }>) {
    if (
      !entry ||
      typeof entry.path !== "string" ||
      typeof entry.routeId !== "string" ||
      !entry.path.startsWith("/") ||
      entry.path.startsWith("//") ||
      entry.path.length > 1024 ||
      entry.routeId.length === 0 ||
      entry.routeId.length > 1024
    ) {
      return null;
    }
    asked.push({ path: entry.path, routeId: entry.routeId });
  }
  return asked;
}

/**
 * The router's answer for each ask, and nothing else of the tree: whether it
 * holds the id, and the route the path matches. The path goes through the
 * router's own input rewrite first, as Start's handler does before it
 * matches (`executeRewriteInput` in `handleServerRoutes`), and is matched
 * with the router's own `getMatchedRoutes`, the call that handler makes.
 *
 * `available: false` for a router that is not the pinned one's shape: no
 * evidence is better than a guess.
 *
 * Self-contained: embedded in the generated module through `toString()`.
 */
export function previewRouteEvidence(
  router: {
    routesById?: unknown;
    rewrite?: { input?: (options: { url: URL }) => unknown } | null;
    getMatchedRoutes?: (pathname: string) => unknown;
  } | null,
  origin: string,
  asked: ReadonlyArray<{ path: string; routeId: string }>,
):
  | { v: 1; available: false }
  | {
      v: 1;
      available: true;
      items: Array<{
        path: string;
        routeId: string;
        inRouter: boolean;
        matchedId: string | null;
        fuzzy: boolean;
      }>;
    } {
  if (
    !router ||
    typeof router.getMatchedRoutes !== "function" ||
    !router.routesById ||
    typeof router.routesById !== "object"
  ) {
    return { v: 1, available: false };
  }
  const items = [];
  for (const ask of asked) {
    let url = new URL(ask.path, origin);
    const rewritten =
      router.rewrite && typeof router.rewrite.input === "function"
        ? router.rewrite.input({ url })
        : undefined;
    if (typeof rewritten === "string") url = new URL(rewritten);
    else if (rewritten instanceof URL) url = rewritten;
    const matched = router.getMatchedRoutes(url.pathname) as
      | [unknown, Record<string, unknown> | null, { id?: unknown } | undefined]
      | null;
    if (!Array.isArray(matched) || !matched[1] || typeof matched[1] !== "object") {
      return { v: 1, available: false };
    }
    const found = matched[2];
    items.push({
      path: ask.path,
      routeId: ask.routeId,
      inRouter: Object.prototype.hasOwnProperty.call(
        router.routesById,
        ask.routeId,
      ),
      matchedId: found && typeof found.id === "string" ? found.id : null,
      fuzzy: matched[1]["**"] !== undefined,
    });
  }
  return { v: 1, available: true, items };
}

/**
 * Source of the platform's evidence module, laid out beside the Worker entry
 * of a Start Live Preview. Start's compiler makes the export a server
 * function like any a Theme writes; the Worker entry hands a probe to it
 * through Start's own `fetch`, at the function's own URL.
 *
 * It judges the request itself too (its URL can be called without the
 * Worker's hand-over), and signs what it answers for the request's nonce:
 * see the guard above. A plain `Response`, which Start returns as it is to
 * a caller that is not its client RPC.
 */
export function themePreviewRouteEvidenceSource(): string {
  return `import { createServerFn, getRouterInstance } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import token from ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE)};

// Platform-owned (theme-preview-route-evidence.ts): what this dev server's
// own router says about the routes a start asks about. Never shipped.
const QUERY_HEADER = ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER)};
const NONCE_HEADER = ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER)};
const MAC_HEADER = ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)};
const previewRouteEvidenceRefusal = ${previewRouteEvidenceRefusal.toString()};
const previewRouteEvidenceMac = ${previewRouteEvidenceMac.toString()};
const previewRouteEvidenceQuery = ${previewRouteEvidenceQuery.toString()};
const previewRouteEvidence = ${previewRouteEvidence.toString()};

const answer = (body, status, mac) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(mac ? { [MAC_HEADER]: mac } : {}),
    },
  });

export const morphPreviewRouteEvidence = createServerFn({ method: "GET" }).handler(async () => {
  const request = getRequest();
  const raw = request.headers.get(QUERY_HEADER);
  const nonce = request.headers.get(NONCE_HEADER);
  // Refused before anything is read: to one who cannot make this server's
  // MAC of the question there is no answer, not even whether a route exists.
  const expected = await previewRouteEvidenceMac(token, "ask", nonce, raw).catch(() => null);
  if (previewRouteEvidenceRefusal(expected, request.headers.get(MAC_HEADER))) {
    return answer(JSON.stringify({ v: 1, refused: true }), 403);
  }
  const asked = previewRouteEvidenceQuery(raw);
  if (!asked) return answer(JSON.stringify({ v: 1, refused: true }), 400);
  let body;
  try {
    // The router of the handler this request runs in: the one pages are
    // served from, not a second import of the route tree.
    const router = await getRouterInstance();
    body = JSON.stringify(previewRouteEvidence(router, new URL(request.url).origin, asked));
  } catch {
    body = JSON.stringify({ v: 1, available: false });
  }
  // Signed for this request's nonce, over these very bytes: what the asker
  // tells this function's answer from anyone else's by.
  return answer(body, 200, await previewRouteEvidenceMac(token, "answer", nonce, body).catch(() => null));
});
`;
}

/**
 * Source of the generated Vite config's plugin that makes the dev server's
 * token and hands it to the platform's two server modules.
 *
 * - One token for the life of the Node process the dev server runs in, kept
 *   on that process's `globalThis` under a key of the token file's own.
 *   Vite loads this config again, in the same process, when it restarts its
 *   server in place, and can abandon that restart and keep the old server:
 *   a token made per config load would then be one the serving instance
 *   never had, every probe would fail, and a healthy server would be
 *   replaced. With one token per process the old server, the new one and
 *   the file always agree. A new process (a replaced dev server) makes its
 *   own.
 * - Written whole to `previewRouteEvidenceTokenPath` (owner-only, moved
 *   into place) when a dev server is configured, and only when the file is
 *   not already this token: a reload writes nothing. A token that could not
 *   be published is not handed out: the modules then refuse every request,
 *   and a start that finds no key file replaces the server.
 * - Resolved only for the platform's two modules at the workspace root:
 *   the evidence module (and Start's split of it) and the Worker entry,
 *   which judges a probe before Start is entered. Loaded with the token
 *   only in the server environment (`ssr`, the name the config gives the
 *   Cloudflare plugin). The browser's graph gets an empty one, so no URL of
 *   the dev server answers with the token.
 * - Loaded under an id made per config load, not the public name: Vite
 *   loads an id it is handed whoever the importer is, so the id is one no
 *   Theme source can write down.
 *
 * The config's own `fs` and `path` imports are what it uses.
 */
export function previewRouteEvidenceTokenPluginSource(
  hostWorkspaceRoot: string,
  workerPath = "__morph_preview_worker.ts",
): string {
  const root = hostWorkspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const at = (file: string) => `${root === "/" ? "" : root}/${file}`;
  return `(() => {
  const TOKEN_MODULE = ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE)};
  const RESOLVED = "\\0" + TOKEN_MODULE + ":" + globalThis.crypto.randomUUID();
  const IMPORTERS = ${JSON.stringify([at(THEME_PREVIEW_ROUTE_EVIDENCE_PATH), at(workerPath)])};
  const TOKEN_FILE = ${JSON.stringify(previewRouteEvidenceTokenPath(hostWorkspaceRoot))};
  const SLOT = Symbol.for("morph.preview.route-evidence-token:" + TOKEN_FILE);
  const held = () => {
    if (typeof globalThis[SLOT] !== "string") {
      globalThis[SLOT] = globalThis.crypto.randomUUID() + globalThis.crypto.randomUUID();
    }
    return globalThis[SLOT];
  };
  let published = false;
  return {
    name: "morph-preview-route-evidence-token",
    enforce: "pre",
    configureServer() {
      try {
        const token = held();
        let onDisk = null;
        try {
          onDisk = fs.readFileSync(TOKEN_FILE, "utf8");
        } catch {
          onDisk = null;
        }
        if (onDisk !== token) {
          fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
          fs.writeFileSync(TOKEN_FILE + ".next", token, { mode: 0o600 });
          fs.renameSync(TOKEN_FILE + ".next", TOKEN_FILE);
        }
        published = true;
      } catch {
        published = false;
      }
    },
    resolveId(source, importer) {
      if (source !== TOKEN_MODULE || typeof importer !== "string") return null;
      const file = importer.split("?")[0].replace(/\\\\/g, "/");
      return IMPORTERS.includes(file) ? RESOLVED : null;
    },
    load(id) {
      if (id !== RESOLVED) return null;
      const server = Boolean(this.environment) && this.environment.name === "ssr";
      return "export default " + JSON.stringify(server && published ? held() : "") + ";";
    },
  };
})()`;
}

/**
 * The evidence a probe brought back, or null for anything that is not an
 * answer to exactly what was asked, in order: a server without the module,
 * a refusal, another shape, an answer for other ids or paths.
 */
export function parsePreviewRouteEvidence(
  text: string | null,
  asked: readonly PreviewRouteEvidenceAsk[],
): PreviewRouteEvidenceItem[] | null {
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const answer = parsed as { v?: unknown; available?: unknown; items?: unknown };
  if (
    answer.v !== 1 ||
    answer.available !== true ||
    !Array.isArray(answer.items) ||
    answer.items.length !== asked.length
  ) {
    return null;
  }
  const items: PreviewRouteEvidenceItem[] = [];
  for (const [index, entry] of (
    answer.items as Array<Partial<Record<keyof PreviewRouteEvidenceItem, unknown>> | null>
  ).entries()) {
    const ask = asked[index]!;
    if (
      !entry ||
      typeof entry !== "object" ||
      entry.path !== ask.path ||
      entry.routeId !== ask.routeId ||
      typeof entry.inRouter !== "boolean" ||
      typeof entry.fuzzy !== "boolean" ||
      !(entry.matchedId === null || typeof entry.matchedId === "string")
    ) {
      return null;
    }
    items.push({
      path: ask.path,
      routeId: ask.routeId,
      inRouter: entry.inRouter,
      matchedId: entry.matchedId,
      fuzzy: entry.fuzzy,
    });
  }
  return items;
}

/**
 * Whether the router serves the plan for one file of a delta.
 *
 * - Added: the router holds the file's id, and the page's path matches that
 *   very id with nothing left over. The id, not "an exact match": the pinned
 *   matcher reports a splat's match of the path as exact too.
 * - Removed: the router no longer holds the id the file had, and the path no
 *   longer matches it. Another route serving the path is fine.
 */
export function routeEvidencePasses(
  kind: "added" | "removed",
  item: Pick<PreviewRouteEvidenceItem, "routeId" | "inRouter" | "matchedId" | "fuzzy">,
): boolean {
  return kind === "added"
    ? item.inRouter && item.matchedId === item.routeId && !item.fuzzy
    : !item.inRouter && item.matchedId !== item.routeId;
}
