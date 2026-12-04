// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../../scripts/theme-runtime-wiring-scan.mjs";

describe("the Worker's placement", () => {
  // Smart Placement ran the staging Worker in IAD for a Taiwan merchant whose
  // D1 and preview container are in APAC: every D1 read and Durable Object
  // call crossed the Pacific, and a Live Preview restart took twice as long
  // (76 s vs 37 s measured on 2026-12-04). The Worker runs where the request
  // arrives until a measured placement policy replaces it.
  it("leaves placement to the request's own location", () => {
    const source = parseJsonc(
      readFileSync(path.join(process.cwd(), "wrangler.jsonc"), "utf8"),
    ).value as Record<string, unknown>;
    expect(source).not.toHaveProperty("placement");
  });
});
