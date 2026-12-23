import {
  canonicalStorefrontPath,
  isServiceWorkerRequest,
} from "../storefront-path";

export const staffScopes = [
  "auth:viewer",
  "storage:read",
  "storage:write",
  "ai:invoke",
  "data:projects:read",
  "data:projects:write",
] as const;
type StaffScope = (typeof staffScopes)[number];
type Identity = {
  subject: string;
  storefrontId: string;
  credentialId: string;
  expiresAt: number;
};
export type StaffPrincipal = Readonly<
  Identity & { kind: "cookie"; scopes: readonly StaffScope[] }
>;
// Future external credentials have no resolver or accepted transport in v1.
export type TokenPrincipal = Readonly<
  Identity & {
    kind: "token";
    environment: string;
    scopes: readonly (
      | Exclude<StaffScope, "auth:viewer">
      | "content:read"
      | "content:write"
      | `collections:${string}:read`
    )[];
  }
>;
type Anonymous = {
  kind: "anonymous";
  storefrontId: string;
  subject: null;
  credentialId: null;
  expiresAt: null;
  scopes: readonly [];
};
type Audit = {
  storefrontId: string | null;
  origin: string | null;
  credentialId: string | null;
  method: string;
  route: string | null;
  status: number;
};
type Options = {
  storefrontId: string | null;
  preview?: boolean;
  verify?: (
    grant: string,
    storefrontId: string,
    host: string,
  ) => Promise<StaffPrincipal | null>;
  audit?: (event: Audit) => void | Promise<void>;
  reserve?: (principal: StaffPrincipal, scope: StaffScope) => Promise<boolean>;
};
type Endpoint = {
  path: `/__morph/api/v1/${string}`;
  method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH";
};
export type ApiRoute = Endpoint &
  (
    | {
        access: "public";
        method: "GET" | "HEAD";
        handle: (principal: Anonymous) => Promise<Response>;
      }
    | {
        access: "cookie:storage:write";
        method: "PUT" | "POST";
        reserve: (
          principal: StaffPrincipal,
          request: Request,
        ) => Promise<Response | (() => Promise<Response>)>;
      }
    | {
        access: `cookie:${StaffScope}`;
        handle: (
          principal: StaffPrincipal,
          request: Request,
        ) => Promise<Response>;
      }
  );
const storage = () => import("../../asset/staff-storage");
export const apiRoutes: readonly ApiRoute[] = [
  {
    path: "/__morph/api/v1/storage/put",
    method: "PUT",
    access: "cookie:storage:write",
    reserve: async (viewer, request) =>
      (await storage()).reserveUpload(viewer, request),
  },
  {
    path: "/__morph/api/v1/storage/delete",
    method: "POST",
    access: "cookie:storage:write",
    reserve: async (viewer, request) =>
      (await storage()).reserveChange(viewer, request),
  },
  {
    path: "/__morph/api/v1/storage/restore",
    method: "POST",
    access: "cookie:storage:write",
    reserve: async (viewer, request) =>
      (await storage()).reserveChange(viewer, request),
  },
  {
    path: "/__morph/api/v1/storage/list",
    method: "GET",
    access: "cookie:storage:read",
    handle: async (viewer, request) =>
      (await storage()).listAssets(viewer, request),
  },
  {
    path: "/__morph/api/v1/storage/url",
    method: "GET",
    access: "cookie:storage:read",
    handle: async (viewer, request) =>
      (await storage()).downloadUrl(viewer, request),
  },
  {
    path: "/__morph/api/v1/auth/viewer",
    method: "GET",
    access: "cookie:auth:viewer",
    async handle(viewer) {
      return Response.json({ id: viewer.subject });
    },
  },
];

function failure(status: number, code: string, message: string) {
  return Response.json({ code, message }, { status });
}

function sameOrigin(r: Request) {
  const h = r.headers;
  if (h.get("X-Morph-Request") !== "1") return false;
  const site = h.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  const origin = h.get("origin");
  return origin === null
    ? (r.method === "GET" || r.method === "HEAD") && site === "same-origin"
    : origin === new URL(r.url).origin;
}

// Never echo user-supplied paths, credentials or query strings into logs.
function auditOrigin(headers: Headers) {
  const value = headers.get("origin");
  if (value === null || value === "null") return value;
  try {
    const parsed = new URL(value);
    if (parsed.origin === value && value.length <= 512) return value;
  } catch {}
  return "invalid";
}

export function auditStaffAccess(
  request: Request,
  storefrontId: string,
  route: "staff.begin" | "staff.redeem" | "staff.page",
  status: number,
  credentialId: string | null,
) {
  const event: Audit = {
    storefrontId,
    credentialId,
    route,
    method: request.method,
    origin: auditOrigin(request.headers),
    status,
  };
  console.info("[storefront-api]", JSON.stringify(event));
}

