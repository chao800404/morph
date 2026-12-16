import { env } from "cloudflare:workers";
import { resolveThemePreviewSecret } from "../storefront/service/theme-build-preview-token";
import type { StaffPrincipal } from "../storefront/service/storefront-api";
import {
  staffStorageDal as dal,
  type StaffAsset,
} from "./dal/staff-storage.dal";
import {
  staffMime,
  uploadObject,
  deleteObject,
  deleteObjects,
  listObjects,
  readObject,
  reconcileCursor,
  DigestMismatch,
  InvalidAsset,
} from "./staff-object-store";

const missing = () => failure(404, "not_found");
const failure = (status: number, code: string) =>
  Response.json({ code, message: "Storage request failed." }, { status });
const describeAsset = ({ id, bytes, mime, version }: StaffAsset) => ({
  id,
  bytes,
  mime,
  version,
});
// The cleanup failure of one object that raises the alert. Raised on exactly
// that failure, not on each one after it.
const alertAfterFailures = 3;
async function clean(generation: string, now: number, abort = false) {
  const row = await dal.claim(generation, now, abort);
  if (!row) return;
  try {
    await deleteObject(generation);
  } catch {
    if ((await dal.settle(row, false)) === alertAfterFailures)
      console.error("[staff-storage] repeated cleanup failure", { id: row.id });
    return;
  }
  await dal.settle(row, true);
}

// One D1 statement binds at most 100 parameters, and one run reads one page.
const reconcilePage = 90;
/**
 * Removes objects no row accounts for: an R2 write that landed after its
 * attempt was cleaned up and released. One page of the private prefix a run,
 * resuming after the last key the previous run examined and starting over at
 * the end. Deleting is repeatable, and the position moves only after the
 * page's deletions succeeded, so an interrupted run repeats its page.
 */
export async function reconcileStaffObjects(limit = reconcilePage) {
  const after = await reconcileCursor.read();
  // Listed before D1 is asked: every object seen already had its row.
  const page = await listObjects(after, Math.min(limit, reconcilePage));
  const held = new Set(await dal.held(page.generations));
  const orphans = page.generations.filter((each) => !held.has(each));
  if (orphans.length > 0) await deleteObjects(orphans);
  const last = page.generations.at(-1);
  if (page.more && last) await reconcileCursor.write(last);
  else if (after) await reconcileCursor.clear();
  return { examined: page.generations.length, removed: orphans.length };
}
export async function sweepStaffStorage(now = Date.now()) {
  for (const row of await dal.due(now)) {
    try {
      await clean(row.generation, now);
    } catch {
      console.error("[staff-storage] cleanup unavailable");
    }
  }
  try {
    await reconcileStaffObjects();
  } catch {
    console.error("[staff-storage] reconcile unavailable");
  }
}

export async function reserveUpload(viewer: StaffPrincipal, request: Request) {
  const raw = request.headers.get("content-length");
  if (!raw) return failure(411, "length_required");
  if (!/^[1-9]\d*$/.test(raw)) return failure(400, "invalid_length");
  const bytes = Number(raw);
  if (bytes > 50_000_000) return failure(413, "too_large");
  const mime = request.headers.get("content-type") ?? "";
  if (
    !staffMime.includes(mime) ||
    request.headers.has("content-encoding") ||
    bytes < 12
  )
    return failure(415, "unsupported_type");
  const digest = request.headers.get("x-morph-sha256") ?? "";
  const uploadId = request.headers.get("x-morph-upload-id") ?? "";
  const body = request.body;
  if (
    !body ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !/^[a-zA-Z0-9_-]{1,96}$/.test(uploadId)
  )
    return failure(400, "invalid_upload");
  const file = { bytes, mime, digest, uploadId };
  let held = await dal.reserve(viewer, file, Date.now());
  if (held.kind === "expired") {
    // A dead attempt must not refuse its own retry until the next sweep.
    // Claim it as the sweeper would, by generation and only past its
    // deadline, then ask once more. If the object could not be removed the
    // row stays charged and the retry is told the upload is in progress.
    await clean(held.generation, Date.now());
    held = await dal.reserve(viewer, file, Date.now());
  }
  if (held.kind === "quota") return failure(429, "quota_unavailable");
  if (held.kind === "replay") return Response.json(describeAsset(held.row));
  // A different file under a used ID is refused for good; the same file
  // still being processed is worth asking about again.
  if (held.kind === "conflict") return failure(409, "upload_conflict");
  if (held.kind !== "reserved") return failure(409, "upload_in_progress");
  const { generation, id } = held;
  return async () => {
    try {
      const object = await uploadObject(generation, body, bytes, mime, digest);
      if (!object || object.size !== bytes) throw new InvalidAsset();
      const committed = await dal.commit(id, generation, Date.now());
      if (committed)
        return Response.json(describeAsset(committed), { status: 201 });
    } catch (error) {
      // An uncertain commit is not permission to delete. Claim only this
      // generation while still reserved. Otherwise a retry can read the result.
      await clean(generation, Date.now(), true);
      if (error instanceof InvalidAsset) return failure(415, "invalid_file");
      // Sending the same bytes again cannot succeed, so not a 503.
      if (error instanceof DigestMismatch)
        return failure(400, "digest_mismatch");
      return failure(503, "upload_failed");
    }
    // A lease expired while R2 was finishing. A late writer never touches the
    // replacement generation, even if the sweeper already removed this one.
    await deleteObject(generation);
    await clean(generation, Date.now(), true);
    return failure(409, "upload_expired");
  };
}

