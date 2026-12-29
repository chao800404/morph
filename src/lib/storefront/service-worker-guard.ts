/** Where a module service worker imports the guard from. Core answers it. */
export const SERVICE_WORKER_GUARD_PATH = "/__morph/service-worker-guard.js";

/**
 * Runs before the site's own service worker code: its `fetch` listener is the
 * first, so nothing after it hears of a `/__morph` request, and the browser
 * sends it to the network as if there were no service worker. The route does
 * the same where a site answers requests with static routes. The path test is
 * `isPlatformPath`'s.
 *
 * It stops a site from answering or keeping staff sign-in and staff data by
 * accident. It is not the boundary: the site's pages share the origin, and
 * what they may read is decided by the staff grant.
 */
export const SERVICE_WORKER_GUARD_SOURCE =
  `(()=>{const o=self.location.origin,m=u=>{u=new URL(u);return u.origin===o&&/^[/\\\\]+__morph(?:[/\\\\?#]|$)/i.test(u.pathname.replace(/%(?:25)*([a-f0-9]{2})/gi,(_,h)=>String.fromCharCode(parseInt(h,16))))};` +
  `self.addEventListener("fetch",e=>{if(m(e.request.url))e.stopImmediatePropagation()});` +
  `self.addEventListener("install",e=>{if(e.addRoutes)e.waitUntil(Promise.resolve().then(()=>e.addRoutes({condition:{urlPattern:o+"/__morph/*"},source:"network"})).catch(()=>{}))})})();`;

const STRICT = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(["'])use strict\1/;
const MAX_PARSED = 4 * 1024 * 1024;

/** Only a parser can tell: `import` in a classic script does not run at all. */
async function isModule(source: string): Promise<boolean> {
  if (source.length > MAX_PARSED || !/\b(?:import|export)\b/.test(source))
    return false;
  try {
    const { parse } = await import("@babel/parser");
    return (
      parse(source, { sourceType: "unambiguous" }).program.sourceType ===
      "module"
    );
  } catch {
    return false;
  }
}

/** The service worker script with the guard ahead of everything in it. */
export async function guardServiceWorkerSource(source: string): Promise<string> {
  // A module's imports run before its own first line.
  if (await isModule(source))
    return `import ${JSON.stringify(SERVICE_WORKER_GUARD_PATH)};${source}`;
  return `${STRICT.test(source) ? '"use strict";' : ""}${SERVICE_WORKER_GUARD_SOURCE}${source}`;
}

const headers = {
  "Content-Type": "text/javascript; charset=utf-8",
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
};

export const serviceWorkerGuardResponse = () =>
  new Response(SERVICE_WORKER_GUARD_SOURCE, { headers });

// A browser asks for the script again on navigations; the answer changes only
// with the release.
const guarded = new Map<string, Promise<string>>();

/** The site's answer to a service worker script request, guarded. */
export async function guardServiceWorker(response: Response): Promise<Response> {
  const source = await response.text();
  let result = guarded.get(source);
  if (!result) {
    result = guardServiceWorkerSource(source);
    if (guarded.size >= 8) guarded.delete(guarded.keys().next().value!);
    guarded.set(source, result);
  }
  const answer = new Headers(response.headers);
  // They describe the bytes the site sent, not these.
  for (const name of ["etag", "last-modified", "content-length", "content-encoding"])
    answer.delete(name);
  for (const [name, value] of Object.entries(headers))
    if (name !== "Content-Type") answer.set(name, value);
  return new Response(await result, { status: response.status, headers: answer });
}

export const isScriptResponse = (response: Response) =>
  response.status === 200 &&
  /\b(?:java|ecma)script\b/i.test(response.headers.get("content-type") ?? "");
