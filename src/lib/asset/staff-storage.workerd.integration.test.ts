// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";

/**
 * The production upload stream, unmodified, in workerd against a local R2:
 * the FixedLengthStream branch that the Node suite cannot reach.
 */
const PNG = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0];
const NOT_PNG = Array<number>(12).fill(0);
const SMALL = 1_000_000;

/** SHA-256 of `head` followed by zeros, `size` bytes in all. */
function digestOf(size: number, head = PNG) {
  const hash = createHash("sha256").update(new Uint8Array(head));
  for (let n = size - head.length; n > 0; n -= 65536)
    hash.update(new Uint8Array(Math.min(65536, n)));
  return hash.digest("hex");
}

let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "staff-r2-"));
  const entrypoint = join(dir, "entry.js");
  const source = join(process.cwd(), "src/lib/asset/staff-object-store.ts");
  writeFileSync(
    entrypoint,
    `
 import {uploadObject,InvalidAsset,DigestMismatch} from ${JSON.stringify(source)};
 // The header arrives one byte per chunk, then 64 KiB chunks of zeros.
 function body(sent,head,failAt){
 let offset=0;
 return new ReadableStream({
 pull(controller){
 if(failAt>=0&&offset>=failAt){controller.error(new Error("disconnected"));return}
 if(offset===sent){controller.close();return}
 const chunk=offset<head.length?Uint8Array.of(head[offset]):new Uint8Array(Math.min(65536,sent-offset));
 controller.enqueue(chunk);
 offset+=chunk.byteLength;
 }
 });
 }
 export default {
 async fetch(request,env){
 const q=new URL(request.url).searchParams;
 const generation=q.get("generation");
 let outcome;
 try{
 const object=await uploadObject(generation,body(Number(q.get("sent")),JSON.parse(q.get("head")),Number(q.get("failAt"))),Number(q.get("size")),"image/png",q.get("digest"));
 outcome="stored:"+object.size;
 }catch(error){
 outcome=error instanceof InvalidAsset?"invalid":error instanceof DigestMismatch?"digest":"error";
 }
 const stored=await env.R2_BUCKET.head("private/staff-assets/"+generation);
 return Response.json({outcome,stored:stored?stored.size:null});
 }
 };`,
  );
  worker = await unstable_startWorker({
    name: "staff-r2-test",
    entrypoint,
    compatibilityDate: "2025-09-02",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      R2_BUCKET: { type: "r2_bucket", bucket_name: "private-test" },
    },
    dev: {
      server: { port: 0 },
      inspector: false,
      logLevel: "warn",
      persist: join(dir, "state"),
    },
  });
  await worker.ready;
}, 120000);

afterAll(async () => {
  await worker?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

let attempt = 0;
async function upload(options: {
  size: number;
  sent?: number;
  head?: number[];
  digest?: string;
  failAt?: number;
}) {
  const head = options.head ?? PNG;
  const query = new URLSearchParams({
    generation: "generation-" + ++attempt,
    size: String(options.size),
    sent: String(options.sent ?? options.size),
    head: JSON.stringify(head),
    digest: options.digest ?? digestOf(options.sent ?? options.size, head),
    failAt: String(options.failAt ?? -1),
  });
  const res = await worker!.fetch("http://localhost/test?" + query);
  return (await res.json()) as { outcome: string; stored: number | null };
}

describe("the production upload stream in workerd", () => {
  it("streams a full 50 MB object to R2 with a fragmented header", async () => {
    const size = 50_000_000;
    expect(await upload({ size })).toEqual({
      outcome: "stored:" + size,
      stored: size,
    });
  }, 120000);

  // Each refusal is repeated: the stream's own verdict and R2's failure of the
  // aborted write settle in either order, and the answer may not depend on it.
  it.each([
    ["a body one byte over its declared length", { sent: SMALL + 1 }],
    ["a body one byte short of its declared length", { sent: SMALL - 1 }],
    ["a header that is not the declared type", { head: NOT_PNG }],
    [
      "a header that is not the declared type, with a wrong digest as well",
      { head: NOT_PNG, digest: "f".repeat(64) },
    ],
  ])(
    "refuses %s as an invalid file and stores nothing",
    async (_label, fault) => {
      for (let run = 0; run < 5; run++)
        expect(await upload({ size: SMALL, ...fault })).toEqual({
          outcome: "invalid",
          stored: null,
        });
    },
    120000,
  );

  it("reports a digest R2 does not confirm as a digest mismatch and stores nothing", async () => {
    for (let run = 0; run < 3; run++)
      expect(await upload({ size: SMALL, digest: "f".repeat(64) })).toEqual({
        outcome: "digest",
        stored: null,
      });
  }, 120000);

  it("aborts the R2 write when the request body fails mid-stream", async () => {
    for (let run = 0; run < 3; run++)
      expect(await upload({ size: SMALL, failAt: SMALL / 2 })).toEqual({
        outcome: "error",
        stored: null,
      });
  }, 120000);
});
