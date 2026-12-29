// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { StorefrontThemeWorkspaceEntryDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { resolveThemeFramework } from "../theme-framework";
import { astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import {
  themePreviewEntry,
  themePreviewWorkspaceInput,
} from "./theme-preview-workspace-files";

/**
 * Whether a Live Preview needs the Theme's entry file is its framework's to
 * say. A Start Theme is started from it and refused without one; an Astro
 * site is started from its config, and marks no file as an entry at all.
 */

const source = (
  path: string,
  content: string,
  isEntry = false,
): StorefrontThemeWorkspaceEntryDTO => ({
  id: path,
  storefrontId: "s",
  themeId: "t",
  path,
  content,
  mimeType: "text/plain",
  isEntry,
  version: 1,
  createdAt: "now",
  updatedAt: "now",
});

const noRead = async (): Promise<Uint8Array> => {
  throw new Error("no binary file is read here");
};

/** An Astro project as it is saved: no file is its entry. */
const astroSite = () =>
  themePreviewWorkspaceInput(
    astroThemeFiles().map((file) => source(file.path, file.content)),
    noRead,
  );

describe("the entry a Live Preview starts from", () => {
  it("is not needed by an Astro site, which is planned without one", () => {
    const workspace = astroSite();
    expect(workspace.entry).toBeNull();
    const astro = resolveThemeFramework("astro", { astroThemes: true });

    expect(themePreviewEntry(workspace.entry, astro, workspace.files)).toEqual({
      ok: true,
      entry: null,
    });
    // The step after the check: the workspace the dev server runs in.
    if (!astro.ok) throw new Error(astro.message);
    const plan = astro.framework.planWorkspace({
      files: workspace.files,
      entry: null,
      buildId: "preview-1",
      approvedDependencies: new Set(),
      mode: "preview-server",
    });
    expect(plan.ok, plan.ok ? "" : plan.errorMessage).toBe(true);
  });

  it.each([
    ["its home route", ["src/routes/__root.tsx", "src/routes/index.tsx", "src/routes/about/index.tsx"], "src/routes/index.tsx"],
    ["its root route when home is in a group", ["src/routes/(main)/index.tsx", "src/routes/__root.tsx"], "src/routes/__root.tsx"],
    ["an app/ source folder", ["app/routes/__root.tsx", "app/routes/index.tsx"], "app/routes/index.tsx"],
    ["a lone root route", ["src/routes/__root.jsx"], "src/routes/__root.jsx"],
    ["the directory with the root route, not one that only looks like it", ["src/routes/index.tsx", "app/routes/__root.tsx", "app/routes/index.tsx"], "app/routes/index.tsx"],
    ["the root's directory when only another has an index", ["src/routes/__root.tsx", "app/routes/index.tsx"], "src/routes/__root.tsx"],
    ["a directory of its own naming", ["src/custom/__root.tsx", "src/custom/index.tsx"], "src/custom/index.tsx"],
  ])("an imported Start site that marks none starts from %s", (_name, paths, entry) => {
    const workspace = themePreviewWorkspaceInput(
      paths.map((path) => source(path, "export default 1;")),
      noRead,
    );
    const start = resolveThemeFramework(null, { astroThemes: true });
    expect(workspace.entry).toBeNull();
    expect(themePreviewEntry(workspace.entry, start, workspace.files)).toEqual({ ok: true, entry });
  });

  it("of two directories with a root route, starts from the one the project's config names", () => {
    const start = resolveThemeFramework(null, { astroThemes: true });
    const entryWith = (config: string) =>
      themePreviewEntry(null, start, [
        { path: "src/routes/__root.tsx", content: "" },
        { path: "app/routes/__root.tsx", content: "" },
        { path: "src/pages/__root.tsx", content: "" },
        { path: "vite.config.ts", content: config },
      ]);
    expect(entryWith("tanstackStart()")).toEqual({ ok: true, entry: "src/routes/__root.tsx" });
    expect(entryWith('tanstackStart({ srcDirectory: "app" })')).toEqual({ ok: true, entry: "app/routes/__root.tsx" });
    expect(entryWith("tanstackStart({ router: { routesDirectory: './pages' } })")).toEqual({ ok: true, entry: "src/pages/__root.tsx" });
  });

  it("is still required of a Start Theme, and refused when it has none", () => {
    const workspace = themePreviewWorkspaceInput(
      [source("src/lib/site.ts", "export default 1;")],
      noRead,
    );
    const start = resolveThemeFramework(null, { astroThemes: true });

    expect(themePreviewEntry(workspace.entry, start, workspace.files)).toEqual({ ok: false });
    // Nor does Start's planner start without one, whoever asks it.
    if (!start.ok) throw new Error(start.message);
    expect(
      start.framework.planWorkspace({
        files: workspace.files,
        entry: null,
        buildId: "preview-1",
        approvedDependencies: new Set(),
        mode: "preview-server",
      }),
    ).toMatchObject({
      ok: false,
      errorMessage: expect.stringContaining("THEME_ENTRY_MISSING"),
    });
  });

  it("is passed through where the Theme has one", () => {
    const workspace = themePreviewWorkspaceInput(
      [source("src/routes/index.tsx", "export default 1;", true)],
      noRead,
    );
    expect(
      themePreviewEntry(
        workspace.entry,
        resolveThemeFramework("tanstack-start", { astroThemes: true }),
        workspace.files,
      ),
    ).toEqual({ ok: true, entry: "src/routes/index.tsx" });
  });

  it("keeps the requirement for a framework this server cannot serve", () => {
    const workspace = astroSite();
    // Astro where the server has not turned it on, and a value that names
    // no framework: neither decides that the check does not apply.
    expect(
      themePreviewEntry(
        workspace.entry,
        resolveThemeFramework("astro", { astroThemes: false }),
        workspace.files,
      ),
    ).toEqual({ ok: false });
    expect(
      themePreviewEntry(
        workspace.entry,
        resolveThemeFramework("not-a-framework", { astroThemes: true }),
        workspace.files,
      ),
    ).toEqual({ ok: false });
  });
});
