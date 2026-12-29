import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));

import {
  astroThemesEnabled,
  nativeStartBuildEnabled,
} from "./theme-build-service.factory";

describe("whether Astro builds are enabled", () => {
  it("is off unless the server sets it", () => {
    expect(astroThemesEnabled({})).toBe(false);
    expect(astroThemesEnabled({ MORPH_ASTRO_THEMES: "true" })).toBe(false);
    expect(astroThemesEnabled({ MORPH_ASTRO_THEMES: "1" })).toBe(true);
  });

  it("is never on in production, whatever is set", () => {
    expect(
      astroThemesEnabled({
        MORPH_ASTRO_THEMES: "1",
        ENVIRONMENT: "production",
      }),
    ).toBe(false);
  });
});

describe("whether native Start builds are enabled", () => {
  it("is off unless the server sets it", () => {
    expect(nativeStartBuildEnabled({})).toBe(false);
    expect(nativeStartBuildEnabled({ MORPH_NATIVE_START_BUILD: "true" })).toBe(
      false,
    );
    expect(nativeStartBuildEnabled({ MORPH_NATIVE_START_BUILD: "1" })).toBe(
      true,
    );
  });

  it("is on in production only where the deployment says it is staging", () => {
    const production = { MORPH_NATIVE_START_BUILD: "1", ENVIRONMENT: "production" };
    expect(nativeStartBuildEnabled(production)).toBe(false);
    for (const stage of ["", "production", "Staging", "stg", " staging", true]) {
      expect(
        nativeStartBuildEnabled({ ...production, MORPH_DEPLOY_STAGE: stage }),
        String(stage),
      ).toBe(false);
    }
    expect(
      nativeStartBuildEnabled({ ...production, MORPH_DEPLOY_STAGE: "staging" }),
    ).toBe(true);
    // The stage alone turns nothing on.
    expect(
      nativeStartBuildEnabled({ ENVIRONMENT: "production", MORPH_DEPLOY_STAGE: "staging" }),
    ).toBe(false);
  });
});
