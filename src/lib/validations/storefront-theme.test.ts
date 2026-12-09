import { describe, expect, it } from "vitest";
import {
  prepareInitialStorefrontThemeTemplateDraftInputSchema,
  promoteStorefrontThemeTextInputSchema,
  publishStorefrontThemeTemplateInputSchema,
  renameStorefrontThemeSectionInputSchema,
  reorderStorefrontThemeSectionsInputSchema,
  storefrontThemeEditorSearchSchema,
  storefrontThemePreviewSearchSchema,
  updateStorefrontThemeSectionPropsInputSchema,
  updateStorefrontThemeRenderPolicyInputSchema,
} from "./storefront-theme";
import {
  createThemeRevisionInputSchema,
  deleteThemeFileInputSchema,
  rollbackThemeRevisionInputSchema,
  createThemePageInputSchema,
  saveThemeFileInputSchema,
  saveThemeFilesBatchInputSchema,
  syncAddedPagePreviewInputSchema,
} from "./storefront-theme-file";
import { storefrontPageDocumentSchema } from "./storefront-page";

describe("versioned rendering draft input", () => {
  const input = () => ({
    storefrontId: crypto.randomUUID(),
    themeId: crypto.randomUUID(),
    templateId: crypto.randomUUID(),
    expectedDraftGeneration: 1,
    expectedSourceGeneration: 1,
    setting: { scope: "page", policy: { mode: "inherit" } },
  });

  it("preserves declared policy fields in the stored document instead of stripping them", () => {
    const document = {
      version: 1,
      renderPolicy: { mode: "isr", revalidateSeconds: 60 },
      sections: [],
    };
    expect(storefrontPageDocumentSchema.parse(document)).toEqual(document);
    const layout = {
      version: 1,
      websiteRenderPolicy: { mode: "ssr" },
      sections: [],
    };
    expect(storefrontPageDocumentSchema.parse(layout)).toEqual(layout);
  });

  it.each(["expectedDraftGeneration", "expectedSourceGeneration"])(
    "requires the %s concurrency guard",
    (field) => {
      const data: Record<string, unknown> = input();
      delete data[field];
      expect(
        updateStorefrontThemeRenderPolicyInputSchema.safeParse(data).success,
      ).toBe(false);
      data[field] = 0;
      expect(
        updateStorefrontThemeRenderPolicyInputSchema.safeParse(data).success,
      ).toBe(false);
    },
  );

  it("does not accept inherit as a website policy or arbitrary native plugin options", () => {
    expect(
      updateStorefrontThemeRenderPolicyInputSchema.safeParse({
        ...input(),
        setting: { scope: "website", policy: { mode: "inherit" } },
      }).success,
    ).toBe(false);
    expect(
      updateStorefrontThemeRenderPolicyInputSchema.safeParse({
        ...input(),
        setting: {
          scope: "page",
          policy: { mode: "ssg", prerender: { enabled: true } },
        },
      }).success,
    ).toBe(false);
  });

  it("keeps actor, publication and executable config out of the request contract", () => {
    const data = input();
    expect(
      updateStorefrontThemeRenderPolicyInputSchema.parse({
        ...data,
        createdBy: "someone-else",
        publish: true,
        vite: "execute-me",
      }),
    ).toEqual(data);
  });
});

describe("initial template draft preparation", () => {
  const input = () => ({
    storefrontId: crypto.randomUUID(),
    themeId: crypto.randomUUID(),
    templateId: crypto.randomUUID(),
    expectedDraftGeneration: 1,
    expectedSourceGeneration: 1,
  });

  it("accepts only an explicit UUID when preparing an existing draft", () => {
    const expectedDraftRevisionId = crypto.randomUUID();
    expect(
      prepareInitialStorefrontThemeTemplateDraftInputSchema.parse({
        ...input(),
        expectedDraftRevisionId,
      }).expectedDraftRevisionId,
    ).toBe(expectedDraftRevisionId);
    for (const value of [null, "", "not-a-revision"]) {
      expect(
        prepareInitialStorefrontThemeTemplateDraftInputSchema.safeParse({
          ...input(),
          expectedDraftRevisionId: value,
        }).success,
      ).toBe(false);
    }
  });

  it("does not accept a client document or actor override", () => {
    const data = input();
    expect(
      prepareInitialStorefrontThemeTemplateDraftInputSchema.parse({
        ...data,
        document: { version: 1, sections: [] },
        createdBy: "another-user",
      }),
    ).toEqual(data);
  });

  it.each(["expectedDraftGeneration", "expectedSourceGeneration"] as const)(
    "requires the %s CAS precondition",
    (field) => {
      const data: Record<string, unknown> = input();
      delete data[field];
      expect(
        prepareInitialStorefrontThemeTemplateDraftInputSchema.safeParse(data)
          .success,
      ).toBe(false);
      data[field] = 0;
      expect(
        prepareInitialStorefrontThemeTemplateDraftInputSchema.safeParse(data)
          .success,
      ).toBe(false);
    },
  );
});

