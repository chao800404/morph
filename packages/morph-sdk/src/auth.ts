import { MorphError } from "./errors";

async function request(action: "viewer" | "sign-out") {
  if (typeof window === "undefined")
    throw new MorphError("invalid_request", null);
  const response = await fetch("/__morph/api/v1/auth/" + action, {
    method: action === "viewer" ? "GET" : "POST",
    headers: { "X-Morph-Request": "1" },
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new MorphError("store_error", null, response.status);
  return response;
}

export const auth = {
  signInUrl(returnTo: string) {
    if (
      !returnTo.startsWith("/") ||
      returnTo.startsWith("//") ||
      returnTo.includes("\\")
    )
      throw new MorphError("invalid_path", null);
    return "/__morph/staff-auth/begin?return=" + encodeURIComponent(returnTo);
  },
  async getViewer(): Promise<{ id: string } | null> {
    const response = await request("viewer");
    if (!response) return null;
    const value: unknown = await response.json();
    if (
      !value ||
      typeof value !== "object" ||
      !("id" in value) ||
      typeof value.id !== "string"
    )
      throw new MorphError("invalid_response", null);
    return { id: value.id };
  },
  async signOut() {
    await request("sign-out");
  },
};
