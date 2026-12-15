// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { astroThemesEnabled } from "./astro-themes-enabled";

/**
 * The gate's truth table (staging gate design 1). Two keys open it on a
 * deployed Worker: the flag, and an exact `MORPH_DEPLOY_STAGE === "staging"`.
 * Anything else about a deployed bundle answers off.
 */
afterEach(() => vi.unstubAllEnvs());

const FLAG = { MORPH_ASTRO_THEMES: "1" };
const PRODUCTION = { ENVIRONMENT: "production" };

describe("astroThemesEnabled", () => {
  it("is on with the flag outside production (local dev, CI)", () => {
    expect(astroThemesEnabled({ ...FLAG })).toBe(true);
  });

  it("is off without the flag, wherever it runs", () => {
    expect(astroThemesEnabled({})).toBe(false);
    expect(astroThemesEnabled({ MORPH_ASTRO_THEMES: "true" })).toBe(false);
  });

  it("is off in production with the flag and no stage", () => {
    expect(astroThemesEnabled({ ...FLAG, ...PRODUCTION })).toBe(false);
  });

  it("is on in production with the flag and the staging stage", () => {
    expect(
      astroThemesEnabled({
        ...FLAG,
        ...PRODUCTION,
        MORPH_DEPLOY_STAGE: "staging",
      }),
    ).toBe(true);
  });

  it.each([[{}], [PRODUCTION]])(
    "is off with the stage and no flag (%j)",
    (bindings) => {
      expect(
        astroThemesEnabled({ ...bindings, MORPH_DEPLOY_STAGE: "staging" }),
      ).toBe(false);
      expect(
        astroThemesEnabled({
          ...bindings,
          MORPH_DEPLOY_STAGE: "staging",
          MORPH_ASTRO_THEMES: "0",
        }),
      ).toBe(false);
    },
  );

  it.each([
    [undefined],
    [""],
    ["production"],
    ["Staging"],
    ["STAGING"],
    ["stg"],
    [" staging"],
    ["staging "],
    [true],
    [1],
    [["staging"]],
  ])("is off in production when the stage is %j", (stage) => {
    expect(
      astroThemesEnabled({
        ...FLAG,
        ...PRODUCTION,
        ...(stage === undefined ? {} : { MORPH_DEPLOY_STAGE: stage }),
      }),
    ).toBe(false);
  });

  it("is off in a production bundle (NODE_ENV) with the flag and no stage", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(astroThemesEnabled({ ...FLAG })).toBe(false);
    expect(astroThemesEnabled({ ...FLAG, MORPH_DEPLOY_STAGE: "stg" })).toBe(
      false,
    );
  });

  it("is on in a production bundle (NODE_ENV) with both keys", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(astroThemesEnabled({ ...FLAG, MORPH_DEPLOY_STAGE: "staging" })).toBe(
      true,
    );
  });

  it("is off on Cloudflare Pages production with the flag and no stage", () => {
    expect(astroThemesEnabled({ ...FLAG, CF_PAGES: "1" })).toBe(false);
  });
});
