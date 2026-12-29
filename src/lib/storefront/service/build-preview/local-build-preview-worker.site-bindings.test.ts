// @vitest-environment node
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalThemeBuildManifest } from "../../compiler/theme-build-artifact-store.types";
import { readBuildPreviewArtifact } from "./build-preview-artifact";
import { fixtureBuild } from "./build-preview-artifact.fixture";
import {
  startLocalBuildPreviewWorker,
  type LocalBuildPreviewWorker,
} from "./local-build-preview-worker";

/**
 * A site that declares 守拙's bindings, previewed for real in workerd
 * (theme-owned-bindings-plan.md 3 f): each binding is a local stand-in, the
 * D1 database starts empty with the site's migrations applied, mail is
 * recorded and never delivered, and no secret or account reaches the Worker.
 * Egress stays locked: the one allowed origin is a local server that counts
 * every request it is sent.
 */
const SITE_WORKER = `import { EmailMessage } from "cloudflare:email";
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/env") return Response.json(Object.keys(env).sort());
    if (url.pathname === "/d1") {
      const tables = await env.AUTH_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
      const applied = await env.AUTH_DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
      await env.AUTH_DB.prepare("INSERT INTO inquiry (id, createdAt) VALUES (?, ?)").bind(crypto.randomUUID(), Date.now()).run();
      const count = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM inquiry").first();
      return Response.json({ tables: tables.results.map((r) => r.name), applied: applied.results.map((r) => r.name), rows: count.n });
    }
    if (url.pathname === "/kv") {
      const before = await env.USAGE.get("k");
      await env.USAGE.put("k", "v");
      return Response.json({ before, after: await env.USAGE.get("k") });
    }
    if (url.pathname === "/r2") {
      const before = await env.UPLOADS.list();
      await env.UPLOADS.put("a.txt", "hello");
      const after = await env.UPLOADS.get("a.txt");
      return Response.json({ before: before.objects.length, after: await after.text() });
    }
    if (url.pathname === "/mail") {
      const raw = "From: noreply@mail.showtrue.com.tw\\r\\nTo: owner@example.com\\r\\nSubject: code\\r\\nMessage-ID: <1@mail.showtrue.com.tw>\\r\\n\\r\\n123456";
      try {
        await env.EMAIL.send(new EmailMessage("noreply@mail.showtrue.com.tw", "owner@example.com", raw));
        return new Response("sent");
      } catch (error) {
        return new Response("threw:" + (error && error.message));
      }
    }
    if (url.pathname === "/mail-other-sender") {
      const raw = "From: someone@else.example\\r\\nTo: owner@example.com\\r\\nSubject: x\\r\\nMessage-ID: <2@else.example>\\r\\n\\r\\nx";
      try {
        await env.EMAIL.send(new EmailMessage("someone@else.example", "owner@example.com", raw));
        return new Response("sent");
      } catch (error) {
        return new Response("threw");
      }
    }
    if (url.pathname === "/limit") {
      const results = [];
      for (let i = 0; i < 32; i++) results.push((await env.AI_RATE_LIMIT.limit({ key: "member" })).success);
      return Response.json(results);
    }
    return new Response("worker:" + url.pathname);
  },
};
`;

const DECLARATION = {
  bindings: [
    { name: "UPLOADS", type: "r2" },
    { name: "USAGE", type: "kv" },
    { name: "AUTH_DB", type: "d1", migrationsDir: null },
    {
      name: "EMAIL",
      type: "send_email",
      allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"],
      destinationAddress: null,
    },
    { name: "AI_RATE_LIMIT", type: "ratelimit", limit: 30, period: 60 },
  ],
  secrets: [{ name: "ANTHROPIC_API_KEY" }, { name: "BETTER_AUTH_SECRET" }],
  ignoredRoutingKeys: ["domains"],
};

