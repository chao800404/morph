import { describe, expect, it } from "vitest";
import { themeSyncBinaryPathExclusion, themeSyncPathExclusion } from "./sync-paths";

describe("the paths local sync carries", () => {
  it.each([
    "src/routes/index.tsx",
    "src/components/Hero.tsx",
    "package.json",
    "vite.config.ts",
    "src/styles.css",
    "README.md",
  ])("carries %s", (path) => {
    expect(themeSyncPathExclusion(path)).toBeNull();
  });

  it.each([
    ["node_modules/react/index.js", "local-only"],
    [".git/config", "local-only"],
    ["dist/server.js", "local-only"],
    [".morph/sync-state.json", "local-only"],
    [".env", "local-only"],
    [".env.local", "local-only"],
    [".dev.vars", "local-only"],
    ["src/routes/index.tsx.morph-remote", "local-only"],
    ["__entry.tsx", "platform-owned"],
    ["__morph_preview_worker.ts", "platform-owned"],
    ["src/routeTree.gen.ts", "generated"],
    ["morph.theme.json", "legacy-manifest"],
    ["public/logo.png", "binary-directory"],
    ["src/my file.tsx", "invalid-path"],
    ["../outside.ts", "invalid-path"],
    ["/etc/passwd", "invalid-path"],
  ])("leaves out %s (%s)", (path, reason) => {
    expect(themeSyncPathExclusion(path)).toBe(reason);
  });
});

describe("the paths the staged binary upload carries", () => {
  it.each([
    "public/logo.png",
    "public/models/robot.glb",
    "public/wasm/engine.wasm",
    "public/robots.txt",
  ])("carries %s", (path) => {
    expect(themeSyncBinaryPathExclusion(path)).toBeNull();
  });

  it.each([
    ["src/photo.png", "not-public"],
    ["package.json", "not-public"],
    ["public/.DS_Store", "local-only"],
    ["public/.env", "local-only"],
    ["public/logo.png.morph-remote", "local-only"],
    ["public/node_modules/x.png", "local-only"],
  ])("leaves out %s (%s)", (path, reason) => {
    expect(themeSyncBinaryPathExclusion(path)).toBe(reason);
  });
});
