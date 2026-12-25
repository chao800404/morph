import { describe, expect, it, vi } from "vitest";
import {
  deriveThemeLayoutSections,
  deriveThemeRouteSections,
} from "./compiler/theme-route-sections";
import { STARTER_THEME_FILES } from "./starter-theme-files";
import { resolveThemeContentCapabilitiesFromFiles } from "./theme-content-capability-resolver";
import { deriveThemeSourceContract } from "./theme-source-contract";

vi.mock("./theme-content-capability-resolver", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("./theme-content-capability-resolver")
    >();
  return {
    ...actual,
    resolveThemeContentCapabilitiesFromFiles: vi.fn(
      actual.resolveThemeContentCapabilitiesFromFiles,
    ),
  };
});

const starter = STARTER_THEME_FILES.map(({ path, content }) => ({
  path,
  content,
}));
const home = starter.find((file) => file.path === "src/routes/index.tsx")!;
const pages = ["one", "two", "three"].map((name) => ({
  path: `src/routes/${name}.tsx`,
  content: home.content
    .replace('createFileRoute("/")', `createFileRoute("/${name}")`)
    .replaceAll('"starter-', `"${name}-`),
}));
const files = [...starter, ...pages];

describe("the cost of deriving the source contract", () => {
  it("scans the Theme once, however many routes it has", () => {
    const scan = vi.mocked(resolveThemeContentCapabilitiesFromFiles);
    scan.mockClear();
    const result = deriveThemeSourceContract(files);
    expect(scan).toHaveBeenCalledTimes(1);

    // The shared scan answers what each route's own would.
    const alone = [
      ...["src/routes/index.tsx", ...pages.map((page) => page.path)].flatMap(
        (path) => deriveThemeRouteSections(files, path).sections,
      ),
      ...deriveThemeLayoutSections(files).sections,
    ].map((section) => `${section.routeSourcePath}:${section.slotId}`);
    expect(alone.length).toBeGreaterThan(20);
    expect(
      result.contract.sections
        .map((section) => `${section.routeSourcePath}:${section.slotId}`)
        .sort(),
    ).toEqual(alone.sort());
  });
});
