import {
  type CloudflareBindings,
  createAuth,
  resolveAuthBaseURL,
} from "@/auth";
import { authorizeStaff } from "@/lib/storefront/service/staff-access";

export async function serveStaffAuthorization(
  request: Request,
  env: CloudflareBindings,
) {
  const app = new URL(resolveAuthBaseURL(env)).origin;
  if (new URL(request.url).origin !== app)
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  const identity = await createAuth(env, request.url).api.getSession({
    headers: request.headers,
  });
  return authorizeStaff(request, app, identity?.session ?? null);
}