export async function listAssets(viewer: StaffPrincipal, request: Request) {
  const qs = new URL(request.url).searchParams;
  const cursor = qs.get("after") ?? "";
  if (cursor.length > 64) return failure(400, "invalid_cursor");
  const rows = await dal.list(viewer, cursor, qs.get("deleted") === "1");
  return Response.json({
    items: rows.slice(0, 50).map(describeAsset),
    next: rows.length > 50 ? rows[49]!.id : null,
  });
}

export function reserveChange(viewer: StaffPrincipal, request: Request) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id") ?? "";
  const restore = url.pathname.endsWith("/restore");
  const raw = url.searchParams.get("version");
  if (!id || !raw || !/^[1-9]\d{0,9}$/.test(raw))
    return failure(400, "invalid_asset");
  return async () =>
    (await dal.change(viewer, id, restore, Date.now(), Number(raw)))
      ? new Response(null, { status: 204 })
      : failure(409, "version_conflict");
}

const delivery = "/__morph/storage/file";
async function signature(row: StaffAsset, origin: string, expires: number) {
  const secret = resolveThemePreviewSecret(undefined, env);
  const enc = new TextEncoder();
  const material = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode("morph:storage:v1"),
      info: enc.encode("download"),
    },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  const bytes = enc.encode(
    JSON.stringify([
      "morph:storage:download:v1",
      origin,
      row.storefrontId,
      row.ownerId,
      row.id,
      row.version,
      expires,
    ]),
  );
  return { key, bytes };
}
export async function downloadUrl(viewer: StaffPrincipal, request: Request) {
  const url = new URL(request.url);
  const row = await dal.get(viewer, url.searchParams.get("id") ?? "");
  if (!row) return missing();
  const expires = Date.now() + 60000;
  const { key, bytes } = await signature(row, url.origin, expires);
  const sig = Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  return Response.json({
    url:
      delivery +
      "?" +
      new URLSearchParams({ id: row.id, expires: String(expires), sig }),
    expires,
  });
}
export async function signedFile(site: string, request: Request) {
  const url = new URL(request.url);
  const sig = url.searchParams.get("sig") ?? "",
    expires = Number(url.searchParams.get("expires"));
  if (
    !/^[a-f0-9]{64}$/.test(sig) ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now()
  )
    return missing();
  const row = await dal.signedCandidate(site, url.searchParams.get("id") ?? "");
  if (!row) return missing();
  const { key, bytes } = await signature(row, url.origin, expires);
  const raw = Uint8Array.from(sig.match(/../g)!, (part) => parseInt(part, 16));
  if (!(await crypto.subtle.verify("HMAC", key, raw, bytes))) return missing();
  const object = await readObject(row.generation);
  if (!object) return missing();
  return new Response(object.body, {
    headers: {
      "content-type": row.mime,
      "content-length": String(row.bytes),
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'none'; sandbox",
      "referrer-policy": "no-referrer",
    },
  });
}
