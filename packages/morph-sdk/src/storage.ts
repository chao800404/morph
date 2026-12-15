import { MorphError } from "./errors";

export type StaffAsset = Readonly<{
  id: string;
  version: number;
  bytes: number;
  mime: string;
}>;
const base = "/__morph/api/v1/storage/";
function browser() {
  if (typeof window === "undefined")
    throw new MorphError("invalid_request", null);
}
async function send(
  path: string,
  method: string,
  body?: Blob,
  headers: Record<string, string> = {},
) {
  browser();
  const response = await fetch(base + path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { "X-Morph-Request": "1", ...headers },
    body,
  });
  if (!response.ok) throw new MorphError("store_error", null, response.status);
  return response;
}
function asset(value: unknown): StaffAsset {
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    "bytes" in value &&
    typeof value.bytes === "number" &&
    "version" in value &&
    typeof value.version === "number" &&
    "mime" in value &&
    typeof value.mime === "string"
  ) {
    const { id, version, bytes, mime } = value;
    return { id, version, bytes, mime };
  }
  throw new MorphError("invalid_response", null);
}
async function url(id: string) {
  const response = await send("url?id=" + encodeURIComponent(id), "GET");
  const data: unknown = await response.json();
  if (
    !data ||
    typeof data !== "object" ||
    !("url" in data) ||
    typeof data.url !== "string" ||
    !data.url.startsWith("/__morph/storage/file?")
  )
    throw new MorphError("invalid_response", null);
  return data.url;
}
export const storage = {
  uploadId: () => crypto.randomUUID(),
  async put(blob: Blob, uploadId: string) {
    browser();
    if (
      blob.size > 50_000_000 ||
      blob.size < 1 ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(uploadId)
    )
      throw new MorphError("invalid_request", null);
    const sha = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const digest = Array.from(new Uint8Array(sha), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const response = await send("put", "PUT", blob, {
      "Content-Type": blob.type,
      "X-Morph-Upload-Id": uploadId,
      "X-Morph-Sha256": digest,
    });
    return asset(await response.json());
  },
  async list({
    after = "",
    deleted = false,
  }: { after?: string; deleted?: boolean } = {}) {
    const res = await send(
      "list?" + new URLSearchParams({ after, deleted: deleted ? "1" : "0" }),
      "GET",
    );
    const value: unknown = await res.json();
    if (
      !value ||
      typeof value !== "object" ||
      !("items" in value) ||
      !Array.isArray(value.items) ||
      !("next" in value) ||
      !(value.next === null || typeof value.next === "string")
    )
      throw new MorphError("invalid_response", null);
    return { items: value.items.map(asset), next: value.next };
  },
  async delete(file: StaffAsset) {
    await send(
      "delete?" +
        new URLSearchParams({ id: file.id, version: String(file.version) }),
      "POST",
    );
  },
  async restore(file: StaffAsset) {
    await send(
      "restore?" +
        new URLSearchParams({ id: file.id, version: String(file.version) }),
      "POST",
    );
  },
  url,
  async get(id: string) {
    const response = await fetch(await url(id), {
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok)
      throw new MorphError("store_error", null, response.status);
    return response;
  },
};
