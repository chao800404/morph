// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  DEV_VITE_MODULE_PATH_EXCEPTIONS,
  devAssetsRunWorkerFirst,
  isDevServerConfig,
} from "./dev-vite-module-routing";

describe("a dev server's static asset routing", () => {
  it("runs the Worker first for every path except Vite's own module namespaces", () => {
    expect(devAssetsRunWorkerFirst()).toEqual([
      "/*",
      "!/@vite/*",
      "!/@id/*",
      "!/@fs/*",
      "!/@react-refresh",
      "!/src/*",
      "!/node_modules/*",
    ]);
  });

  it("names every Vite namespace a Start Live Preview's page asks its own host for", () => {
    // A Start preview is served at its host's root (theme-preview-start-runtime.ts),
    // so its document and modules are exactly these URLs. In a built Worker
    // each one must reach the Worker; here they are the only paths it does not.
    expect(DEV_VITE_MODULE_PATH_EXCEPTIONS).toEqual([
      "!/@vite/*",
      "!/@id/*",
      "!/@fs/*",
      "!/@react-refresh",
      "!/src/*",
      "!/node_modules/*",
    ]);
    for (const rule of DEV_VITE_MODULE_PATH_EXCEPTIONS) {
      expect(rule.startsWith("!/")).toBe(true);
    }
  });

  it("applies to a dev server only", () => {
    // Vite's CLI sets NODE_ENV before it loads the config: development for
    // `vite dev`, production for `vite build`.
    expect(isDevServerConfig("development")).toBe(true);
    expect(isDevServerConfig("production")).toBe(false);
    expect(isDevServerConfig("test")).toBe(false);
    expect(isDevServerConfig(undefined)).toBe(false);
  });
});