describe("storefront theme editor search", () => {
  it("keeps legacy template type links compatible", () => {
    expect(
      storefrontThemeEditorSearchSchema.parse({
        template: "index",
        viewport: "desktop",
      }),
    ).toMatchObject({ template: "index", viewport: "desktop" });
  });

  it("accepts a unique template identity", () => {
    const templateId = crypto.randomUUID();
    expect(
      storefrontThemeEditorSearchSchema.parse({
        template: "product",
        templateId,
        viewport: "tablet",
      }).templateId,
    ).toBe(templateId);
  });

  it("normalizes a shareable canvas width", () => {
    expect(
      storefrontThemeEditorSearchSchema.parse({
        template: "index",
        viewport: "desktop",
        canvasWidth: "1024",
      }).canvasWidth,
    ).toBe(1024);

    expect(
      storefrontThemeEditorSearchSchema.parse({
        template: "index",
        viewport: "desktop",
        canvasWidth: "200",
      }).canvasWidth,
    ).toBeUndefined();
  });

  it("keeps a source route selection in the editor URL", () => {
    expect(
      storefrontThemeEditorSearchSchema.parse({
        template: "page",
        routePath: "/about",
        viewport: "desktop",
      }).routePath,
    ).toBe("/about");
  });
});

describe("storefront theme preview search", () => {
  it("requires an exact template identity and bounded viewport height", () => {
    const templateId = crypto.randomUUID();
    const previewSession = crypto.randomUUID();
    const editorOrigin = "https://editor.example.com";

    expect(
      storefrontThemePreviewSearchSchema.parse({
        templateId,
        viewportHeight: "900",
        editorOrigin,
        previewSession,
      }),
    ).toEqual({
      templateId,
      viewportHeight: 900,
      editorOrigin,
      previewSession,
    });
    expect(() =>
      storefrontThemePreviewSearchSchema.parse({
        templateId: "index",
        viewportHeight: 900,
        editorOrigin,
        previewSession,
      }),
    ).toThrow();
    expect(() =>
      storefrontThemePreviewSearchSchema.parse({
        templateId,
        viewportHeight: 30_000,
        editorOrigin,
        previewSession,
      }),
    ).toThrow();
    expect(() =>
      storefrontThemePreviewSearchSchema.parse({
        templateId,
        viewportHeight: 900,
        editorOrigin: "https://editor.example.com/path",
        previewSession,
      }),
    ).toThrow();
    expect(() =>
      storefrontThemePreviewSearchSchema.parse({
        templateId,
        viewportHeight: 900,
        editorOrigin,
        previewSession: "predictable-session",
      }),
    ).toThrow();
  });

  it("accepts an optional source route for page-specific previews", () => {
    const templateId = crypto.randomUUID();
    const previewSession = crypto.randomUUID();
    expect(
      storefrontThemePreviewSearchSchema.parse({
        templateId,
        routePath: "/about",
        viewportHeight: 900,
        editorOrigin: "https://editor.example.com",
        previewSession,
      }).routePath,
    ).toBe("/about");
  });
});

