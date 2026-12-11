// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D3 Hide (D5): a source write Core refuses for an Astro Theme's hidden
 * section is answered with its own code and the DAL's text, not as a
 * generic save failure with the code in front of the words. The real
 * handlers run; the store raises the DAL's refusal.
 */

const store = vi.hoisted(() => ({
  saveFile: vi.fn(),
  saveFilesBatch: vi.fn(),
  deleteFile: vi.fn(),
  getSourceGeneration: vi.fn(),
  listFiles: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(validator: Validator = (data) => data) {
    return {
      validator: (next: Validator) => builder(next),
      middleware: () => builder(validator),
      handler:
        (handler: Handler) =>
        ({ data }: { data: unknown }) =>
          handler({ data: validator(data), context: { user: { id: "u1" } } }),
    };
  }
  return { createServerFn: () => builder() };
});

vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: {},
}));

vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: store,
  themeRevisionStore: {},
}));

const {
  deleteStorefrontThemeFile,
  saveStorefrontThemeFile,
  saveStorefrontThemeFilesBatch,
} = await import("./storefront-theme-files.serverFn");

type Result = { success: boolean; error?: string; message: string };
const call = (fn: unknown, data: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

const theme = {
  storefrontId: "sf1",
  themeId: "th1",
  expectedSourceGeneration: 3,
};
const fileId = "00000000-0000-4000-8000-000000000001";

const UNGUARDED_TEXT =
  'The section "team" of the /about page is hidden, and after this change Morph could no longer keep it hidden (early-computation: its content is read before the page renders). Show it again first, or keep the mount guardable. Nothing was saved.';
const UNCONFIRMABLE_TEXT =
  "Morph cannot read this Theme's pages right now (parser timed out), so it cannot confirm that its hidden sections stay hidden after this change. Nothing was saved. Try again in a moment.";
const CHANGED_TEXT =
  "A section of this Theme was hidden or shown while this change was being checked. Nothing was saved. Try again.";

const REFUSALS = [
  ["THEME_HIDDEN_SECTION_UNGUARDED", UNGUARDED_TEXT],
  ["THEME_HIDDEN_SECTIONS_UNCONFIRMABLE", UNCONFIRMABLE_TEXT],
  ["CONFLICT_HIDDEN_SECTIONS_CHANGED", CHANGED_TEXT],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("a source write refused for a hidden Astro section", () => {
  it.each(REFUSALS)(
    "a file save answers %s with its own text",
    async (code, text) => {
      store.saveFile.mockRejectedValue(new Error(`${code}: ${text}`));
      const result = await call(saveStorefrontThemeFile, {
        ...theme,
        path: "src/pages/about.astro",
        content: "---\n---\n<p>About</p>",
        expectedFileId: fileId,
        expectedVersion: 1,
      });
      expect(result).toMatchObject({
        success: false,
        error: code,
        message: text,
      });
    },
  );

  it.each(REFUSALS)(
    "a batch save answers %s with its own text",
    async (code, text) => {
      store.saveFilesBatch.mockRejectedValue(new Error(`${code}: ${text}`));
      const result = await call(saveStorefrontThemeFilesBatch, {
        ...theme,
        files: [
          {
            path: "src/pages/about.astro",
            content: "---\n---\n<p>About</p>",
            expectedFileId: fileId,
            expectedVersion: 1,
          },
        ],
      });
      expect(result).toMatchObject({
        success: false,
        error: code,
        message: text,
      });
    },
  );

  it("a file deletion answers the refusal with its own text", async () => {
    store.deleteFile.mockRejectedValue(
      new Error(`THEME_HIDDEN_SECTION_UNGUARDED: ${UNGUARDED_TEXT}`),
    );
    const result = await call(deleteStorefrontThemeFile, {
      ...theme,
      path: "src/components/Team.astro",
      expectedFileId: fileId,
      expectedVersion: 1,
    });
    expect(result).toMatchObject({
      success: false,
      error: "THEME_HIDDEN_SECTION_UNGUARDED",
      message: UNGUARDED_TEXT,
    });
  });

  it("keeps any other failure a generic save failure", async () => {
    store.saveFile.mockRejectedValue(new Error("disk on fire"));
    const result = await call(saveStorefrontThemeFile, {
      ...theme,
      path: "src/pages/about.astro",
      content: "",
      expectedFileId: fileId,
      expectedVersion: 1,
    });
    expect(result.success).toBe(false);
    expect(result.error).not.toMatch(/HIDDEN_SECTION/);
  });
});
