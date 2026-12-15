// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";

it("streams a full 50 MB object to R2 through workerd with a fragmented header", async () => {
  const dir = mkdtempSync(join(tmpdir(), "staff-r2-"));
  const entrypoint = join(dir, "entry.js");
  const source = join(process.cwd(), "src/lib/asset/staff-object-store.ts");
  const header = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0];
  const size = 50_000_000;
  const hash = createHash("sha256").update(new Uint8Array(header));
  for (let n = size - header.length; n > 0; n -= 65536)
    hash.update(new Uint8Array(Math.min(65536, n)));
  writeFileSync(
    entrypoint,
    `
 import {uploadObject} from ${JSON.stringify(source)};
 export default {
 async fetch(request,env){
 const header=${JSON.stringify(header)};
 let offset=0;
 const body=new ReadableStream({
 pull(controller){
 if(offset===${size}){controller.close();return}
 const chunk=offset<header.length?Uint8Array.of(header[offset]):new Uint8Array(Math.min(65536,${size}-offset));
 controller.enqueue(chunk);
 offset+=chunk.byteLength;
 }
 });
 const object=await uploadObject("test-generation",body,${size},"image/png","${hash.digest("hex")}");
 return Response.json({size:object.size,stored:(await env.R2_BUCKET.head(object.key)).size});
 }
 };`,
  );
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  try {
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
    const res = await worker.fetch("http://localhost/test");
    expect(await res.json()).toEqual({ size, stored: size });
  } finally {
    await worker?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