describe("publish storefront theme template input schema", () => {
  it("requires valid UUIDs for all IDs, valid expectedDraftGeneration, and valid expectedReleaseGeneration", () => {
    const valid = {
      storefrontId: "11111111-1111-4111-8111-111111111111",
      themeId: "22222222-2222-4222-8222-222222222222",
      templateId: "33333333-3333-4333-8333-333333333333",
      sourceRevisionId: "44444444-4444-4444-8444-444444444444",
      themeBuildId: "66666666-6666-4666-8666-666666666666",
      expectedDraftRevisionId: "55555555-5555-4555-8555-555555555555",
      expectedDraftGeneration: 1,
      expectedReleaseGeneration: 1,
    };

    expect(publishStorefrontThemeTemplateInputSchema.parse(valid)).toEqual(
      valid,
    );

    // Content-only publish may omit source/build IDs and reuse the active release.
    expect(
      publishStorefrontThemeTemplateInputSchema.parse({
        storefrontId: "11111111-1111-4111-8111-111111111111",
        themeId: "22222222-2222-4222-8222-222222222222",
        templateId: "33333333-3333-4333-8333-333333333333",
        expectedDraftRevisionId: "55555555-5555-4555-8555-555555555555",
        expectedDraftGeneration: 1,
        expectedReleaseGeneration: 1,
      }),
    ).toMatchObject({
      expectedDraftRevisionId: "55555555-5555-4555-8555-555555555555",
    });

    // The confirmed scope: a layout revision, or null for this page only.
    expect(
      publishStorefrontThemeTemplateInputSchema.parse({
        ...valid,
        expectedSharedLayoutRevisionId: null,
      }).expectedSharedLayoutRevisionId,
    ).toBeNull();
    expect(
      publishStorefrontThemeTemplateInputSchema.parse({
        ...valid,
        expectedSharedLayoutRevisionId: "77777777-7777-4777-8777-777777777777",
      }).expectedSharedLayoutRevisionId,
    ).toBe("77777777-7777-4777-8777-777777777777");
    expect(() =>
      publishStorefrontThemeTemplateInputSchema.parse({
        ...valid,
        expectedSharedLayoutRevisionId: "not-a-revision",
      }),
    ).toThrow();

    // Missing expectedDraftRevisionId
    expect(() =>
      publishStorefrontThemeTemplateInputSchema.parse({
        storefrontId: "11111111-1111-4111-8111-111111111111",
        themeId: "22222222-2222-4222-8222-222222222222",
        templateId: "33333333-3333-4333-8333-333333333333",
        sourceRevisionId: "44444444-4444-4444-8444-444444444444",
        expectedDraftGeneration: 1,
        expectedReleaseGeneration: 1,
      }),
    ).toThrow();

    // Missing expectedDraftGeneration
    expect(() =>
      publishStorefrontThemeTemplateInputSchema.parse({
        storefrontId: "11111111-1111-4111-8111-111111111111",
        themeId: "22222222-2222-4222-8222-222222222222",
        templateId: "33333333-3333-4333-8333-333333333333",
        sourceRevisionId: "44444444-4444-4444-8444-444444444444",
        expectedDraftRevisionId: "55555555-5555-4555-8555-555555555555",
        expectedReleaseGeneration: 1,
      }),
    ).toThrow();

    // Missing expectedReleaseGeneration
    expect(() =>
      publishStorefrontThemeTemplateInputSchema.parse({
        storefrontId: "11111111-1111-4111-8111-111111111111",
        themeId: "22222222-2222-4222-8222-222222222222",
        templateId: "33333333-3333-4333-8333-333333333333",
        sourceRevisionId: "44444444-4444-4444-8444-444444444444",
        expectedDraftRevisionId: "55555555-5555-4555-8555-555555555555",
        expectedDraftGeneration: 1,
      }),
    ).toThrow();
  });
});

describe("create theme revision input schema", () => {
  it("requires expectedSourceGeneration integer >= 1", () => {
    const valid = {
      storefrontId: "storefront-1",
      themeId: "theme-1",
      expectedSourceGeneration: 5,
      message: "Checkpoint",
    };

    expect(createThemeRevisionInputSchema.parse(valid)).toEqual({
      ...valid,
      source: "manual",
    });

    // Missing expectedSourceGeneration
    expect(() =>
      createThemeRevisionInputSchema.parse({
        storefrontId: "storefront-1",
        themeId: "theme-1",
        message: "Checkpoint",
      }),
    ).toThrow();

    // Invalid generation (< 1)
    expect(() =>
      createThemeRevisionInputSchema.parse({
        storefrontId: "storefront-1",
        themeId: "theme-1",
        expectedSourceGeneration: 0,
      }),
    ).toThrow();
  });
});

describe("reorder and update props schemas", () => {
  it("requires expectedDraftGeneration on reorder and update props", () => {
    const storefrontId = crypto.randomUUID();
    const themeId = crypto.randomUUID();
    const templateId = crypto.randomUUID();

    const validReorder = {
      storefrontId,
      themeId,
      templateId,
      sectionIds: ["s1", "s2"],
      expectedDraftGeneration: 2,
    };
    expect(
      reorderStorefrontThemeSectionsInputSchema.parse(validReorder),
    ).toEqual(validReorder);

    expect(() =>
      reorderStorefrontThemeSectionsInputSchema.parse({
        storefrontId,
        themeId,
        templateId,
        sectionIds: ["s1", "s2"],
      }),
    ).toThrow();

    const validProps = {
      storefrontId,
      themeId,
      templateId,
      sectionId: "s1",
      props: { title: "Hello" },
      expectedDraftGeneration: 3,
      expectedSourceGeneration: 1,
    };
    expect(
      updateStorefrontThemeSectionPropsInputSchema.parse(validProps),
    ).toEqual(validProps);
    for (const invalid of [undefined, 0, -1, 1.5]) {
      expect(updateStorefrontThemeSectionPropsInputSchema.safeParse({
        ...validProps, expectedSourceGeneration: invalid,
      }).success).toBe(false);
    }

    expect(() =>
      updateStorefrontThemeSectionPropsInputSchema.parse({
        storefrontId,
        themeId,
        templateId,
        sectionId: "s1",
        props: { title: "Hello" },
      }),
    ).toThrow();

    expect(() =>
      updateStorefrontThemeSectionPropsInputSchema.parse({
        ...validProps,
        props: Object.fromEntries(
          Array.from({ length: 101 }, (_, index) => [`field${index}`, "value"]),
        ),
      }),
    ).toThrow();
  });
});

