// @vitest-environment node
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import {
  dispatchApi,
  type StaffPrincipal,
} from "../storefront/service/storefront-api";
import {
  authorizeStaff,
  staffRequest,
} from "../storefront/service/staff-access";
let bucket: R2Bucket;
let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let dir = "";
let d1: D1Database;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "staff-storage-"));
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "staff-storage-test",
      compatibility_date: "2025-09-02",
      r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "staff-storage" }],
      d1_databases: [
        {
          binding: "DATABASE",
          database_name: "test",
          database_id: "00000000-0000-0000-0000-000000000000",
        },
      ],
    }),
  );
  proxy = await getPlatformProxy({
    configPath: join(dir, "wrangler.json"),
    persist: { path: join(dir, "state") },
  });
  d1 = (proxy.env as { DATABASE: D1Database }).DATABASE;
  const migrations = join(process.cwd(), "drizzle");
  for (const file of readdirSync(migrations)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(join(migrations, file), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) await d1.prepare(statement.trim()).run();
    }
  }
  // What the application's code reads through getDb().
  (env as unknown as { DATABASE: D1Database }).DATABASE = d1;
  bucket = (proxy.env as { R2_BUCKET: R2Bucket }).R2_BUCKET; // Node's proxy loses the stream length before workerd sees it. Bridge only
  // these tiny fixtures. The workerd suite tests the production stream unmodified.
  Object.assign(env, {
    R2_BUCKET: {
      async put(key: string, body: ReadableStream, options: R2PutOptions) {
        const data = await new Response(body).arrayBuffer();
        expect(data.byteLength).toBeLessThanOrEqual(100);
        return bucket.put(key, data, options);
      },
      get: (key: string) => bucket.get(key),
      delete: (key: string) => bucket.delete(key),
    },
    BETTER_AUTH_SECRET: "fixture-storage-signing-secret-00000000",
  });
}, 120_000);

