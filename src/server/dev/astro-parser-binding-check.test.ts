// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  ASTRO_PARSER_BINDING_CHECK_PATH,
  serveAstroParserBindingCheck,
} from "./astro-parser-binding-check";

const at = (path: string, method = "GET") =>
  new Request(`http://127.0.0.1:3418${path}`, { method });

const binding = () => ({ fetch: vi.fn(async () => new Response("{}")) });

describe("the parser binding check is fenced", () => {
  it("leaves every other path alone", async () => {
    expect(
      await serveAstroParserBindingCheck(at("/_morph/e2e/other"), {
        ASTRO_PARSER_0_6_0: binding(),
      }),
    ).toBeNull();
  });

  it("is not there without a parser binding, as in plain dev", async () => {
    const response = await serveAstroParserBindingCheck(
      at(ASTRO_PARSER_BINDING_CHECK_PATH),
      {},
    );
    expect(response?.status).toBe(404);
    // The unversioned binding of before is not a parser binding any more.
    const old = binding();
    expect(
      (
        await serveAstroParserBindingCheck(at(ASTRO_PARSER_BINDING_CHECK_PATH), {
          ASTRO_PARSER: old,
        })
      )?.status,
    ).toBe(404);
    expect(old.fetch).not.toHaveBeenCalled();
  });

  it("is not there in a production environment, binding or not", async () => {
    const parser = binding();
    const response = await serveAstroParserBindingCheck(
      at(ASTRO_PARSER_BINDING_CHECK_PATH),
      { ASTRO_PARSER_0_6_0: parser, ENVIRONMENT: "production" },
    );
    expect(response?.status).toBe(404);
    expect(parser.fetch).not.toHaveBeenCalled();
  });

  it("takes GET only", async () => {
    const parser = binding();
    const response = await serveAstroParserBindingCheck(
      at(ASTRO_PARSER_BINDING_CHECK_PATH, "POST"),
      { ASTRO_PARSER_0_6_0: parser },
    );
    expect(response?.status).toBe(405);
    expect(parser.fetch).not.toHaveBeenCalled();
  });

  it("is reached from the Worker entry only in a dev build", () => {
    const entry = readFileSync("src/server.ts", "utf8");
    const devBlock = entry.slice(
      entry.indexOf("if (import.meta.env.DEV) {"),
      entry.indexOf("const url = new URL(request.url);"),
    );
    expect(devBlock).toContain("@/server/dev/astro-parser-binding-check");
    expect(
      entry.replace(devBlock, "").includes("astro-parser-binding-check"),
    ).toBe(false);
  });
});

describe("the parser binding check", () => {
  it("answers for every compiler, each through its own binding, and names a missing one", async () => {
    const only = binding();
    const response = await serveAstroParserBindingCheck(
      at(ASTRO_PARSER_BINDING_CHECK_PATH),
      { ASTRO_PARSER_0_6_0: only },
    );
    expect(response?.status).toBe(200);
    const body = (await response!.json()) as {
      parsers: {
        compiler: string;
        bindingName: string | null;
        outcome: { status: string; code?: string; detail?: string };
      }[];
    };
    expect(body.parsers.map((entry) => entry.compiler)).toEqual([
      "0.5.1",
      "0.6.0",
    ]);
    // 0.5.1 is not bound here: refused by name, never answered by 0.6.0's.
    expect(body.parsers[0]).toMatchObject({
      bindingName: null,
      outcome: {
        status: "refused",
        code: "binding-missing",
        detail: expect.stringContaining("ASTRO_PARSER_0_5_1"),
      },
    });
    // "{}" is no parser answer; what matters is that it was asked once.
    expect(body.parsers[1]).toMatchObject({
      bindingName: "ASTRO_PARSER_0_6_0",
      outcome: { status: "refused" },
    });
    expect(only.fetch).toHaveBeenCalledTimes(1);
  });
});
