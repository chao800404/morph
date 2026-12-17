import { describe, expect, it } from "vitest";

import {
  describeThemeSourceChanges,
  describeContentChanges,
  describeUnpublishedChanges,
  publishedFileStates,
  type PublishedFileState,
} from "./unpublished-changes";

const file = (path: string, content: string) => ({ path, content });
const snapshot = (entries: [string, string][]) =>
  new Map<string, PublishedFileState>(
    entries.map(([path, content]) => [path, { kind: "text", content }]),
  );

describe("describeThemeSourceChanges", () => {
  const published = snapshot([
    ["src/app.tsx", "a"],
    ["src/hero.tsx", "b"],
  ]);

  it("reports no change when the working source matches what shipped", () => {
    expect(
      describeThemeSourceChanges(
        [file("src/app.tsx", "a"), file("src/hero.tsx", "b")],
        published,
      ),
    ).toEqual({ changed: false });
  });

  it("stays unchanged however the files are ordered", () => {
    expect(
      describeThemeSourceChanges(
        [file("src/hero.tsx", "b"), file("src/app.tsx", "a")],
        published,
      ).changed,
    ).toBe(false);
  });

  it("names the file that differs", () => {
    expect(
      describeThemeSourceChanges(
        [file("src/app.tsx", "a"), file("src/hero.tsx", "CHANGED")],
        published,
      ),
    ).toEqual({ changed: true, reason: "modified", path: "src/hero.tsx" });
  });

  it("names a file that was added", () => {
    expect(
      describeThemeSourceChanges(
        [
          file("src/app.tsx", "a"),
          file("src/hero.tsx", "b"),
          file("src/new.tsx", "c"),
        ],
        published,
      ),
    ).toEqual({ changed: true, reason: "added", path: "src/new.tsx" });
  });

  it("names a file that was deleted", () => {
    expect(
      describeThemeSourceChanges([file("src/app.tsx", "a")], published),
    ).toEqual({ changed: true, reason: "removed", path: "src/hero.tsx" });
  });

  it("catches a rename, where the count alone would not", () => {
    // Same number of files, none matching by name. Comparing sizes only would
    // call this unchanged and leave a rename unpublishable.
    expect(
      describeThemeSourceChanges(
        [file("src/app.tsx", "a"), file("src/renamed.tsx", "b")],
        published,
      ).changed,
    ).toBe(true);
  });

  describe("with no published snapshot", () => {
    it("treats a theme that has never shipped as fully unpublished", () => {
      // The old test asked whether any file had version > 1 — "was ever
      // edited", which never becomes false again, so Publish stayed lit
      // forever once a snapshot was missing.
      expect(
        describeThemeSourceChanges([file("src/app.tsx", "a")], null),
      ).toEqual({ changed: true, reason: "never-published" });
    });

    it("still reports a brand new theme as publishable", () => {
      // Every file is at version 1 here. The old test called that "no
      // changes", which disabled Publish on a store that had never gone live.
      expect(
        describeThemeSourceChanges(
          [file("src/app.tsx", "a"), file("src/hero.tsx", "b")],
          null,
        ).changed,
      ).toBe(true);
    });

    it("has nothing to publish when there are no files at all", () => {
      expect(describeThemeSourceChanges([], null)).toEqual({ changed: false });
    });
  });
});

describe("describeUnpublishedChanges", () => {
  it("says which file would ship", () => {
    expect(
      describeUnpublishedChanges(
        { changed: true, reason: "modified", path: "src/hero.tsx" },
        { changed: false },
      ),
    ).toBe("Edited src/hero.tsx");
  });

  it("credits a content-only edit when the source is untouched", () => {
    expect(
      describeUnpublishedChanges(
        { changed: false },
        { changed: true, reason: "page" },
      ),
    ).toBe("Page content edited");
  });

  it("names a shared layout edit as such", () => {
    expect(
      describeUnpublishedChanges(
        { changed: false },
        { changed: true, reason: "layout" },
      ),
    ).toBe("Shared layout edited");
  });

  it("says so plainly when there is nothing to publish", () => {
    expect(
      describeUnpublishedChanges({ changed: false }, { changed: false }),
    ).toBe("Nothing to publish");
  });
});

describe("an unresolved snapshot", () => {
  it("does not report every file as newly added", () => {
    // A revision stored against R2 keeps its files behind a manifest and
    // leaves `snapshot` empty. Treated as a real published state, the first
    // file compares as "added" and Publish stays lit on a store where nothing
    // changed. The caller passes null for this, and null means "never
    // published" — which is at least honest about what is known.
    const empty = new Map<string, PublishedFileState>();

    expect(
      describeThemeSourceChanges(
        [{ path: "src/app.tsx", content: "a" }],
        empty,
      ),
    ).toEqual({ changed: true, reason: "added", path: "src/app.tsx" });
  });
});

/**
 * Binary files compare by digest: the bytes a revision records by reference.
 * Without them, an image uploaded, replaced or removed after publishing left
 * Publish unlit — the editor said "Nothing to publish" while the storefront
 * still served the old bytes.
 */
