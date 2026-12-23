import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import {
  previewBridgeModulePaths,
  previewBridgePreloadLinks,
} from "./preview-bridge-preload";
import { GENERATED_PREVIEW_BRIDGE_SOURCES } from "./preview-bridge-sources.generated";
import {
  THEME_PREVIEW_BRIDGE_PATH,
  themePreviewBridgeEntrySource,
} from "./theme-preview-bridge-entry";
import {
  THEME_PREVIEW_CONTENT_MODULE_PATH,
  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
  themePreviewContentModuleSource,
  themePreviewContentSnapshotModuleSource,
} from "./theme-preview-content";
import { themePreviewStartWorkerSource } from "./theme-preview-start-runtime";

const sources = new Map<string, string>([
  ...GENERATED_PREVIEW_BRIDGE_SOURCES.map(
    ({ path, content }) => [path, content] as const,
  ),
  [THEME_PREVIEW_BRIDGE_PATH, themePreviewBridgeEntrySource()],
  [THEME_PREVIEW_CONTENT_MODULE_PATH, themePreviewContentModuleSource()],
  [
    THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
    themePreviewContentSnapshotModuleSource(undefined),
  ],
]);

/** What the browser asks for once it has the bridge, however deep. */
function reachable(from: string, seen = new Set<string>()): Set<string> {
  if (seen.has(from)) return seen;
  seen.add(from);
  const source = sources.get(from)!;
  for (const [, specifier] of source.matchAll(
    /(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g,
  )) {
    const path = posix.join(posix.dirname(from), specifier!);
    const file = [path, `${path}.ts`].find((name) => sources.has(name));
    if (file) reachable(file, seen);
  }
  return seen;
}

describe("the modules a preview page fetches for its bridge", () => {
  it("are all named in its head, and nothing that is not there", () => {
    const named = new Set(previewBridgeModulePaths());
    expect(named.size).toBe(previewBridgeModulePaths().length);
    const needed = reachable(THEME_PREVIEW_BRIDGE_PATH);
    expect(needed.size).toBeGreaterThan(10);
    for (const path of needed) expect([...named]).toContain(path);
    for (const path of named) expect([...sources.keys()]).toContain(path);
  });

  it("are only fetched ahead by a Worker that is asked to", () => {
    const worker = (preloadBridge: boolean) =>
      themePreviewStartWorkerSource("preview", "./src/server.ts", {
        pinRequestSnapshot: true,
        ...(preloadBridge ? { preloadBridge } : {}),
      });
    expect(worker(true)).toContain(JSON.stringify(previewBridgePreloadLinks()));
    expect(worker(false)).not.toContain("modulepreload");
  });
});