describe("rollback theme revision input schema", () => {
  it("requires expectedSourceGeneration >= 1", () => {
    const valid = {
      storefrontId: "storefront-1",
      themeId: "theme-1",
      revisionNumber: 2,
      expectedSourceGeneration: 4,
    };
    expect(rollbackThemeRevisionInputSchema.parse(valid)).toEqual(valid);

    expect(() =>
      rollbackThemeRevisionInputSchema.parse({
        storefrontId: "storefront-1",
        themeId: "theme-1",
        revisionNumber: 2,
      }),
    ).toThrow();
  });
});

describe("save and delete theme file schemas", () => {
  it("requires expectedSourceGeneration on save, batch save, delete, and add page", () => {
    const validSave = {
      storefrontId: "store-1",
      themeId: "theme-1",
      path: "src/pages/index.tsx",
      content: "console.log(1)",
      expectMissing: true,
      expectedSourceGeneration: 1,
    };
    expect(saveThemeFileInputSchema.parse(validSave)).toEqual({
      ...validSave,
      createRevision: false,
    });

    expect(() =>
      saveThemeFileInputSchema.parse({
        storefrontId: "store-1",
        themeId: "theme-1",
        path: "src/pages/index.tsx",
        content: "console.log(1)",
        expectMissing: true,
      }),
    ).toThrow();

    const validBatch = {
      storefrontId: "store-1",
      themeId: "theme-1",
      files: [
        {
          path: "src/pages/index.tsx",
          content: "console.log(1)",
          expectMissing: true,
        },
      ],
      expectedSourceGeneration: 2,
    };
    expect(saveThemeFilesBatchInputSchema.parse(validBatch)).toEqual({
      ...validBatch,
      createRevision: false,
    });

    expect(() =>
      saveThemeFilesBatchInputSchema.parse({
        storefrontId: "store-1",
        themeId: "theme-1",
        files: [
          {
            path: "src/pages/index.tsx",
            content: "console.log(1)",
            expectMissing: true,
          },
        ],
      }),
    ).toThrow();

    const validDelete = {
      storefrontId: "store-1",
      themeId: "theme-1",
      path: "src/pages/index.tsx",
      expectedFileId: crypto.randomUUID(),
      expectedVersion: 1,
      expectedSourceGeneration: 3,
    };
    expect(deleteThemeFileInputSchema.parse(validDelete)).toEqual(validDelete);

    expect(() =>
      deleteThemeFileInputSchema.parse({
        storefrontId: "store-1",
        themeId: "theme-1",
        path: "src/pages/index.tsx",
        expectedFileId: crypto.randomUUID(),
        expectedVersion: 1,
      }),
    ).toThrow();

    // Adding a page writes a file like any other edit. Reading the current
    // generation on the server instead would let it be added on top of a
    // change the author never saw, and the editor would then be told it is
    // holding source that it is not.
    const validAddPage = {
      storefrontId: "store-1",
      themeId: "theme-1",
      routePath: "/about",
      expectedSourceGeneration: 1,
    };
    expect(createThemePageInputSchema.parse(validAddPage)).toEqual(
      validAddPage,
    );

    expect(() =>
      createThemePageInputSchema.parse({
        storefrontId: "store-1",
        themeId: "theme-1",
        routePath: "/about",
      }),
    ).toThrow();
    // Optional-with-a-default would be the same hole wearing a type.
    expect(() =>
      createThemePageInputSchema.parse({
        ...validAddPage,
        expectedSourceGeneration: undefined,
      }),
    ).toThrow();
  });

  // The preview of an added page is asked for apart from the add. Which add
  // and which attempt it is for, and the generation the page was added at,
  // are what its answer is matched by, so none of them is optional.
  it("takes an added page's preview sync only with its add, attempt and generation", () => {
    const validAddPage = {
      storefrontId: "store-1",
      themeId: "theme-1",
      routePath: "/about",
      expectedSourceGeneration: 1,
    };
    expect(
      createThemePageInputSchema.parse({
        ...validAddPage,
        warmPreviewSync: "separate",
      }).warmPreviewSync,
    ).toBe("separate");
    expect(() =>
      createThemePageInputSchema.parse({
        ...validAddPage,
        warmPreviewSync: "later",
      }),
    ).toThrow();

    const validSync = {
      storefrontId: "store-1",
      themeId: "theme-1",
      sourcePath: "src/routes/about.tsx",
      routePath: "/about",
      sourceGeneration: 2,
      opId: crypto.randomUUID(),
      attempt: 1,
    };
    expect(syncAddedPagePreviewInputSchema.parse(validSync)).toEqual(validSync);
    for (const missing of ["sourceGeneration", "opId", "attempt", "sourcePath"]) {
      expect(() =>
        syncAddedPagePreviewInputSchema.parse({
          ...validSync,
          [missing]: undefined,
        }),
      ).toThrow();
    }
    expect(() =>
      syncAddedPagePreviewInputSchema.parse({
        ...validSync,
        sourcePath: "../outside.tsx",
      }),
    ).toThrow();
    expect(() =>
      syncAddedPagePreviewInputSchema.parse({ ...validSync, opId: "not-a-uuid" }),
    ).toThrow();
  });

  it("rejects file paths containing node_modules segments", () => {
    const invalidPaths = [
      "node_modules/foo.js",
      "node_modules/vite/x.js",
      "node_modules/.bin/vite",
      "src/node_modules/evil.ts",
      "foo/node_modules/bar.js",
      "NODE_MODULES/package.json",
    ];

    for (const invalidPath of invalidPaths) {
      expect(() =>
        saveThemeFileInputSchema.parse({
          storefrontId: "store-1",
          themeId: "theme-1",
          path: invalidPath,
          content: "console.log(1)",
          expectMissing: true,
          expectedSourceGeneration: 1,
        }),
      ).toThrow(/node_modules/);
    }
  });
});

