// Slice only the already-authorized representation. Keep the upstream
// integrity checks and stop reading once the requested interval ends.
export function mediaRange(
  request: Request,
  response: Response,
  size: number,
): Response {
  if (
    response.status !== 200 ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !/^(audio|video)\//i.test(response.headers.get("content-type") ?? "") ||
    response.headers.has("content-encoding")
  )
    return response;
  response.headers.set("accept-ranges", "bytes");
  const body = response.body;
  if (request.method !== "GET" || !body) return response;
  const validator = request.headers.get("if-range");
  if (
    validator !== null &&
    (!validator.startsWith('"') || validator !== response.headers.get("etag"))
  )
    return response;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get("range") ?? "");
  if (!match || (!match[1] && !match[2])) return response;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const last = match[1] && match[2] ? Number(match[2]) : Infinity;
  if (last < start) return response;
  const headers = new Headers(response.headers);
  if (start >= size) {
    void body.cancel().catch(() => {});
    headers.delete("content-length");
    headers.set("content-range", "bytes */" + size);
    return new Response(null, { status: 416, headers });
  }
  const end = Math.min(size - 1, last);
  const length = end - start + 1;
  headers.set("content-range", "bytes " + start + "-" + end + "/" + size);
  headers.set("content-length", String(length));
  const reader = body.getReader();
  let offset = 0;
  const sliced = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (offset <= end) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Media ended before the requested range");
        const base = offset;
        offset += value.byteLength;
        if (offset <= start) continue;
        controller.enqueue(
          value.subarray(Math.max(0, start - base), end - base + 1),
        );
        if (offset > end) {
          controller.close();
          void reader.cancel().catch(() => {});
        }
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  if (typeof FixedLengthStream !== "undefined") {
    const fixed = new FixedLengthStream(length);
    void sliced.pipeTo(fixed.writable).catch(() => {});
    return new Response(fixed.readable, { status: 206, headers });
  }
  return new Response(sliced, { status: 206, headers });
}