afterAll(async () => {
  await proxy?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const count = async (query: string, ...values: unknown[]) =>
  (await d1
    .prepare(query)
    .bind(...values)
    .first<{ n: number }>())!.n;

const origin = "https://files.example.test";
const endpoint = origin + "/__morph/api/v1/storage/";
const png = new Uint8Array([
  137,
  80,
  78,
  71,
  13,
  10,
  26,
  10,
  ...Array(24).fill(0),
]);
const digest = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
function call(site: string, request: Request, owner = "user-a") {
  const viewer: StaffPrincipal = {
    kind: "cookie",
    subject: owner,
    storefrontId: site,
    credentialId: "fixture",
    expiresAt: Date.now() + 60000,
    scopes: ["storage:read", "storage:write"],
  };
  return dispatchApi(request, {
    storefrontId: site,
    verify: async () => viewer,
    audit: vi.fn(),
  });
}
const headers = {
  cookie: "__Host-morph-staff=fixture",
  origin,
  "X-Morph-Request": "1",
};
function put(
  site: string,
  id: string,
  bytes = png,
  extra: Record<string, string> = {},
) {
  return call(
    site,
    new Request(endpoint + "put", {
      method: "PUT",
      headers: {
        ...headers,
        "content-type": "image/png",
        "content-length": String(bytes.length),
        "x-morph-upload-id": id,
        "x-morph-sha256": digest(bytes),
        ...extra,
      },
      body: bytes,
    }),
  );
}
async function usage(site: string) {
  return count(
    "SELECT coalesce(sum(bytes),0) AS n FROM storefront_asset_uploads WHERE storefront_id=? AND state NOT IN ('released','purged')",
    site,
  );
}
async function limit(site: string, bytes: number) {
  await d1
    .prepare(
      "INSERT INTO storefront_storage_limits (storefront_id,capacity,file_limit) VALUES (?,?,?)",
    )
    .bind(site, bytes, 100)
    .run();
}
function action(
  site: string,
  name: string,
  id: string,
  method = "POST",
  owner = "user-a",
  version = 1,
) {
  return call(
    site,
    new Request(endpoint + name + "?id=" + id + "&version=" + version, { method, headers }),
    owner,
  );
}
describe("staff storage with D1 and R2", () => {
  it("reserves before writing and refuses exactly one upload when one byte short", async () => {
    const site = "race";
    await limit(site, 63);
    const responses = await Promise.all([
      put(site, "upload-a"),
      put(site, "upload-b"),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 429]);
    expect(await usage(site)).toBe(32);
  });
  it("commits once at the limit despite simultaneous requests and two retries", async () => {
    const site = "retry";
    await limit(site, 32);
    const responses = await Promise.all([
      put(site, "upload-id"),
      put(site, "upload-id"),
      put(site, "upload-id"),
    ]);
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const first = await responses.find((r) => r.status === 201)!.json();
    for (let i = 0; i < 2; i++) {
      const retry = await put(site, "upload-id");
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(first);
    }
    expect(await usage(site)).toBe(32);
    expect(
      (await put(site, "upload-id", new Uint8Array([...png, 1]))).status,
    ).toBe(409);
    expect(
      await count(
        "SELECT count(*) AS n FROM storefront_asset_uploads WHERE storefront_id=?",
        site,
      ),
    ).toBe(1);
  });
  it("requires a valid length and matching file type and releases failed writes", async () => {
    const site = "bad";
    expect((await put(site, "bad-file", new Uint8Array(32))).status).toBe(415);
    expect(
      (await put(site, "bad-file", png, { "content-length": "50000001" }))
        .status,
    ).toBe(413);
    expect(
      (await put(site, "bad-file", png, { "content-length": "33" })).ok,
    ).toBe(false);
    expect(
      (await put(site, "bad-file", png, { "x-morph-sha256": "f".repeat(64) }))
        .ok,
    ).toBe(false);
    expect(await usage(site)).toBe(0);
  });
  it("undoes an R2 success if the D1 commit aborts and lets the same ID retry", async () => {
    await d1
      .prepare(
        "CREATE TRIGGER storage_failure BEFORE UPDATE ON storefront_asset_uploads WHEN NEW.storefront_id='fault' AND NEW.state='ready' BEGIN SELECT RAISE(ABORT,'injected failure'); END",
      )
      .run();
    try {
      const before = (await bucket.list()).objects.length;
      expect((await put("fault", "fault-id")).status).toBe(503);
      expect(await usage("fault")).toBe(0);
      expect((await bucket.list()).objects.length).toBe(before);
    } finally {
      await d1.prepare("DROP TRIGGER storage_failure").run();
    }
    expect((await put("fault", "fault-id")).status).toBe(201);
  });
  it("isolates private URLs and charges through retention and physical deletion", async () => {
    const site = "restore";
    await limit(site, 32);
    const created = await put(site, "object-x");
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect((await action(site, "url", id, "GET", "other")).status).toBe(404);
    expect((await action("other", "url", id, "GET")).status).toBe(404);
    const { url } = (await (await action(site, "url", id, "GET")).json()) as {
      url: string;
    };
    const download = () =>
      dispatchApi(new Request(new URL(url, origin)), {
        storefrontId: site,
        audit: vi.fn(),
      });
    expect(new Uint8Array(await (await download()).arrayBuffer())).toEqual(png);
    expect((await action(site, "delete", id)).status).toBe(204);
    expect((await download()).status).toBe(404);
    expect(await usage(site)).toBe(32);
    expect((await put(site, "object-y")).status).toBe(429);
    expect((await action(site, "restore", id)).status).toBe(409);
    expect((await action(site, "restore", id, "POST", "user-a", 2)).status).toBe(204);
    expect((await download()).status).toBe(404);
    expect((await action(site, "delete", id)).status).toBe(409);
    expect((await action(site, "delete", id, "POST", "user-a", 3)).status).toBe(204);
    const { sweepStaffStorage } = await import("./staff-storage");
    await sweepStaffStorage(Date.now() + 29 * 86400000);
    expect(await usage(site)).toBe(32);
    await Promise.all([
      sweepStaffStorage(Date.now() + 31 * 86400000),
      sweepStaffStorage(Date.now() + 31 * 86400000),
    ]);
    expect(await usage(site)).toBe(0);
    expect((await action(site, "restore", id, "POST", "user-a", 4)).status).toBe(409);
  });
});

describe("cleanup and retry fencing on D1", () => {
  it("handles an interrupted request stream and a retry with the same ID", async () => {
    const site = "disconnect";
    const req = new Request(endpoint + "put", {
      method: "PUT",
      headers: {
        ...headers,
        "content-type": "image/png",
        "content-length": "32",
        "x-morph-upload-id": "drop",
        "x-morph-sha256": digest(png),
      },
      body: new ReadableStream({
        start(c) {
          c.enqueue(png.slice(0, 16));
        },
        pull(c) {
          c.error(new Error("disconnected"));
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await call(site, req)).status).toBe(503);
    expect(await usage(site)).toBe(0);
    expect((await put(site, "drop")).status).toBe(201);
    expect(await usage(site)).toBe(32);
  });
  it("accepts two concurrent uploads at exactly the limit", async () => {
    const site = "exact";
    await limit(site, 64);
    expect(
      (await Promise.all([put(site, "exact-a"), put(site, "exact-b")])).map(
        (r) => r.status,
      ),
    ).toEqual([201, 201]);
    expect(await usage(site)).toBe(64);
  });
  it("reclaims an abandoned lease and fences a late commit and refund after a retry", async () => {
    const { staffStorageDal: dal } = await import("./dal/staff-storage.dal");
    const { sweepStaffStorage } = await import("./staff-storage");
    const owner = { storefrontId: "abandon", subject: "user-a" };
    const input = {
      bytes: 32,
      uploadId: "again",
      mime: "image/png",
      digest: digest(png),
    };
    const now = Date.now();
    const old = await dal.reserve(owner, input, now);
    if (old.kind !== "reserved") throw Error("reservation failed");
    const claims = await Promise.all([
      dal.claim(old.generation, now + 910000),
      dal.claim(old.generation, now + 910000),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await usage(owner.storefrontId)).toBe(32);
    await sweepStaffStorage(now + 1300000);
    expect(await usage(owner.storefrontId)).toBe(0);
    const retry = await dal.reserve(owner, input, now + 1300001);
    if (retry.kind !== "reserved") throw Error("retry failed");
    expect(retry.generation).not.toBe(old.generation);
    expect(
      await dal.commit(old.id, old.generation, now + 1300010),
    ).toBeUndefined();
    await dal.settle(claims.find(Boolean)!, true);
    expect(await usage(owner.storefrontId)).toBe(32);
    expect(
      await dal.commit(retry.id, retry.generation, now + 1300010),
    ).toBeTruthy();
  });
  it("does not refund on R2 deletion failure and signals repeated cleanup failures", async () => {
    const site = "cleanup";
    const { sweepStaffStorage } = await import("./staff-storage");
    const { id } = (await (await put(site, "delete-me")).json()) as {
      id: string;
    };
    expect((await action(site, "delete", id)).status).toBe(204);
    const when = Date.now() + 31 * 86400000;
    const fail = vi
      .spyOn(env.R2_BUCKET, "delete")
      .mockRejectedValue(new Error("offline"));
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let attempt = 0; attempt < 3; attempt++)
        await sweepStaffStorage(when + attempt * 360000);
      expect(alert).toHaveBeenCalledWith(
        "[staff-storage] repeated cleanup failure",
        { id },
      );
      expect(await usage(site)).toBe(32);
    } finally {
      fail.mockRestore();
      alert.mockRestore();
    }
    await sweepStaffStorage(when + 4 * 360000);
    expect(await usage(site)).toBe(0);
  });
  it("does not remove an object when the commit succeeded but its reply was lost", async () => {
    const { staffStorageDal: dal } = await import("./dal/staff-storage.dal");
    const commit = dal.commit.bind(dal);
    const lost = vi
      .spyOn(dal, "commit")
      .mockImplementationOnce(async (...args) => {
        await commit(...args);
        throw Error("reply lost");
      });
    try {
      expect((await put("uncertain", "same-id")).status).toBe(503);
      const retry = await put("uncertain", "same-id");
      expect(retry.status).toBe(200);
      const { id } = (await retry.json()) as { id: string };
      const { url } = (await (
        await action("uncertain", "url", id, "GET")
      ).json()) as { url: string };
      const read = await dispatchApi(new Request(new URL(url, origin)), {
        storefrontId: "uncertain",
        audit: vi.fn(),
      });
      expect(await read.arrayBuffer()).toEqual(png.buffer);
      expect(await usage("uncertain")).toBe(32);
    } finally {
      lost.mockRestore();
    }
  });
});

it("refuses missing versions and does not issue private URLs to another tenant",async()=>{
 const site="versions";
 const {id}=await (await put(site,"v1")).json() as {id:string};
 const res=await call(site,new Request(endpoint+"delete?id="+id,{method:"POST",headers}));
 expect(res.status).toBe(400);
 const {url}=await (await action(site,"url",id,"GET")).json() as {url:string};
 for(const [siteId,host] of [["different",origin],[site,"https://another.example.test"]] as const){
 const wrong=await dispatchApi(new Request(new URL(url,host)),{storefrontId:siteId,audit:vi.fn()});
 expect(wrong.status).toBe(404);
 }
 const list=await (await call(site,new Request(endpoint+"list",{headers}))).json();
 expect(list).toEqual({items:[{id,version:1,bytes:32,mime:"image/png"}],next:null});
 const original=Date.now();
 const clock=vi.spyOn(Date,"now").mockReturnValue(original+61000);
 try{
 expect((await dispatchApi(new Request(new URL(url,origin)),{storefrontId:site,audit:vi.fn()})).status).toBe(404);
 }finally{clock.mockRestore()}
});

it("denies uploads before storage on missing length, missing scope or preview",async()=>{
 const source=()=>new Request(endpoint+"put",{method:"PUT",headers,body:png});
 expect((await call("none",source())).status).toBe(411);
 const audit=vi.fn();
 expect((await dispatchApi(source(),{storefrontId:"none",audit})).status).toBe(401);
 expect((await dispatchApi(source(),{storefrontId:"none",audit,preview:true})).status).toBe(403);
 expect((await dispatchApi(source(),{storefrontId:"none",audit,verify:async()=>({kind:"cookie",credentialId:"fixture",storefrontId:"none",subject:"x",expiresAt:Date.now()+60000,scopes:["storage:read"]})})).status).toBe(403);
 expect(await usage("none")).toBe(0);
});

describe("staff storage with real PR-2 staff sign-in on D1", () => {
  const app = "https://admin.example.test";
  const host = "member-files.example.test";
  const staffOrigin = "https://" + host;
  const staffEndpoint = staffOrigin + "/__morph/api/v1/storage/";
  const site = "staff-signed-site";
  const session = {
    id: "storage-staff-session",
    userId: "storage-staff-admin",
    token: "storage-staff-session-token",
  };
  const send = (request: Request) => staffRequest(request, site, app);

  beforeAll(async () => {
    const now = Date.now();
    const iso = new Date(now).toISOString();
    await d1.batch([
      d1
        .prepare(
          "INSERT INTO users (id,name,email,role,updated_at) VALUES (?,?,?,'admin',?)",
        )
        .bind(session.userId, "Storage Admin", "storage-admin@example.test", now),
      d1
        .prepare(
          "INSERT INTO sessions (id,user_id,token,expires_at,updated_at) VALUES (?,?,?,?,?)",
        )
        .bind(session.id, session.userId, session.token, now + 86400000, now),
      d1
        .prepare(
          "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES (?,'storage-channel','Storage Site','published',?,?)",
        )
        .bind(site, iso, iso),
      d1
        .prepare(
          "INSERT INTO storefront_domains (id,storefront_id,hostname,status,created_at,updated_at) VALUES ('storage-domain',?,?,'active',?,?)",
        )
        .bind(site, host, iso, iso),
    ]);
  });

  async function signIn(): Promise<string> {
    const begin = await send(
      new Request(staffOrigin + "/__morph/staff-auth/begin?return=/member", {
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      }),
    );
    expect(begin.status).toBe(303);
    const binder = begin.headers.getSetCookie()[0]!.split(";")[0]!;
    const confirmUrl = begin.headers.get("location")!;
    const confirmPage = await authorizeStaff(
      new Request(confirmUrl),
      app,
      session,
    );
    const proof = (await confirmPage.text()).match(
      /name="proof" value="([a-f0-9]+)"/,
    )?.[1];
    expect(proof).toBeTruthy();
    const confirmed = await authorizeStaff(
      new Request(confirmUrl, {
        method: "POST",
        headers: { origin: app },
        body: new URLSearchParams({ proof: proof! }),
      }),
      app,
      session,
    );
    expect(confirmed.status).toBe(303);
    const redeemUrl = confirmed.headers.get("location")!;
    const redeemed = await send(
      new Request(redeemUrl, { headers: { cookie: binder } }),
    );
    expect(redeemed.status).toBe(303);
    const grant = redeemed.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0]!)
      .find((entry) => entry.startsWith("__Host-morph-staff="));
    expect(grant).toBeTruthy();
    return grant!;
  }

  function authedHeaders(cookie: string) {
    return {
      cookie,
      origin: staffOrigin,
      "X-Morph-Request": "1",
    };
  }

  it("enforces real D1 staff grants across upload, private signed download, retention, sign-out and ban", async () => {
    const unauthed = await send(
      new Request(staffEndpoint + "put", {
        method: "PUT",
        headers: {
          origin: staffOrigin,
          "X-Morph-Request": "1",
          "content-type": "image/png",
          "content-length": String(png.length),
          "x-morph-upload-id": "unauthed-1",
          "x-morph-sha256": digest(png),
        },
        body: png,
      }),
    );
    expect(unauthed.status).toBe(401);
    expect(await usage(site)).toBe(0);

    const grant = await signIn();

    const uploaded = await send(
      new Request(staffEndpoint + "put", {
        method: "PUT",
        headers: {
          ...authedHeaders(grant),
          "content-type": "image/png",
          "content-length": String(png.length),
          "x-morph-upload-id": "signed-in-1",
          "x-morph-sha256": digest(png),
        },
        body: png,
      }),
    );
    expect(uploaded.status).toBe(201);
    expect(uploaded.headers.get("cache-control")).toBe("private, no-store");
    const asset = (await uploaded.json()) as {
      id: string;
      version: number;
      bytes: number;
      mime: string;
    };
    expect(asset.bytes).toBe(32);
    expect(asset.version).toBe(1);
    expect(await usage(site)).toBe(32);

    // Wrong host with the real grant cookie is rejected.
    const wrongHost = await send(
      new Request("https://other-host.example.test/__morph/api/v1/storage/list", {
        headers: {
          cookie: grant,
          origin: "https://other-host.example.test",
          "X-Morph-Request": "1",
        },
      }),
    );
    expect(wrongHost.status).toBe(401);

    const listed = await send(
      new Request(staffEndpoint + "list", { headers: authedHeaders(grant) }),
    );
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ items: [asset], next: null });

    const signedRes = await send(
      new Request(staffEndpoint + "url?id=" + asset.id, {
        headers: authedHeaders(grant),
      }),
    );
    expect(signedRes.status).toBe(200);
    const { url } = (await signedRes.json()) as { url: string };
    const downloaded = await send(new Request(new URL(url, staffOrigin)));
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("cache-control")).toBe("private, no-store");
    expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");
    expect(downloaded.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin",
    );
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(png);

    // Soft-delete stops download immediately while still charging quota.
    const del = await send(
      new Request(staffEndpoint + "delete?id=" + asset.id + "&version=1", {
        method: "POST",
        headers: authedHeaders(grant),
      }),
    );
    expect(del.status).toBe(204);
    expect((await send(new Request(new URL(url, staffOrigin)))).status).toBe(404);
    expect(await usage(site)).toBe(32);

    // Restore makes a fresh signed URL work again.
    const rest = await send(
      new Request(staffEndpoint + "restore?id=" + asset.id + "&version=2", {
        method: "POST",
        headers: authedHeaders(grant),
      }),
    );
    expect(rest.status).toBe(204);
    const freshUrl = (
      (await (
        await send(
          new Request(staffEndpoint + "url?id=" + asset.id, {
            headers: authedHeaders(grant),
          }),
        )
      ).json()) as { url: string }
    ).url;
    expect(
      (await send(new Request(new URL(freshUrl, staffOrigin)))).status,
    ).toBe(200);

    // Sign-out immediately revokes the grant for storage endpoints.
    const signOut = await send(
      new Request(staffOrigin + "/__morph/api/v1/auth/sign-out", {
        method: "POST",
        headers: authedHeaders(grant),
      }),
    );
    expect(signOut.status).toBe(204);
    expect(
      (
        await send(
          new Request(staffEndpoint + "list", { headers: authedHeaders(grant) }),
        )
      ).status,
    ).toBe(401);

    // Banning the admin immediately revokes a newly issued grant before quota reservation.
    const grant2 = await signIn();
    await d1
      .prepare("UPDATE users SET banned = 1 WHERE id = ?")
      .bind(session.userId)
      .run();
    const afterBan = await send(
      new Request(staffEndpoint + "put", {
        method: "PUT",
        headers: {
          ...authedHeaders(grant2),
          "content-type": "image/png",
          "content-length": String(png.length),
          "x-morph-upload-id": "banned-upload",
          "x-morph-sha256": digest(png),
        },
        body: png,
      }),
    );
    expect(afterBan.status).toBe(401);
    expect(await usage(site)).toBe(32);
  });
});
