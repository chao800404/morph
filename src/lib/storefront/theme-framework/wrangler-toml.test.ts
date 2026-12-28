import { describe, expect, it } from "vitest";
import { parseWranglerConfigFile, parseWranglerToml } from "./wrangler-toml";

describe("wrangler-toml", () => {
  it("parses Cocktail.glass's exact wrangler.toml", () => {
    const raw = `name = "cocktail-glass"
compatibility_date = "2026-03-27"
pages_build_output_dir = "./dist"

[[r2_buckets]]
binding = "PHOTOS"
bucket_name = "cocktail-photos"

# Analytics Engine datasets for the /admin/stats dashboard.
# AGENT_LOG is written by functions/_shared/bot-detect.js (crawler traffic);
# MCP_LOG is written by functions/mcp.js (MCP server usage).
[[analytics_engine_datasets]]
binding = "AGENT_LOG"
dataset = "cg_agent_log"

[[analytics_engine_datasets]]
binding = "MCP_LOG"
dataset = "cg_mcp_log"
`;
    expect(parseWranglerConfigFile("wrangler.toml", raw)).toEqual({
      name: "cocktail-glass",
      compatibility_date: "2026-03-27",
      pages_build_output_dir: "./dist",
      r2_buckets: [{ binding: "PHOTOS", bucket_name: "cocktail-photos" }],
      analytics_engine_datasets: [
        { binding: "AGENT_LOG", dataset: "cg_agent_log" },
        { binding: "MCP_LOG", dataset: "cg_mcp_log" },
      ],
    });
  });

  it("supports nested tables, env array-of-tables, inline tables, arrays, escapes, and numbers", () => {
    const raw = `
name = "site"
workers_dev = false
compatibility_flags = [
  "nodejs_compat", # trailing comment
  'literal\\path',
]
vars = { COUNT = 42, RATIO = 1.5, HEX = 0x10, OK = true, NOTE = "line\\n\\u0041" }

[assets]
directory = "./dist"
run_worker_first = ["/*", "!/_astro/*"]

[[env.preview.d1_databases]]
binding = "DB"
database_name = "preview-db"
database_id = "14ebcfe3-b040-4726-b7e6-84c6c8c03f3d"

[[env.production.d1_databases]]
binding = "DB"
database_name = "prod-db"
database_id = "d7fae228-d624-4746-bfad-a00bc9ed7800"
`;
    expect(parseWranglerToml(raw)).toEqual({
      name: "site",
      workers_dev: false,
      compatibility_flags: ["nodejs_compat", "literal\\path"],
      vars: { COUNT: 42, RATIO: 1.5, HEX: 16, OK: true, NOTE: "line\nA" },
      assets: { directory: "./dist", run_worker_first: ["/*", "!/_astro/*"] },
      env: {
        preview: {
          d1_databases: [
            {
              binding: "DB",
              database_name: "preview-db",
              database_id: "14ebcfe3-b040-4726-b7e6-84c6c8c03f3d",
            },
          ],
        },
        production: {
          d1_databases: [
            {
              binding: "DB",
              database_name: "prod-db",
              database_id: "d7fae228-d624-4746-bfad-a00bc9ed7800",
            },
          ],
        },
      },
    });
  });

  it("parses JSON and JSONC via parseWranglerConfigFile", () => {
    expect(
      parseWranglerConfigFile("wrangler.jsonc", '{ // comment\n "name": "atlas", }'),
    ).toEqual({ name: "atlas" });
    expect(parseWranglerConfigFile("wrangler.json", '{"name":"atlas"}')).toEqual({
      name: "atlas",
    });
  });

  it.each([
    ["duplicate keys", 'name = "a"\nname = "b"'],
    ["duplicate table", '[vars]\nA = "1"\n[vars]\nB = "2"'],
    ["redefining scalar as table", 'vars = "x"\n[vars]\nA = "1"'],
    ["trailing comma in inline table", "vars = { A = 1, }"],
    ["unterminated string", 'name = "abc'],
    ["invalid escape", 'name = "a\\q"'],
    ["prototype key", "__proto__ = {}"],
    ["invalid number underscore", "n = 1__0"],
    ["bare trailing text", 'name = "ok" garbage'],
    ["unquoted date literal", "compatibility_date = 2026-03-27"],
    ["reopening dotted-key table", 'a.b = 1\n[a]\nc = 2'],
    ["extending explicit table with dotted key", '[a.b]\nc = 1\n[a]\nb.d = 2'],
    ["control character in literal string", "name = 'bad\x00value'"],
    ["non-object JSON", '["a"]'],
  ])("fails closed on %s", (_label, raw) => {
    expect(() =>
      parseWranglerConfigFile(raw.startsWith("[") ? "wrangler.json" : "wrangler.toml", raw),
    ).toThrow();
  });

  it("accepts CRLF line endings inside multiline literal strings", () => {
    expect(parseWranglerToml("note = '''\r\nline1\r\nline2\r\n'''")).toEqual({
      note: "line1\r\nline2\r\n",
    });
  });
});
