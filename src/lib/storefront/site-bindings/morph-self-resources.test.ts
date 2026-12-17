// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../../../scripts/theme-runtime-wiring-scan.mjs";
import {
  deriveMorphSelfResources,
  readMorphSelfResources,
  selfResourceMatch,
  serializeMorphSelfResources,
  STATIC_PRODUCTION_SELF_RESOURCES,
} from "./morph-self-resources";

const repoConfig = () => {
  const parsed = parseJsonc(readFileSync(path.resolve(__dirname, "../../../../wrangler.jsonc"), "utf8")) as {
    ok: boolean;
    value: unknown;
  };
  if (!parsed.ok) throw new Error("wrangler.jsonc does not parse");
  return parsed.value;
};

describe("deriveMorphSelfResources", () => {
  it("lists Core's own resources from the repository's wrangler.jsonc, top level and env blocks", () => {
    const self = deriveMorphSelfResources(repoConfig());
    expect(self.d1Names).toContain("morph-d1-global");
    expect(self.d1Ids).toContain("43d5c881-bd19-4020-92cc-3945d8b5cb39");
    expect(self.kvIds).toContain("d59ec8725b024e28a5783ab38c9384f7");
    expect(self.r2Names).toContain("morph-r2-global");
    expect(self.queueNames).toContain("morph-theme-builds");
    expect(self.workerNames).toContain("morph");
  });

  it("reads ratelimits (both spellings), preview ids and queue consumers", () => {
    const self = deriveMorphSelfResources({
      name: "core",
      d1_databases: [{ database_id: "a", preview_database_id: "b", database_name: "db" }],
      kv_namespaces: [{ id: "k1", preview_id: "k2" }],
      r2_buckets: [{ bucket_name: "r", preview_bucket_name: "rp" }],
      queues: { consumers: [{ queue: "q" }] },
      ratelimits: [{ name: "L", namespace_id: 1001 }],
      unsafe: { bindings: [{ type: "ratelimit", namespace_id: "1002" }] },
      env: { staging: { name: "core-stg", d1_databases: [{ database_id: "c", database_name: "db-stg" }] } },
    });
    expect(self).toEqual({
      d1Ids: ["a", "b", "c"],
      d1Names: ["db", "db-stg"],
      kvIds: ["k1", "k2"],
      r2Names: ["r", "rp"],
      queueNames: ["q"],
      ratelimitNamespaceIds: ["1001", "1002"],
      workerNames: ["core", "core-stg"],
    });
  });
});

describe("readMorphSelfResources", () => {
  const generated = serializeMorphSelfResources(deriveMorphSelfResources(repoConfig()));

  it("round-trips the generated var and adds the static production list", () => {
    const read = readMorphSelfResources(generated);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    for (const name of STATIC_PRODUCTION_SELF_RESOURCES.d1Names) expect(read.resources.d1Names).toContain(name);
    for (const name of STATIC_PRODUCTION_SELF_RESOURCES.r2Names) expect(read.resources.r2Names).toContain(name);
    for (const name of ["morph", "cloudflare-cms-auth", "morph-stg-m1"]) expect(read.resources.workerNames).toContain(name);
  });

  it.each([
    ["missing", undefined],
    ["blank", "  "],
    ["not JSON", "{"],
    ["another version", JSON.stringify({ v: 9 })],
    ["a non-list field", JSON.stringify({ ...JSON.parse(generated), kvIds: "x" })],
    ["no D1", JSON.stringify({ ...JSON.parse(generated), d1Ids: [] })],
    ["no Worker", JSON.stringify({ ...JSON.parse(generated), workerNames: [] })],
  ])("fails when the var is %s", (_label, raw) => {
    expect(readMorphSelfResources(raw).ok).toBe(false);
  });
});

describe("selfResourceMatch", () => {
  const read = readMorphSelfResources(serializeMorphSelfResources(deriveMorphSelfResources(repoConfig())));
  const self = read.ok ? read.resources : STATIC_PRODUCTION_SELF_RESOURCES;

  it("matches ids and names across kinds, names case-insensitively", () => {
    expect(selfResourceMatch(self, { id: "43d5c881-bd19-4020-92cc-3945d8b5cb39" })).not.toBeNull();
    expect(selfResourceMatch(self, { name: "MORPH-D1-GLOBAL" })).not.toBeNull();
    expect(selfResourceMatch(self, { id: "morph-r2-global" })).not.toBeNull();
    expect(selfResourceMatch(self, { name: "d59ec8725b024e28a5783ab38c9384f7" })).not.toBeNull();
  });

  it("passes a site resource", () => {
    expect(selfResourceMatch(self, { id: "1234", name: "morph-site-abc-publish-auth-db" })).toBeNull();
  });
});
