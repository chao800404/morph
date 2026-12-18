// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  NATIVE_EMITTED_WORKER_CONFIG_LABEL,
  checkNativeWranglerConfig,
  declareNativeWranglerSiteBindings,
  nativeWranglerBuildCopy,
  planNativeWranglerConfig,
} from "../theme-framework/cloudflare-native-build";

/**
 * Theme-owned bindings in a native Start project's wrangler.jsonc: the same
 * admission rule as the Astro build output (site-binding-admission.ts),
 * read from the author's file; the copy the build reads and the config it
 * emits carry none of it.
 */

const AUTHOR = {
  name: "site",
  main: "@tanstack/react-start/server-entry",
  compatibility_date: "2026-12-01",
  compatibility_flags: ["nodejs_compat"],
  routes: [{ pattern: "shop.example.com", custom_domain: true }],
  workers_dev: false,
  d1_databases: [
    {
      binding: "AUTH_DB",
      database_name: "owner-db",
      database_id: "770e9aea-5b9d-4bc0-9641-5273cfe04ab8",
      migrations_dir: "db/migrations",
    },
  ],
  kv_namespaces: [{ binding: "USAGE", id: "f27b3d13da664bde96e2a9b15e2dd0c5" }],
  r2_buckets: [{ binding: "UPLOADS", bucket_name: "owner-bucket" }],
  send_email: [
    { name: "EMAIL", allowed_sender_addresses: ["noreply@mail.example.com"] },
  ],
  ratelimits: [
    { name: "AI_RATE_LIMIT", namespace_id: "1001", simple: { limit: 30, period: 60 } },
  ],
  secrets: { required: ["ANTHROPIC_API_KEY", "BETTER_AUTH_SECRET"] },
  vars: { GREETING: "hi" },
};

const author = (config: Record<string, unknown>) =>
  checkNativeWranglerConfig(config, { shape: "author", file: "wrangler.jsonc" });

describe("a native Start wrangler.jsonc that declares the site's own resources", () => {
  it("passes the contract and is reduced to names and kept options", () => {
    expect(author(AUTHOR)).toBeNull();
    expect(declareNativeWranglerSiteBindings(AUTHOR, "wrangler.jsonc")).toEqual({
      ok: true,
      declaration: {
        bindings: [
          { name: "AUTH_DB", type: "d1", migrationsDir: "db/migrations" },
          { name: "USAGE", type: "kv" },
          { name: "UPLOADS", type: "r2" },
          {
            name: "EMAIL",
            type: "send_email",
            allowedSenderAddresses: ["noreply@mail.example.com"],
            destinationAddress: null,
          },
          { name: "AI_RATE_LIMIT", type: "ratelimit", limit: 30, period: 60 },
        ],
        secrets: [{ name: "ANTHROPIC_API_KEY" }, { name: "BETTER_AUTH_SECRET" }],
        ignoredRoutingKeys: ["routes"],
      },
      notices: [
        {
          code: "SITE_ROUTING_IGNORED",
          message: expect.stringMatching(/wrangler\.jsonc sets routes \(shop\.example\.com\).*Settings > Domains/),
        },
      ],
    });
  });

  it("gives the build a copy without them, so the emitted config carries none", () => {
    const copy = nativeWranglerBuildCopy(AUTHOR, new Map(), "wrangler.jsonc");
    expect(copy.ok).toBe(true);
    const config = (copy as { config: Record<string, unknown> }).config;
    for (const key of ["d1_databases", "kv_namespaces", "r2_buckets", "send_email", "ratelimits", "secrets", "routes"]) {
      expect(config, key).not.toHaveProperty(key);
    }
    expect(JSON.stringify(config)).not.toContain("770e9aea");
  });

  it("plans the build with a notice for the ignored routes", () => {
    const planned = planNativeWranglerConfig(
      new Map([["wrangler.jsonc", JSON.stringify(AUTHOR)]]),
      { contract: "start-ssr" },
    );
    expect(planned).toMatchObject({
      ok: true,
      notices: [{ code: "SITE_ROUTING_IGNORED" }],
    });
  });

  it("still refuses a binding list in the config the build emitted", () => {
    expect(
      checkNativeWranglerConfig(
        { compatibility_date: "2026-12-01", d1_databases: [{ binding: "AUTH_DB" }] },
        { shape: "emitted", file: NATIVE_EMITTED_WORKER_CONFIG_LABEL },
      ),
    ).toMatchObject({ ok: false, code: "NATIVE_BINDINGS_UNMAPPED" });
    expect(
      checkNativeWranglerConfig(
        { compatibility_date: "2026-12-01", routes: ["a.example.com/*"] },
        { shape: "emitted", file: NATIVE_EMITTED_WORKER_CONFIG_LABEL },
      ),
    ).toMatchObject({ ok: false, code: "NATIVE_ROUTE_CLAIM" });
  });

  it("still refuses every other binding kind", () => {
    for (const [key, value] of [
      ["queues", { producers: [{ binding: "Q", queue: "q" }] }],
      ["ai", { binding: "AI" }],
      ["durable_objects", { bindings: [{ name: "DO", class_name: "X" }] }],
      ["services", [{ binding: "CORE", service: "morph" }]],
      ["hyperdrive", [{ binding: "H", id: "x" }]],
    ] as const) {
      expect(author({ ...AUTHOR, [key]: value }), key).toMatchObject({
        ok: false,
        code: "NATIVE_BINDINGS_UNMAPPED",
      });
    }
  });

  it("refuses remote, an unknown option, a 6th of a type, a bad rate limit and a clashing name", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ d1_databases: [{ binding: "DB", database_id: "x", remote: true }] }, "NATIVE_REMOTE_BINDING"],
      [{ r2_buckets: [{ binding: "B", bucket_name: "b", jurisdiction: "eu" }] }, "SITE_BINDING_OPTION_UNSUPPORTED"],
      [{ d1_databases: [{ binding: "DB", migrations_table: "other" }] }, "SITE_BINDING_OPTION_UNSUPPORTED"],
      [{ d1_databases: [{ binding: "DB", migrations_dir: "../core/drizzle" }] }, "SITE_BINDING_INVALID"],
      [{ kv_namespaces: ["A", "B", "C", "D", "E", "F"].map((n) => ({ binding: `K${n}` })) }, "SITE_BINDING_LIMIT"],
      [{ ratelimits: [{ name: "R", namespace_id: "1", simple: { limit: 30, period: 30 } }] }, "SITE_BINDING_INVALID"],
      [{ send_email: [{ name: "M" }] }, "SITE_EMAIL_SENDER_UNRESTRICTED"],
      [{ send_email: [{ name: "M", allowed_sender_addresses: ["a@b.example"], allowed_destination_addresses: ["c@d.example"] }] }, "SITE_BINDING_OPTION_UNSUPPORTED"],
      [{ secrets: { required: ["A"], other: true } }, "SITE_SECRET_INVALID"],
      [{ secrets: { required: ["MORPH_SERVER_KEY"] } }, "NATIVE_BINDING_NAME_CLASH"],
      [{ secrets: { required: ["GREETING"] } }, "NATIVE_BINDING_NAME_CLASH"],
      [{ kv_namespaces: [{ binding: "AUTH_DB" }] }, "NATIVE_BINDING_NAME_CLASH"],
      [{ kv_namespaces: [{ id: "x" }] }, "SITE_BINDING_INVALID"],
    ];
    for (const [change, code] of cases) {
      expect(author({ ...AUTHOR, ...change }), JSON.stringify(change)).toMatchObject({
        ok: false,
        code,
      });
    }
  });
});
