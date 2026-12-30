import { describe, expect, it } from "vitest";

import { GENERATED_PREVIEW_BRIDGE_SOURCES } from "./preview-bridge-sources.generated";
import { themePreviewBridgeEntrySource } from "./theme-preview-bridge-entry";

describe("what the bridge takes from its runtime", () => {
  // A name the bundle does not export stops the whole bridge from loading in
  // a browser, and nothing before that says so.
  it("is all exported by the bundle", () => {
    const entry = themePreviewBridgeEntrySource();
    const wanted = /import \{([^}]*)\} from "\.\/preview\/preview-runtime"/
      .exec(entry)![1]!
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name && !name.startsWith("type "));
    const exported = new Set(
      [
        ...GENERATED_PREVIEW_BRIDGE_SOURCES[0]!.content.matchAll(
          /^export \{([^}]*)\};?$/gm,
        ),
      ].flatMap((match) =>
        match[1]!.split(",").map((name) => name.trim().split(" as ").at(-1)),
      ),
    );
    expect(wanted.length).toBeGreaterThan(30);
    expect(wanted.filter((name) => !exported.has(name))).toEqual([]);
  });
});
