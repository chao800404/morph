// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: null as { user: { id: string; role: string } } | null,
}));
const dal = vi.hoisted(() => ({
  getActive: vi.fn(),
  readRevisionTextFile: vi.fn(),
  readPublishedSectionProps: vi.fn(),
}));

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  type Validator = (data: unknown) => unknown;
  type Middleware = {
    options: {
      server: (args: {
        next: (options?: { context?: object }) => Promise<unknown>;
        context: object;
      }) => Promise<unknown>;
    };
  };
  type Handler = (args: { data: unknown; context: object }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middlewares: readonly Middleware[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middlewares),
      middleware: (next: readonly Middleware[]) =>
        builder(validator, [...middlewares, ...next]),
      handler:
        (handler: Handler) =>
        async ({ data }: { data: unknown }) => {
          const validated = validator(data);
          const run = async (
            index: number,
            context: object,
          ): Promise<unknown> =>
            index === middlewares.length
              ? handler({ data: validated, context })
              : middlewares[index]!.options.server({
                  context,
                  next: (options) =>
                    run(index + 1, { ...context, ...options?.context }),
                });
          return run(0, {});
        },
    };
  }
  return { ...actual, createServerFn: () => builder() };
});
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => new Request("http://localhost/_serverFn/x"),
}));
vi.mock("../auth/helpers", () => ({
  getAuthWithAdmin: () => ({
    api: { getSession: async () => state.session },
  }),
}));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/lib/storefront/dal/storefront-release.dal", () => ({
  storefrontReleaseDal: { getActive: dal.getActive },
}));
vi.mock("@/lib/storefront/dal/storefront-content-publication.dal", () => ({
  storefrontContentPublicationDal: {
    readPublishedSectionProps: dal.readPublishedSectionProps,
  },
}));
vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeRevisionStore: { readRevisionTextFile: dal.readRevisionTextFile },
}));

const { readPublishedSection, readPublishedThemeFile } =
  await import("./published-content.serverFn");

const release = {
  id: "release",
  themeId: "theme",
  sourceRevisionId: "revision",
  contentPublicationId: "publication",
};
const asked = { storefrontId: "store", themeId: "theme", releaseId: "release" };
const file = { ...asked, path: "src/pages/index.astro" };
const section = { ...asked, templateId: "template", sectionId: "hero" };

beforeEach(() => {
  vi.clearAllMocks();
  state.session = { user: { id: "admin", role: "admin" } };
  dal.getActive.mockResolvedValue(release);
  dal.readRevisionTextFile.mockResolvedValue("<h1>Old</h1>");
  dal.readPublishedSectionProps.mockResolvedValue({ heading: "Old" });
});

describe("the published content of the editor's fields", () => {
  it("reads the file the live release was made from", async () => {
    await expect(readPublishedThemeFile({ data: file })).resolves.toMatchObject(
      {
        success: true,
        data: { content: "<h1>Old</h1>" },
      },
    );
    expect(dal.readRevisionTextFile).toHaveBeenCalledWith(
      "store",
      "theme",
      "revision",
      "src/pages/index.astro",
    );
  });

  it("reads a section's values from the release's publication", async () => {
    await expect(
      readPublishedSection({ data: section }),
    ).resolves.toMatchObject({
      success: true,
      data: { props: '{"heading":"Old"}' },
    });
    expect(dal.readPublishedSectionProps).toHaveBeenCalledWith({
      publicationId: "publication",
      themeId: "theme",
      templateId: "template",
      sectionId: "hero",
    });
  });

  it("answers nothing for another release or another Theme", async () => {
    for (const other of [
      { ...release, id: "newer" },
      { ...release, themeId: "other" },
      null,
    ]) {
      dal.getActive.mockResolvedValue(other);
      await expect(
        readPublishedThemeFile({ data: file }),
      ).resolves.toMatchObject({ success: false, error: "NOT_FOUND" });
      await expect(
        readPublishedSection({ data: section }),
      ).resolves.toMatchObject({ success: false, error: "NOT_FOUND" });
    }
    expect(dal.readRevisionTextFile).not.toHaveBeenCalled();
    expect(dal.readPublishedSectionProps).not.toHaveBeenCalled();
  });

  it("is for an admin only, and for a path of the Theme", async () => {
    await expect(
      readPublishedThemeFile({ data: { ...file, path: "../secret" } }),
    ).resolves.toMatchObject({ success: false });
    state.session = null;
    await expect(readPublishedThemeFile({ data: file })).rejects.toThrow();
    await expect(readPublishedSection({ data: section })).rejects.toThrow();
    expect(dal.getActive).not.toHaveBeenCalled();
  });
});