describe("a local Build Preview of a site with its own bindings", () => {
  let worker: LocalBuildPreviewWorker;
  let allowed: Server;
  let allowedRequests = 0;
  let workerConfigText = "";

  beforeAll(async () => {
    allowed = createServer((_request, response) => {
      allowedRequests += 1;
      response.end("ok");
    });
    await new Promise<void>((resolve) => allowed.listen(0, "127.0.0.1", resolve));
    const allowedOrigin = `http://127.0.0.1:${(allowed.address() as AddressInfo).port}`;

    const { build, r2Bucket } = fixtureBuild({
      files: {
        "runtime/server/index.js": SITE_WORKER,
        "site-migrations/0002_inquiry.sql":
          "CREATE TABLE inquiry (\n  id TEXT PRIMARY KEY,\n  createdAt INTEGER NOT NULL\n);\nCREATE INDEX inquiry_created ON inquiry (createdAt);",
        "site-migrations/0001_auth.sql":
          '-- better-auth\ncreate table "user" ("id" text not null primary key);\ncreate table "session" ("id" text not null primary key, "userId" text not null references "user" ("id"));\n',
      },
      manifest: { siteBindings: DECLARATION } as Partial<CanonicalThemeBuildManifest>,
    });
    const result = await readBuildPreviewArtifact({ build, r2Bucket });
    if (!result.ok) throw new Error(result.message);
    workerConfigText = JSON.stringify(result.artifact.workerConfig);
    worker = await startLocalBuildPreviewWorker(result.artifact, {
      allowedOrigins: [allowedOrigin],
    });
  }, 120_000);

  afterAll(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => allowed?.close(() => resolve()));
  });

  const get = async (path: string) => fetch(`${worker.origin}${path}`);

  it("gives the Worker each declared binding and no secret", async () => {
    const keys = (await (await get("/env")).json()) as string[];
    expect(keys).toEqual(expect.arrayContaining(["AI_RATE_LIMIT", "AUTH_DB", "EMAIL", "UPLOADS", "USAGE"]));
    expect(keys).not.toContain("ANTHROPIC_API_KEY");
    expect(keys).not.toContain("BETTER_AUTH_SECRET");
    expect(keys).not.toContain("AUTHOR_SECRET");
  });

  it("runs a config that names no account and no resource of the site's", () => {
    expect(workerConfigText).not.toMatch(/account_id|"remote"|preview_id/);
    expect(workerConfigText).toContain("morph-preview-local-auth-db");
  });

  it("starts D1 empty with the site's migrations applied, in order", async () => {
    const d1 = (await (await get("/d1")).json()) as {
      tables: string[];
      applied: string[];
      rows: number;
    };
    expect(d1.applied).toEqual(["0001_auth.sql", "0002_inquiry.sql"]);
    expect(d1.tables).toEqual(expect.arrayContaining(["d1_migrations", "inquiry", "session", "user"]));
    expect(d1.rows).toBe(1);
  });

  it("starts KV and R2 empty, locally", async () => {
    expect(await (await get("/kv")).json()).toEqual({ before: null, after: "v" });
    expect(await (await get("/r2")).json()).toEqual({ before: 0, after: "hello" });
  });

  it("records mail and never sends it: no request leaves the preview", async () => {
    const before = allowedRequests;
    expect(await (await get("/mail")).text()).toBe("sent");
    expect(allowedRequests).toBe(before);
    // The declared sender list still holds locally.
    expect(await (await get("/mail-other-sender")).text()).toBe("threw");
  });

  it("limits locally, at the declared rate", async () => {
    // Miniflare counts in whole clock minutes, so calls either side of one
    // are two counts. Start with enough of this minute left for all of them.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 2_000) await new Promise((next) => setTimeout(next, left));
    const results = (await (await get("/limit")).json()) as boolean[];
    expect(results.slice(0, 30).every(Boolean)).toBe(true);
    expect(results.slice(30)).toEqual([false, false]);
  });
});
