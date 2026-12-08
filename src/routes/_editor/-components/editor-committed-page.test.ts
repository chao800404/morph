import { describe, expect, it } from "vitest";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  committedPageFromResponse,
  mergeRefreshedThemeFiles,
  withCommittedPage,
  type ThemeFilesSnapshot,
} from "./editor-committed-page";

const file = (path: string, version = 1): StorefrontThemeFileDTO => ({
  id: `file-${path}`,
  storefrontId: "storefront-1",
  themeId: "theme-1",
  path,
  content: `// ${path}`,
  mimeType: "text/tsx",
  isEntry: false,
  version,
  createdAt: "2026-10-31T00:00:00.000Z",
  updatedAt: "2026-10-31T00:00:00.000Z",
});

const snapshot = (
  sourceGeneration: number,
  paths: string[],
): ThemeFilesSnapshot => ({
  files: paths.map((path) => file(path)),
  tree: [],
  sourceGeneration,
});

const response = (overrides: Record<string, unknown> = {}) => ({
  routePath: "/added",
  sourcePath: "src/routes/added.tsx",
  sourceGeneration: 4,
  file: file("src/routes/added.tsx"),
  ...overrides,
});

describe("committedPageFromResponse", () => {
  it("reads a complete server response, keeping the file the server wrote", () => {
    const committed = committedPageFromResponse(response(), 3);
    expect(committed).toMatchObject({
      routePath: "/added",
      sourcePath: "src/routes/added.tsx",
      sourceGeneration: 4,
      expectedSourceGeneration: 3,
    });
    expect(committed?.file.id).toBe("file-src/routes/added.tsx");
    expect(committed?.file.version).toBe(1);
  });

  it("does not trust a response that omits the file, names another file, or has no expected generation", () => {
    expect(committedPageFromResponse(response({ file: undefined }), 3)).toBeNull();
    expect(
      committedPageFromResponse(
        response({ file: file("src/routes/other.tsx") }),
        3,
      ),
    ).toBeNull();
    expect(
      committedPageFromResponse(
        response({ file: { ...file("src/routes/added.tsx"), id: undefined } }),
        3,
      ),
    ).toBeNull();
    expect(committedPageFromResponse(response(), undefined)).toBeNull();
    expect(
      committedPageFromResponse(response({ sourceGeneration: "4" }), 3),
    ).toBeNull();
  });
});

describe("withCommittedPage", () => {
  const committed = committedPageFromResponse(response(), 3)!;

  it("lists the page and moves the generation when the list is exactly the one the write was held to", () => {
    const current = snapshot(3, ["src/routes/index.tsx"]);
    const next = withCommittedPage(current, committed)!;
    expect(next.sourceGeneration).toBe(4);
    expect(next.files.map((entry) => entry.path)).toEqual([
      "src/routes/index.tsx",
      "src/routes/added.tsx",
    ]);
    const routes = next.tree[0]!.children![0]!;
    expect(routes.name).toBe("routes");
    expect(routes.children!.map((node) => node.name)).toEqual([
      "added.tsx",
      "index.tsx",
    ]);
    // The list the editor held is not mutated.
    expect(current.files).toHaveLength(1);
    expect(current.sourceGeneration).toBe(3);
  });

  it("leaves a list from another generation alone (another tab already moved it on)", () => {
    expect(
      withCommittedPage(
        snapshot(5, ["src/routes/index.tsx", "src/routes/added.tsx"]),
        committed,
      ),
    ).toBeNull();
    expect(
      withCommittedPage(snapshot(2, ["src/routes/index.tsx"]), committed),
    ).toBeNull();
    expect(withCommittedPage(undefined, committed)).toBeNull();
  });

  it("does not list a path twice or move a generation backwards", () => {
    expect(
      withCommittedPage(
        snapshot(3, ["src/routes/index.tsx", "src/routes/added.tsx"]),
        committed,
      ),
    ).toBeNull();
    const stale = committedPageFromResponse(
      response({ sourceGeneration: 3 }),
      3,
    )!;
    expect(
      withCommittedPage(snapshot(3, ["src/routes/index.tsx"]), stale),
    ).toBeNull();
  });
});

describe("mergeRefreshedThemeFiles", () => {
  const held = snapshot(4, ["src/routes/index.tsx", "src/routes/added.tsx"]);

  it("drops a list that was read before the write and arrives after it", () => {
    const late = snapshot(3, ["src/routes/index.tsx"]);
    expect(mergeRefreshedThemeFiles(held, late, 4)).toBe(held);
    expect(mergeRefreshedThemeFiles(held, late)).toBe(held);
  });

  it("takes a list at the same generation, whole", () => {
    const fresh = snapshot(4, ["src/routes/index.tsx", "src/routes/added.tsx"]);
    expect(mergeRefreshedThemeFiles(held, fresh, 4)).toBe(fresh);
  });

  it("takes a newer list as the server's own state, including a page another tab has removed", () => {
    const newer = snapshot(6, ["src/routes/index.tsx"]);
    expect(mergeRefreshedThemeFiles(held, newer, 4)).toBe(newer);
  });

  it("takes the incoming list when nothing is held", () => {
    const incoming = snapshot(2, ["src/routes/index.tsx"]);
    expect(mergeRefreshedThemeFiles(undefined, incoming, 4)).toBe(incoming);
  });
});