describe("describeThemeSourceChanges with binary files", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const image = (digest: string) => ({ path: "public/hero.png", digest });
  const published = publishedFileStates([
    {
      path: "src/app.tsx",
      content: "a",
      mimeType: "text/typescript",
      isEntry: true,
    },
    {
      path: "public/hero.png",
      encoding: "binary",
      blobDigest: A,
      sizeBytes: 10,
      mimeType: "image/png",
      isEntry: false,
    },
  ]);

  it("reports no change when the bytes are the ones published", () => {
    expect(
      describeThemeSourceChanges(
        [file("src/app.tsx", "a"), image(A)],
        published,
      ),
    ).toEqual({ changed: false });
  });

  it("reports a replaced image as edited", () => {
    expect(
      describeThemeSourceChanges(
        [file("src/app.tsx", "a"), image(B)],
        published,
      ),
    ).toEqual({ changed: true, reason: "modified", path: "public/hero.png" });
  });

  it("reports an image uploaded since publishing as added", () => {
    expect(
      describeThemeSourceChanges(
        [
          file("src/app.tsx", "a"),
          image(A),
          { path: "public/logo.png", digest: B },
        ],
        published,
      ),
    ).toEqual({ changed: true, reason: "added", path: "public/logo.png" });
  });

  it("reports an image removed since publishing as removed", () => {
    expect(
      describeThemeSourceChanges([file("src/app.tsx", "a")], published),
    ).toEqual({ changed: true, reason: "removed", path: "public/hero.png" });
  });

  it("reports a path that changed kind as edited, whatever its value", () => {
    // The digest spelled as text is still not the published image.
    expect(
      describeThemeSourceChanges(
        [file("src/app.tsx", "a"), file("public/hero.png", A)],
        published,
      ),
    ).toEqual({ changed: true, reason: "modified", path: "public/hero.png" });
    expect(
      describeThemeSourceChanges(
        [{ path: "src/app.tsx", digest: A }, image(A)],
        published,
      ),
    ).toEqual({ changed: true, reason: "modified", path: "src/app.tsx" });
  });
});

describe("publishedFileStates", () => {
  it("reads an unresolved, empty snapshot as none at all", () => {
    expect(publishedFileStates([])).toBeNull();
    expect(publishedFileStates(undefined)).toBeNull();
  });
});

describe("describeContentChanges", () => {
  const live = (id: string) => ({
    id,
    draftRevisionId: `${id}-r1`,
    publishedRevisionId: `${id}-r1`,
  });
  const drafted = (id: string) => ({
    id,
    draftRevisionId: `${id}-r2`,
    publishedRevisionId: `${id}-r1`,
  });

  it("has nothing to publish when the page and the layout are both live", () => {
    expect(
      describeContentChanges({ page: live("index"), layout: live("layout") }),
    ).toEqual({ changed: false });
  });

  it("reports the page's own draft", () => {
    expect(
      describeContentChanges({
        page: drafted("index"),
        layout: live("layout"),
      }),
    ).toEqual({ changed: true, reason: "page" });
  });

  it("reports a layout draft, which the page's publish seals too", () => {
    // A Header edit alone used to leave Publish off and the status at
    // "Published", while the storefront kept the old Header.
    expect(
      describeContentChanges({
        page: live("index"),
        layout: drafted("layout"),
      }),
    ).toEqual({ changed: true, reason: "layout" });
  });

  it("reports a layout that has a draft and was never published", () => {
    expect(
      describeContentChanges({
        page: live("index"),
        layout: { id: "layout", draftRevisionId: "layout-r1" },
      }),
    ).toEqual({ changed: true, reason: "layout" });
  });

  it("does not count a layout with no draft at all", () => {
    expect(
      describeContentChanges({
        page: live("index"),
        layout: {
          id: "layout",
          draftRevisionId: null,
          publishedRevisionId: null,
        },
      }),
    ).toEqual({ changed: false });
  });

  it("does not count the layout twice when it is the page being published", () => {
    expect(
      describeContentChanges({
        page: live("layout"),
        layout: drafted("layout"),
      }),
    ).toEqual({ changed: false });
  });

  it("works with no layout template", () => {
    expect(
      describeContentChanges({ page: live("index"), layout: undefined }),
    ).toEqual({ changed: false });
  });
});

// #218: the route document created empty on first use has no draft revision.
// Left behind by a refused first write, it must not light Publish.
describe("a route document created empty", () => {
  it("is not an unpublished change, whether its published revision reads null or is absent", () => {
    expect(
      describeContentChanges({
        page: {
          id: "route-doc",
          draftRevisionId: null,
          publishedRevisionId: null,
        },
        layout: null,
      }),
    ).toEqual({ changed: false });
    expect(
      describeContentChanges({
        page: { id: "route-doc", draftRevisionId: null },
        layout: null,
      }),
    ).toEqual({ changed: false });
  });

  it("is an unpublished change once a write gives it a draft revision", () => {
    expect(
      describeContentChanges({
        page: {
          id: "route-doc",
          draftRevisionId: "rev-1",
          publishedRevisionId: null,
        },
        layout: null,
      }),
    ).toEqual({ changed: true, reason: "page" });
  });
});

describe("collection items waiting for a site publish", () => {
  it("names them when nothing else changed", () => {
    expect(
      describeUnpublishedChanges({ changed: false }, { changed: false }, true),
    ).toBe("Collection items changed");
  });

  it("leaves a source or content change as the reason", () => {
    expect(
      describeUnpublishedChanges(
        { changed: true, reason: "modified", path: "src/a.tsx" },
        { changed: false },
        true,
      ),
    ).toBe("Edited src/a.tsx");
    expect(
      describeUnpublishedChanges(
        { changed: false },
        { changed: true, reason: "page" },
        true,
      ),
    ).toBe("Page content edited");
  });
});
