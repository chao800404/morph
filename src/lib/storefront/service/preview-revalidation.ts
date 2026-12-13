/**
 * The two request headers that let the instance answer a read with an empty
 * 304. A GET or HEAD reaches the instance without them, so it always answers
 * in full, and Core decides the 304 itself (`notModified` below).
 *
 * workerd pools the tunnels to the container and drops them after about 5 s
 * idle; when a fresh tunnel's first response has no body, the next request
 * on it is closed right after it is written ("Container port connection
 * closed unexpectedly"; cloudflare/workerd#7597, open on our workerd). The
 * probe of 2026-12-12 reproduced it every time a burst of conditional reads
 * followed more than 5 s idle, and never when the same burst was answered
 * 200. `If-Match`, `If-Unmodified-Since` and `If-Range` never produce an
 * empty answer and are not a cache shortcut, so they still reach the Theme,
 * including when a read also carries a range.
 */
export const REVALIDATION_HEADERS = ["if-none-match", "if-modified-since"];

export function isPreviewRead(request: Request): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

/** A quoted entity tag without its weak marker, for weak comparison. */
function opaqueTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
}

/**
 * Whether the browser's copy is still the instance's current answer, by the
 * request's conditions (RFC 9110 §13.1.2, §13.1.3 and §13.2.2): If-None-Match
 * by weak comparison, `*` or a list included; If-Modified-Since only when
 * there is no If-None-Match, and only against a valid Last-Modified.
 */
function notModified(request: Request, response: Response): boolean {
  if (!isPreviewRead(request) || response.status !== 200) return false;
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatch.trim() === "*") return true;
    const etag = response.headers.get("etag");
    if (!etag) return false;
    const current = opaqueTag(etag);
    // A comma inside a quoted opaque tag is part of the tag.
    const tags = ifNoneMatch.match(/(?:W\/)?"[^"]*"|[^,\s]+/g);
    return tags?.some((tag) => opaqueTag(tag) === current) ?? false;
  }
  const ifModifiedSince = request.headers.get("if-modified-since");
  const lastModified = response.headers.get("last-modified");
  if (ifModifiedSince === null || lastModified === null) return false;
  const since = Date.parse(ifModifiedSince);
  const modified = Date.parse(lastModified);
  return (
    Number.isFinite(since) && Number.isFinite(modified) && modified <= since
  );
}

/**
 * Headers of a 200 that describe its body, which a 304 has none of. The rest
 * (ETag, Cache-Control, Vary, Last-Modified, the Theme's own) update the
 * browser's stored copy, as the instance's own 304 would have.
 */
const BODY_HEADERS = [
  "content-type",
  "content-length",
  "content-encoding",
  "content-range",
  "transfer-encoding",
];

/** Return the original response for ordinary reads, upgrades and writes.
 * A HEAD may have representation headers even though it has no body. */
export function conditionalPreviewResponse(
  request: Request,
  response: Response,
): Response {
  if (response.status === 101) return response;
  const cached = notModified(request, response);
  if (
    !cached &&
    (response.body === null ||
      (request.method !== "HEAD" && ![204, 205, 304].includes(response.status)))
  )
    return response;
  // Do not wait for the other branch of a tee or a streaming producer.
  void response.body?.cancel().catch(() => {});
  if (!cached) return new Response(null, response);
  const headers = new Headers(response.headers);
  for (const name of BODY_HEADERS) headers.delete(name);
  return new Response(null, { status: 304, headers });
}