export function grantCookie(r: Request) {
  const matches = (r.headers.get("cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith("__Host-morph-staff="));
  return matches.length === 1
    ? matches[0]!.slice("__Host-morph-staff=".length)
    : null;
}

// All Theme JS can exercise this grant. Neither a role nor an inbound header
// grants a permission. Only Core can supply the verifier and quota ledger.
export async function dispatchApi(
  request: Request,
  options: Options,
  routes: readonly ApiRoute[] = apiRoutes,
) {
  const { storefrontId } = options;
  const url = new URL(request.url);
  const method = request.method;
  let credentialId: string | null = null;
  let route: string | null = null;
  async function respond(): Promise<Response> {
    if (request.headers.has("authorization"))
      return failure(
        401,
        "unsupported_principal",
        "Authorization is not supported.",
      );
    if (isServiceWorkerRequest(request))
      return failure(
        403,
        "service_worker_denied",
        "Service workers are not allowed.",
      );
    if (options.preview)
      return failure(
        403,
        "preview_unavailable",
        "This works on the published site",
      );
    // A short-lived delivery signature is the sole credential on this
    // non-API path. Cookie presence cannot grant access to a private object.
    if (
      storefrontId &&
      method === "GET" &&
      url.pathname === "/__morph/storage/file"
    ) {
      route = url.pathname;
      return (await storage()).signedFile(storefrontId, request);
    }
    route = routes.find((r) => r.path === url.pathname)?.path ?? null;
    const target =
      routes.find((r) => r.method === method && r.path === url.pathname) ??
      (method === "HEAD"
        ? routes.find((r) => r.method === "GET" && r.path === url.pathname)
        : undefined);
    if (
      !target ||
      !storefrontId ||
      canonicalStorefrontPath(url.pathname) !== url.pathname
    )
      return failure(404, "not_found", "Not found.");
    route = target.path;
    if (target.access === "public") {
      if (method !== "GET" && method !== "HEAD")
        return failure(403, "forbidden", "Access denied.");
      return target.handle({
        kind: "anonymous",
        storefrontId,
        subject: null,
        credentialId: null,
        expiresAt: null,
        scopes: [],
      });
    }
    if (!sameOrigin(request))
      return failure(403, "origin_denied", "Same-origin request required.");
    const grant = grantCookie(request);
    const viewer =
      grant && options.verify
        ? await options.verify(grant, storefrontId, url.hostname)
        : null;
    if (
      !viewer ||
      viewer.kind !== "cookie" ||
      viewer.storefrontId !== storefrontId ||
      !(viewer.expiresAt > Date.now())
    )
      return failure(401, "unauthorized", "Sign in required.");
    credentialId = viewer.credentialId;
    const scope = staffScopes.find(
      (scope) => target.access === "cookie:" + scope,
    );
    if (!scope || !viewer.scopes.includes(scope))
      return failure(403, "forbidden", "Access denied.");
    if ("reserve" in target) {
      const reserved = await target.reserve(viewer, request);
      return typeof reserved === "function" ? reserved() : reserved;
    }
    if (method === "GET" || method === "HEAD") {
      if (scope !== "auth:viewer" && !scope.endsWith(":read"))
        return failure(403, "forbidden", "Read only.");
    } else if (!options.reserve || !(await options.reserve(viewer, scope))) {
      return failure(429, "quota_unavailable", "Quota unavailable.");
    }
    return target.handle(viewer, request);
  }
  let response = await respond().catch(() =>
    failure(500, "internal_error", "Request failed."),
  );
  const event = {
    storefrontId,
    credentialId,
    route,
    method,
    origin: auditOrigin(request.headers),
    status: response.status,
  };
  let auditTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    if (options.audit)
      await Promise.race([
        options.audit(event),
        new Promise<never>((_, reject) => {
          auditTimeout = setTimeout(
            () => reject(new Error("audit timeout")),
            1000,
          );
        }),
      ]);
    else if (event.route !== null || event.status !== 404)
      console.info("[storefront-api]", JSON.stringify(event));
  } catch {
    // A committed mutation cannot be rolled back by the audit sink.
    console.error("[storefront-api] audit failed", { route, method });
    if (method === "GET" || method === "HEAD")
      response = failure(500, "internal_error", "Request failed.");
  } finally {
    clearTimeout(auditTimeout);
  }
  const headers = new Headers(response.headers);
  for (const key of [...headers.keys()])
    if (
      key.startsWith("access-control-") ||
      key === "service-worker-allowed" ||
      key === "cdn-cache-control" ||
      key === "cloudflare-cdn-cache-control"
    )
      headers.delete(key);
  headers.set("cache-control", "private, no-store");
  headers.set("vary", "Cookie, Authorization");
  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    headers,
  });
}
