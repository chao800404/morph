import { sanitizeReturnPath } from "@/lib/auth/return-path";
import { staffAccessDal as dal } from "../dal/staff-access.dal";
import {
  canonicalStorefrontPath,
  isPlatformPath,
  isServiceWorkerRequest,
} from "../storefront-path";
import {
  createPreviewAccessSecret as secret,
  hashPreviewAccessSecret as hash,
} from "./preview-access/preview-access";
import { mayPreview } from "./build-preview/build-preview-capability";
import { normalizeStorefrontHostname } from "./storefront-hostname";
import {
  apiRoutes,
  auditStaffAccess,
  dispatchApi,
  staffScopes,
  type ApiRoute,
  type StaffPrincipal,
} from "./storefront-api";

const prefix = "/__morph/staff-auth/";
const staffCookie = "__Host-morph-staff";
const binderPrefix = "__Host-morph-staffb-";
const validSecret = /^[a-f0-9]{64}$/;
const privateHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  Vary: "Cookie, Authorization",
};
function refused(cookies: string[] = []) {
  const headers = new Headers(privateHeaders);
  for (const line of cookies) headers.append("Set-Cookie", line);
  return Response.json(
    { code: "exchange_invalid", message: "Sign-in failed." },
    { status: 403, headers },
  );
}
const refuse = () => refused();
const cookie = (name: string, value: string, seconds: number) =>
  name +
  "=" +
  value +
  "; Path=/; Max-Age=" +
  seconds +
  "; HttpOnly; Secure; SameSite=Lax";
