import { describe, expect, it } from "vitest";

import {
  ROUTE_FILE_TARGETING_UNPROVEN,
  routeFileTargetingRefusal,
} from "./route-file-targeting";

const ROUTE = { path: "src/routes/index.tsx" };

describe("Design's route-file writes on a Theme with its own config (Codex A-1 review P1)", () => {
  it("are refused with a reason while the route map is not proven", () => {
    for (const config of ["vite.config.ts", "vite.config.mjs", "wrangler.jsonc"]) {
      const refusal = routeFileTargetingRefusal({
        framework: "tanstack-start",
        files: [ROUTE, { path: config }],
      });
      expect(refusal, config).toMatch(
        new RegExp(`^${ROUTE_FILE_TARGETING_UNPROVEN}: `),
      );
      expect(refusal).toContain(config);
      expect(refusal).toContain("Code");
    }
    // NULL is TanStack Start.
    expect(
      routeFileTargetingRefusal({ framework: null, files: [{ path: "vite.config.ts" }] }),
    ).not.toBeNull();
  });

  it("are allowed for a Theme planned with Morph's routes directory, and on Astro", () => {
    expect(
      routeFileTargetingRefusal({ framework: "tanstack-start", files: [ROUTE] }),
    ).toBeNull();
    // Not the Theme's own config: a nested file, or wrangler.toml (refused
    // by the start instead).
    expect(
      routeFileTargetingRefusal({
        framework: null,
        files: [ROUTE, { path: "src/vite.config.ts" }, { path: "wrangler.toml" }],
      }),
    ).toBeNull();
    expect(
      routeFileTargetingRefusal({
        framework: "astro",
        files: [{ path: "src/pages/index.astro" }, { path: "vite.config.ts" }],
      }),
    ).toBeNull();
  });
});
