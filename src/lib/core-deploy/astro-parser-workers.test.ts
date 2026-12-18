// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import {
  boundAstroParserWorkers,
  checkAstroParserBindings,
  checkAstroParserWorkers,
  registeredAstroParsers,
} from "./astro-parser-workers";
import { createInventoryApi } from "./cloudflare-api";
import {
  ACCOUNT,
  apiError,
  baseState,
  startMockCloudflareApi,
  type MockApi,
} from "./test-support/mock-cloudflare-api";

const PARSERS = [
  { binding: "ASTRO_PARSER_0_5_1", service: "morph-astro-parser-0-5-1" },
  { binding: "ASTRO_PARSER_0_6_0", service: "morph-astro-parser-0-6-0" },
];

describe("the .astro parser bindings in a Core deploy config", () => {
  it("are one per registered compiler, under versioned names", () => {
    expect(registeredAstroParsers()).toEqual(PARSERS);
  });

  it("passes a config that binds no parser, or binds them as registered", () => {
    expect(checkAstroParserBindings({ name: "core" }, "wrangler.jsonc")).toEqual([]);
    expect(
      checkAstroParserBindings(
        { services: [{ binding: "OTHER", service: "x" }, ...PARSERS], vars: { MORPH_ASTRO_THEMES: "1" } },
        "wrangler.jsonc",
      ),
    ).toEqual([]);
  });

  it("refuses the unversioned ASTRO_PARSER and an unregistered version, in any section", () => {
    const problems = checkAstroParserBindings(
      {
        services: [{ binding: "ASTRO_PARSER", service: "morph-astro-parser" }],
        env: { staging: { services: [{ binding: "ASTRO_PARSER_0_4_0", service: "morph-astro-parser-0-4-0" }] } },
      },
      "wrangler.jsonc",
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^wrangler\.jsonc: top level binds ASTRO_PARSER, which is no registered/);
    expect(problems[1]).toMatch(/^wrangler\.jsonc: env\.staging binds ASTRO_PARSER_0_4_0/);
  });

  it("refuses a parser binding naming another Worker, or none", () => {
    expect(
      checkAstroParserBindings(
        { services: [{ binding: "ASTRO_PARSER_0_6_0", service: "morph-astro-parser-0-5-1" }, { binding: "ASTRO_PARSER_0_5_1" }] },
        "dist/server/wrangler.json",
      ),
    ).toEqual([
      'dist/server/wrangler.json: top level: the ASTRO_PARSER_0_5_1 service binding names no Worker.',
      'dist/server/wrangler.json: top level binds ASTRO_PARSER_0_6_0 to the Worker "morph-astro-parser-0-5-1"; that compiler\'s parser Worker is "morph-astro-parser-0-6-0".',
    ]);
  });

  it("requires every registered parser at the top level when Astro Themes are on", () => {
    const problems = checkAstroParserBindings(
      {
        vars: { MORPH_ASTRO_THEMES: "1" },
        services: [PARSERS[1]],
        env: { other: { services: PARSERS } },
      },
      "wrangler.jsonc",
    );
    expect(problems).toEqual([
      expect.stringMatching(/MORPH_ASTRO_THEMES is "1" and the top level does not bind ASTRO_PARSER_0_5_1;/),
    ]);
    expect(checkAstroParserBindings({ vars: { MORPH_ASTRO_THEMES: "0" } }, "wrangler.jsonc")).toEqual([]);
  });

  it("names the Workers the top level binds, once each", () => {
    expect(
      boundAstroParserWorkers({
        services: [PARSERS[1], PARSERS[0], PARSERS[1], { binding: "OTHER", service: "other" }],
        env: { e2e: { services: [{ binding: "ASTRO_PARSER_9_9_9", service: "elsewhere" }] } },
      }),
    ).toEqual(["morph-astro-parser-0-5-1", "morph-astro-parser-0-6-0"]);
    expect(boundAstroParserWorkers({})).toEqual([]);
  });
});

describe("checking that the bound parser Workers exist", () => {
  const apis: MockApi[] = [];
  afterEach(async () => {
    for (const api of apis.splice(0)) await api.close();
  });

  async function start(scripts: string[]) {
    const api = await startMockCloudflareApi({ ...baseState(), scripts });
    apis.push(api);
    return { mock: api, api: createInventoryApi({ baseUrl: api.baseUrl, token: "t", accountId: ACCOUNT }) };
  }

  it("reads each Worker's settings, and passes when all are there", async () => {
    const { mock, api } = await start(["morph-astro-parser-0-5-1", "morph-astro-parser-0-6-0"]);
    const result = await checkAstroParserWorkers({
      api,
      workers: ["morph-astro-parser-0-5-1", "morph-astro-parser-0-6-0"],
    });
    expect(result.ok).toBe(true);
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /accounts/${ACCOUNT}/workers/scripts/morph-astro-parser-0-5-1/script-settings`,
      `GET /accounts/${ACCOUNT}/workers/scripts/morph-astro-parser-0-6-0/script-settings`,
    ]);
    expect(mock.writes()).toEqual([]);
  });

  it("fails on a missing Worker, naming it", async () => {
    const { api } = await start(["morph-astro-parser-0-6-0"]);
    const result = await checkAstroParserWorkers({
      api,
      workers: ["morph-astro-parser-0-5-1", "morph-astro-parser-0-6-0"],
    });
    expect(result.ok).toBe(false);
    expect(result.lines[0]).toMatch(/^morph-astro-parser-0-5-1: not in this account\./);
    expect(result.lines[1]).toBe("morph-astro-parser-0-6-0: present.");
  });

  it("fails when the answer cannot be read, a 404 of another kind included", async () => {
    const { mock, api } = await start(["morph-astro-parser-0-6-0"]);
    mock.faults.push({ method: "GET", path: /\/script-settings$/, times: 1, status: 500 });
    expect(await checkAstroParserWorkers({ api, workers: ["morph-astro-parser-0-6-0"] })).toMatchObject({
      ok: false,
      lines: [expect.stringMatching(/^morph-astro-parser-0-6-0: could not be read/)],
    });
    mock.faults.push({
      method: "GET",
      path: /\/script-settings$/,
      times: 1,
      status: 404,
      body: apiError(404, 7003, "Could not route to /accounts/x").body,
    });
    expect(await checkAstroParserWorkers({ api, workers: ["morph-astro-parser-0-6-0"] })).toMatchObject({ ok: false });
  });

  it("asks nothing when no parser is bound", async () => {
    const { mock, api } = await start([]);
    expect(await checkAstroParserWorkers({ api, workers: [] })).toEqual({ ok: true, lines: [] });
    expect(mock.requests).toEqual([]);
  });
});