function redirect(location: string, cookies: string[] = []) {
  const headers = new Headers({ ...privateHeaders, location });
  for (const line of cookies) headers.append("Set-Cookie", line);
  return new Response(null, { status: 303, headers });
}
function localPath(value: string | null) {
  const path = sanitizeReturnPath(value);
  if (!path || path.length > 1024) return null;
  const decoded = canonicalStorefrontPath(path.split(/[?#]/)[0]!);
  return decoded && !/^\/%(?:2f|5c)/i.test(path) && !isPlatformPath(decoded)
    ? path
    : null;
}
function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function eligible(row: { role: string | null; banned: boolean | null }) {
  return mayPreview({ role: row.role, banned: row.banned !== false });
}

type AdminSession = { id: string; userId: string; token: string };
export async function authorizeStaff(
  request: Request,
  app: string,
  session: AdminSession | null,
) {
  const url = new URL(request.url);
  const host = url.searchParams.get("host");
  const flow = url.searchParams.get("flow");
  const binderHash = url.searchParams.get("binder_hash");
  const returnPath = localPath(url.searchParams.get("return"));
  if (
    url.protocol !== "https:" ||
    url.origin !== app ||
    url.pathname !== "/staff-access/authorize" ||
    !host ||
    !validHost(host) ||
    host === url.hostname ||
    !flow ||
    !validSecret.test(flow) ||
    !binderHash ||
    !validSecret.test(binderHash) ||
    !returnPath ||
    request.headers.has("authorization") ||
    isServiceWorkerRequest(request)
  )
    return refuse();
  if (!session) {
    if (request.method !== "GET") return refuse();
    const login = new URL("/sign-in", app);
    login.searchParams.set("callbackURL", url.pathname + url.search);
    return redirect(login.href);
  }
  const now = Date.now();
  const binding = {
    sessionId: session.id,
    userId: session.userId,
    hostname: host,
  };
  const row = await dal.authority(binding, now);
  if (!row || !eligible(row)) return refuse();
  // A confirmation rendered for one session cannot approve a different
  // account or a different destination after a tab switches accounts.
  const proof = await hash(
    JSON.stringify([
      "staff-confirm",
      session.token,
      url.href,
      row.domainId,
      row.storefrontId,
    ]),
  );
  if (request.method === "GET") {
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Morph sign-in</title><h1>Sign in to ${escapeHtml(host)}</h1><p>You enter this site as an administrator of ${escapeHtml(row.name)}, for up to 4 hours. Within that access the site can read data and use paid features.</p><form method="post"><input type="hidden" name="proof" value="${proof}"><button>Sign in</button></form></html>`,
      {
        headers: {
          ...privateHeaders,
          // A no-referrer document submits its form with Origin: null.
          // Send the origin only to the same CMS, never to the storefront.
          "Referrer-Policy": "same-origin",
          "Content-Security-Policy":
            privateHeaders["Content-Security-Policy"] + " https://" + host,
          "content-type": "text/html; charset=utf-8",
        },
      },
    );
  }
  if (
    request.method !== "POST" ||
    request.headers.get("origin") !== app ||
    request.headers.get("content-type")?.split(";")[0] !==
      "application/x-www-form-urlencoded" ||
    (await request.formData()).get("proof") !== proof
  )
    return refuse();
  const code = secret();
  if (
    !(await dal.issue({
      ...binding,
      flow,
      binderHash,
      codeHash: await hash(code),
      storefrontId: row.storefrontId,
      domainId: row.domainId,
      expiresAt: now + 60000,
      returnPath,
    }))
  )
    return refuse();
  const redeem = new URL(prefix + "redeem", "https://" + host);
  redeem.search = new URLSearchParams({ flow, code }).toString();
  return redirect(redeem.href);
}
function validHost(host: string) {
  return !host.includes(":") && normalizeStorefrontHostname(host) === host;
}

async function redeem(
  request: Request,
  site: string,
  url: URL,
  credentialId: string,
) {
  // Every refusal below is the same 403 and clears only the binder of the
  // flow this request named, as a preview refusal does. A flow that is not
  // well-formed names no cookie.
  const named = url.searchParams.get("flow");
  const refuse = () =>
    refused(
      named && validSecret.test(named)
        ? [cookie(binderPrefix + named, "", 0)]
        : [],
    );
  const code = url.searchParams.get("code");
  if (!code || !validSecret.test(code)) return refuse();
  const now = Date.now();
  const exchange = await dal.consume(await hash(code), now);
  if (
    !exchange ||
    exchange.flow !== named ||
    exchange.hostname !== url.hostname ||
    exchange.storefrontId !== site
  )
    return refuse();
  const name = binderPrefix + exchange.flow;
  const matches = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith(name + "="));
  const binder = matches.length === 1 ? matches[0]!.slice(name.length + 1) : "";
  if (!validSecret.test(binder) || (await hash(binder)) !== exchange.binderHash)
    return refuse();
  const row = await dal.authority(exchange, now);
  if (
    !row ||
    !eligible(row) ||
    row.domainId !== exchange.domainId ||
    row.storefrontId !== site
  )
    return refuse();
  const expiresAt = Math.min(now + 4 * 3600000, row.sessionExpiry.getTime());
  const ttl = Math.floor((expiresAt - now) / 1000);
  const token = secret();
  if (
    ttl < 1 ||
    !(await dal.issueGrant({
      id: credentialId,
      flow: exchange.flow,
      tokenHash: await hash(token),
      sessionId: exchange.sessionId,
      expiresAt,
    }))
  )
    return refuse();
  return redirect(url.origin + exchange.returnPath, [
    cookie(name, "", 0),
    cookie(staffCookie, token, ttl),
  ]);
}

export async function verifyStaff(
  token: string,
  site: string,
  host: string,
): Promise<StaffPrincipal | null> {
  if (!validSecret.test(token)) return null;
  const row = await dal.verify(await hash(token), site, host, Date.now());
  if (!row || !eligible(row)) return null;
  return {
    kind: "cookie",
    subject: row.subject,
    storefrontId: site,
    scopes: staffScopes,
    credentialId: row.credentialId,
    expiresAt: Math.min(row.expiresAt, row.sessionExpiry.getTime()),
  };
}

const logout: ApiRoute = {
  path: "/__morph/api/v1/auth/sign-out",
  method: "POST",
  access: "cookie:auth:viewer",
  async handle(viewer) {
    await dal.signOut(viewer.credentialId);
    return new Response(null, {
      status: 204,
      headers: {
        "Set-Cookie": cookie(staffCookie, "", 0),
        "Clear-Site-Data": '"cache", "storage"',
      },
    });
  },
};
const routes = [...apiRoutes, logout];
export async function staffRequest(
  request: Request,
  site: string,
  app: string,
) {
  const url = new URL(request.url);
  if (
    !request.headers.has("authorization") &&
    !isServiceWorkerRequest(request) &&
    url.protocol === "https:" &&
    !url.port &&
    validHost(url.hostname) &&
    canonicalStorefrontPath(url.pathname) === url.pathname
  ) {
    if (request.method === "GET" && url.pathname === prefix + "begin") {
      const response = await begin(request, url, app);
      auditStaffAccess(request, site, "staff.begin", response.status, null);
      return response;
    }
    if (request.method === "GET" && url.pathname === prefix + "redeem") {
      const credentialId = crypto.randomUUID();
      const response = await redeem(request, site, url, credentialId);
      auditStaffAccess(
        request,
        site,
        "staff.redeem",
        response.status,
        response.status === 303 ? credentialId : null,
      );
      return response;
    }
  }
  return dispatchApi(
    request,
    {
      storefrontId: site,
      verify: url.protocol === "https:" && !url.port ? verifyStaff : undefined,
      reserve: async (_, scope) =>
        scope === "auth:viewer" && url.pathname === logout.path,
    },
    routes,
  );
}

async function begin(request: Request, url: URL, app: string) {
  if (
    request.headers.get("sec-fetch-mode") !== "navigate" ||
    request.headers.get("sec-fetch-dest") !== "document"
  )
    return refuse();
  const path = localPath(url.searchParams.get("return") ?? "/");
  if (!path || !app.startsWith("https://") || app === url.origin)
    return refuse();
  const pending = (request.headers.get("cookie") ?? "")
    .split(";")
    .filter((entry) => entry.trim().startsWith(binderPrefix));
  const stale = pending
    .map((entry) => entry.trim().split("=")[0]!)
    .filter((name) => validSecret.test(name.slice(binderPrefix.length)))
    .slice(0, Math.max(0, pending.length - 7));
  const flow = secret(),
    binder = secret();
  const location = new URL("/staff-access/authorize", app);
  location.search = new URLSearchParams({
    flow,
    host: url.hostname,
    binder_hash: await hash(binder),
    return: path,
  }).toString();
  return redirect(location.href, [
    ...stale.map((name) => cookie(name, "", 0)),
    cookie(binderPrefix + flow, binder, 120),
  ]);
}