describe("a content write naming the page itself", () => {
  // The editor names the page by its route path when a field sits outside
  // every section (the page stand-in). That is a status, never a place
  // content is stored, so every section write naming one is refused here,
  // before any document is read.
  const ids = () => ({
    storefrontId: crypto.randomUUID(),
    themeId: crypto.randomUUID(),
    templateId: crypto.randomUUID(),
  });

  it.each(["/", "/loader-explicit", " /padded"])(
    "refuses %j as the section of a props write, a reset, a hide, a rename or a text promotion",
    (sectionId) => {
      expect(
        updateStorefrontThemeSectionPropsInputSchema.safeParse({
          ...ids(),
          sectionId,
          props: { title: "Forged" },
          expectedDraftGeneration: 1,
          expectedSourceGeneration: 1,
        }).success,
      ).toBe(false);
      expect(
        updateStorefrontThemeSectionPropsInputSchema.safeParse({
          ...ids(),
          sectionId,
          props: { enabled: false },
          resetProps: ["title"],
          expectedDraftGeneration: 1,
          expectedSourceGeneration: 1,
        }).success,
      ).toBe(false);
      expect(
        renameStorefrontThemeSectionInputSchema.safeParse({
          ...ids(),
          sectionId,
          name: "Forged",
          expectedDraftGeneration: 1,
        }).success,
      ).toBe(false);
      expect(
        promoteStorefrontThemeTextInputSchema.safeParse({
          ...ids(),
          sectionId,
          componentSourcePath: "src/components/Hero.tsx",
          targetKey: "11:7",
          fieldName: "title",
          value: "Forged",
          expectedSourceGeneration: 1,
          expectedFileVersion: 1,
          expectedDraftGeneration: 1,
        }).success,
      ).toBe(false);
      expect(
        reorderStorefrontThemeSectionsInputSchema.safeParse({
          ...ids(),
          sectionIds: ["hero", sectionId],
          expectedDraftGeneration: 1,
        }).success,
      ).toBe(false);
    },
  );

  it("still takes a section id", () => {
    expect(
      updateStorefrontThemeSectionPropsInputSchema.safeParse({
        ...ids(),
        sectionId: "hero",
        props: { title: "Kept" },
        expectedDraftGeneration: 1,
        expectedSourceGeneration: 1,
      }).success,
    ).toBe(true);
    expect(
      reorderStorefrontThemeSectionsInputSchema.safeParse({
        ...ids(),
        sectionIds: ["hero", "promo"],
        expectedDraftGeneration: 1,
      }).success,
    ).toBe(true);
  });
});
