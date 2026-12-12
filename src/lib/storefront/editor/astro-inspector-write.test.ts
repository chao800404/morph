import { describe, expect, it } from "vitest";
import type { SectionPresentationToken } from "./preview-protocol";
import type { AstroContentBasis } from "./astro-basis-presentation";
import type { ConfirmedAstroDesignSelection } from "./astro-design-focus";
import {
  astroBasisProofCurrent,
  astroInspectorFields,
  astroSharedInspectorFieldKeys,
  astroWriteIdentityForProof,
  structuralListReplayPath,
} from "./astro-inspector-write";

/**
 * M2 PR 3: what the editor takes as an Astro write's presentation proof, the
 * identity it sends with it, and the fields the Inspector offers. Each is a
 * narrowing in the editor only: Core verifies identity, component digest and
 * both CASes on every write again.
 */

const INSTANCE = "0b1f5a52-3c1e-4f43-9d0e-6c0f2f1f9a11";
const MARKER = `0123456789abcdef:2:${"a".repeat(64)}:30:60`;
const DIGEST = "c".repeat(64);

const basisToken = (
  overrides: Partial<SectionPresentationToken> = {},
): SectionPresentationToken => ({
  workspaceKey: "storefront-1:theme-1",
  templateId: "template-1",
  routePath: "/",
  sectionId: "hero",
  documentBasis: { kind: "existing", draftGeneration: 4 },
  overlayRevision: 0,
  presentationRevision: 3,
  operationId: "section-basis-3",
  basis: {
    kind: "astro-boundary",
    identity: MARKER,
    servedContent: { ticket: 7, instance: INSTANCE },
  },
  ...overrides,
});

const coreBasis = (
  overrides: Partial<AstroContentBasis> = {},
): AstroContentBasis => ({
  ticket: 7,
  instance: INSTANCE,
  draftGenerations: { "template-1": 4 },
  ...overrides,
});

const selection = (
  overrides: Partial<ConfirmedAstroDesignSelection> = {},
): ConfirmedAstroDesignSelection => ({
  status: "confirmed",
  sectionId: "hero",
  identity: MARKER,
  componentDigest: DIGEST,
  componentRef: "src/components/Hero.astro#default",
  sectionType: "hero",
  declaredFields: ["title", "subtitle"],
  fields: ["title", "subtitle"],
  ownKeyFields: [],
  ...overrides,
});

describe("astroBasisProofCurrent", () => {
  const current = (
    args: Partial<Parameters<typeof astroBasisProofCurrent>[0]> = {},
  ) =>
    astroBasisProofCurrent({
      token: basisToken(),
      servedContent: { ticket: 7, instance: INSTANCE },
      basis: coreBasis(),
      acceptedDraftGeneration: 4,
      latest: basisToken(),
      acknowledged: basisToken(),
      ...args,
    });

  it("is current while the frame and Core still name the token's snapshot and generation", () => {
    expect(current()).toBe(true);
  });

  // Codex review P1: a click again issues a newer latest token and drops
  // the section's acknowledgement; the older token is then no proof.
  it("is not current once the section has a newer latest token, answered or not", () => {
    const newer = basisToken({
      presentationRevision: 4,
      operationId: "section-basis-4",
    });
    expect(current({ latest: newer, acknowledged: undefined })).toBe(false);
    expect(current({ latest: newer, acknowledged: newer })).toBe(false);
  });

  it("is not current while its applied is not the one taken for the section", () => {
    expect(current({ acknowledged: undefined })).toBe(false);
    expect(current({ latest: undefined })).toBe(false);
  });

  // Codex review P2: a static route with no Document of its own is
  // presented under its placeholder, as a new document.
  describe("for a route with no Document of its own yet", () => {
    const placeholder = "placeholder-route:/about";
    const routeToken = basisToken({
      templateId: placeholder,
      routePath: "/about",
      documentBasis: { kind: "new-document", createEpoch: placeholder },
    });
    const routeCurrent = (
      args: Partial<Parameters<typeof astroBasisProofCurrent>[0]> = {},
    ) =>
      current({
        token: routeToken,
        latest: routeToken,
        acknowledged: routeToken,
        acceptedDraftGeneration: undefined,
        ...args,
      });

    it("is current while the editor holds no copy of the route's document", () => {
      expect(routeCurrent()).toBe(true);
    });

    it("is not current once the editor holds a copy, or the document was created elsewhere", () => {
      expect(routeCurrent({ acceptedDraftGeneration: 2 })).toBe(false);
      expect(routeCurrent({ routeDocumentCreatedElsewhere: true })).toBe(false);
    });

    it("is not current when Core's snapshot holds a document under that id, or the epoch is another", () => {
      expect(
        routeCurrent({
          basis: coreBasis({
            draftGenerations: { "template-1": 4, [placeholder]: 1 },
          }),
        }),
      ).toBe(false);
      const otherEpoch = basisToken({
        templateId: placeholder,
        documentBasis: { kind: "new-document", createEpoch: "template-1" },
      });
      expect(
        routeCurrent({
          token: otherEpoch,
          latest: otherEpoch,
          acknowledged: otherEpoch,
        }),
      ).toBe(false);
    });
  });

  it("an overlay token (every Start token) is never an Astro proof", () => {
    const { basis: _none, ...overlay } = basisToken();
    expect(current({ token: overlay })).toBe(false);
  });

  it("is not current once Core wrote a newer snapshot for this editor", () => {
    expect(
      current({
        basis: coreBasis({
          ticket: 8,
          instance: null,
          draftGenerations: { "template-1": 5 },
        }),
      }),
    ).toBe(false);
  });

  it("is not current on a frame stamped with another snapshot or instance", () => {
    expect(
      current({ servedContent: { ticket: 6, instance: INSTANCE } }),
    ).toBe(false);
    expect(
      current({
        servedContent: {
          ticket: 7,
          instance: "11111111-2222-3333-4444-555555555555",
        },
      }),
    ).toBe(false);
    expect(current({ servedContent: null })).toBe(false);
  });

  it("is not current when Core has no confirmed record at all", () => {
    expect(current({ basis: null })).toBe(false);
  });

  it("is not current while the editor holds a newer copy than the frame shows", () => {
    // The editor's own write was answered at 5; the frame still shows 4.
    expect(current({ acceptedDraftGeneration: 5 })).toBe(false);
  });

  it("an older or unknown accepted copy does not make it stale", () => {
    expect(current({ acceptedDraftGeneration: 3 })).toBe(true);
    expect(current({ acceptedDraftGeneration: undefined })).toBe(true);
  });
});

describe("astroWriteIdentityForProof", () => {
  it("sends the identity the token named and Core's digest, as Core confirmed them", () => {
    expect(
      astroWriteIdentityForProof({
        token: basisToken(),
        issued: selection(),
        sectionId: "hero",
      }),
    ).toEqual({ identity: MARKER, componentDigest: DIGEST });
  });

  it("refuses with no selection recorded for the token", () => {
    expect(
      astroWriteIdentityForProof({
        token: basisToken(),
        issued: undefined,
        sectionId: "hero",
      }),
    ).toBeNull();
  });

  it("refuses a token for another identity than the confirmed selection", () => {
    expect(
      astroWriteIdentityForProof({
        token: basisToken(),
        issued: selection({
          identity: `0123456789abcdef:2:${"a".repeat(64)}:31:61`,
        }),
        sectionId: "hero",
      }),
    ).toBeNull();
  });

  it("refuses a write of another section than the token and the selection", () => {
    expect(
      astroWriteIdentityForProof({
        token: basisToken(),
        issued: selection(),
        sectionId: "promo",
      }),
    ).toBeNull();
    expect(
      astroWriteIdentityForProof({
        token: basisToken({ sectionId: "promo" }),
        issued: selection(),
        sectionId: "hero",
      }),
    ).toBeNull();
  });

  it("refuses an overlay token", () => {
    const { basis: _none, ...overlay } = basisToken();
    expect(
      astroWriteIdentityForProof({
        token: overlay,
        issued: selection(),
        sectionId: "hero",
      }),
    ).toBeNull();
  });
});

describe("astroInspectorFields", () => {
  const declaration = {
    title: { type: "text", label: "Title" },
    subtitle: { type: "textarea", label: "Subtitle" },
    image: { type: "image", label: "Image" },
  } as const;

  it("offers a declared field Core proves this call site passes from the section", () => {
    expect(
      astroInspectorFields(selection(), declaration).map((field) => [
        field.key,
        field.input,
      ]),
    ).toEqual([
      ["title", "text"],
      ["subtitle", "textarea"],
      // Declared, not proven: listed for Code (the case below), no input.
      ["image", null],
    ]);
  });

  // D3 rows 6-9. This case used to expect the unproven field to be dropped
  // from the list (`["title"]`). That assertion held the defect: rule 02
  // section 5.3.1 says a field Design cannot prove writable is shown as
  // code-only, not hidden, as Start's Inspector marks it controlled by code.
  // The new assertion keeps the boundary (no input, so no write) and adds
  // the visible state.
  it("a declared field Core does not prove is listed as controlled by code, with no input", () => {
    const fields = astroInspectorFields(
      selection({ fields: ["title"] }),
      declaration,
    );
    expect(fields).toEqual([
      { key: "title", label: "Title", input: "text", codeOnly: null },
      {
        key: "subtitle",
        label: "Subtitle",
        input: null,
        codeOnly: "controlled-by-code",
      },
      {
        key: "image",
        label: "Image",
        input: null,
        codeOnly: "controlled-by-code",
      },
    ]);
  });

  it("a proven field the .fields.ts declaration does not declare gets no input", () => {
    const fields = astroInspectorFields(
      selection({ fields: ["title", "subtitle", "image", "eyebrow"] }),
      declaration,
    );
    expect(fields.map((field) => field.key)).toEqual([
      "title",
      "subtitle",
      "image",
    ]);
  });

  // D2 (rows 25 to 27). This case used to expect a proven image to be
  // listed for Code (`unsupported-type`): Design edited only plain text on
  // Astro then. A proven image now gets Start's own control.
  it("a proven image gets Start's control, and a type Design does not edit is listed for Code", () => {
    const fields = astroInspectorFields(
      selection({ fields: ["title", "subtitle", "image", "cta", "body"] }),
      {
        ...declaration,
        cta: { type: "link", label: "CTA" },
        body: { type: "richtext", label: "Body" },
      },
    );
    expect(fields).toEqual([
      { key: "title", label: "Title", input: "text", codeOnly: null },
      { key: "subtitle", label: "Subtitle", input: "textarea", codeOnly: null },
      { key: "image", label: "Image", input: "image", codeOnly: null },
      { key: "cta", label: "CTA", input: null, codeOnly: "unsupported-type" },
      { key: "body", label: "Body", input: null, codeOnly: "unsupported-type" },
    ]);
  });

  describe("a list (D2 rows 25, 26)", () => {
    const lists = {
      items: {
        type: "array",
        label: "Items",
        fields: {
          title: { type: "text" },
          image: { type: "image" },
          imagePosition: { type: "text" },
        },
      },
    } as const;
    const claimed = selection({ declaredFields: ["items"], fields: ["items"] });

    it("gets Start's list control when Core proves it and the Document stores its rows", () => {
      expect(astroInspectorFields(claimed, lists, { items: [] })).toEqual([
        { key: "items", label: "Items", input: "array", codeOnly: null },
      ]);
      expect(
        astroSharedInspectorFieldKeys(
          astroInspectorFields(claimed, lists, { items: [{ id: "a" }] }),
        ),
      ).toEqual(new Set(["items"]));
    });

    it("is controlled by code when Core does not prove it for this call site", () => {
      expect(
        astroInspectorFields(
          selection({ declaredFields: ["items"], fields: [] }),
          lists,
          { items: [] },
        ),
      ).toEqual([
        {
          key: "items",
          label: "Items",
          input: null,
          codeOnly: "controlled-by-code",
        },
      ]);
    });

    it("gets no control while the Document stores no rows for it: the page shows the component's own", () => {
      for (const stored of [undefined, null, {}, { items: "x" }]) {
        expect(astroInspectorFields(claimed, lists, stored)).toEqual([
          {
            key: "items",
            label: "Items",
            input: null,
            codeOnly: "unstored-list",
          },
        ]);
      }
    });

    it("keeps Start's list control when a row declares a select (items[].imagePosition)", () => {
      const withSelect = {
        items: {
          type: "array",
          label: "Items",
          fields: {
            title: { type: "text" },
            image: { type: "image" },
            imagePosition: { type: "select" },
          },
        },
      } as const;
      expect(astroInspectorFields(claimed, withSelect, { items: [] })).toEqual([
        { key: "items", label: "Items", input: "array", codeOnly: null },
      ]);
    });

    it("gets no control when a row holds a field Design does not edit on Astro, or no row shape resolved", () => {
      const refused = [
        {
          key: "items",
          label: "items",
          input: null,
          codeOnly: "unsupported-type",
        },
      ];
      // `select` used to be in this list: a declared `items[].imagePosition`
      // select then took text edits and reorder away from the whole list.
      // Design §1.1 includes nested selects, and Q4's refusal is on
      // top-level fields only (the next case), so a row select is edited
      // with Start's row control.
      for (const rowType of ["number", "boolean", "link", "url"]) {
        expect(
          astroInspectorFields(
            claimed,
            {
              items: {
                type: "array",
                fields: { title: { type: "text" }, other: { type: rowType } },
              },
            },
            { items: [] },
          ),
        ).toEqual(refused);
      }
      expect(
        astroInspectorFields(
          claimed,
          { items: { type: "array" } },
          { items: [] },
        ),
      ).toEqual(refused);
    });
  });

  // Owner decision Q4: on Astro a number, a boolean and a select stay
  // controlled by code, proven or not, stored or not. No input, so no write.
  it("number, boolean and select stay deferred: no input, whatever Core proves", () => {
    const deferred = {
      count: { type: "number", label: "Count" },
      featured: { type: "boolean", label: "Featured" },
      tone: { type: "select", label: "Tone" },
    } as const;
    for (const fields of [["count", "featured", "tone"], []]) {
      expect(
        astroInspectorFields(selection({ fields }), deferred, {
          count: 3,
          featured: true,
          tone: "loud",
        }),
      ).toEqual([
        { key: "count", label: "Count", input: null, codeOnly: "deferred-type" },
        {
          key: "featured",
          label: "Featured",
          input: null,
          codeOnly: "deferred-type",
        },
        { key: "tone", label: "Tone", input: null, codeOnly: "deferred-type" },
      ]);
    }
    expect(
      astroSharedInspectorFieldKeys(
        astroInspectorFields(selection({ fields: ["count"] }), deferred),
      ).size,
    ).toBe(0);
  });

  // D3 row 5: `<Hero title="Code literal" {...hero} />` claims `title` only
  // while the stored section has its own `title` (Core refuses the write
  // otherwise, `source-key-absent`). Without one the literal shows, so the
  // Inspector offers no input Core would refuse.
  describe("a field a literal before the spread takes from the section only when stored", () => {
    const literalFirst = selection({
      fields: ["title", "subtitle"],
      ownKeyFields: ["title"],
    });
    const titleOf = (stored: Record<string, unknown> | null) =>
      astroInspectorFields(literalFirst, declaration, stored).find(
        (field) => field.key === "title",
      );

    it("is controlled by code while the stored section has no such key", () => {
      expect(titleOf({ subtitle: "s" })).toEqual({
        key: "title",
        label: "Title",
        input: null,
        codeOnly: "controlled-by-code",
      });
      expect(titleOf({ title: undefined, subtitle: "s" })?.codeOnly).toBe(
        "controlled-by-code",
      );
      expect(titleOf(null)?.codeOnly).toBe("controlled-by-code");
    });

    it("is editable once the stored section holds it", () => {
      expect(titleOf({ title: "", subtitle: "s" })).toEqual({
        key: "title",
        label: "Title",
        input: "text",
        codeOnly: null,
      });
    });

    it("leaves a field without that condition editable", () => {
      expect(
        astroInspectorFields(literalFirst, declaration, {}).find(
          (field) => field.key === "subtitle",
        ),
      ).toMatchObject({ input: "textarea", codeOnly: null });
    });
  });

  it("no declaration means no input at all", () => {
    expect(astroInspectorFields(selection(), null)).toEqual([]);
  });
  // D2 row 31: a declared text field this call site does not take from the
  // section, whose value on screen Core proved is the component's own
  // string literal default, gets Start's code-default edit. Never a field
  // the section provides, and never a deferred or unsupported type.
  describe("a component code default (D2 row 31)", () => {
    const sourceDefaults = {
      componentPath: "src/components/Hero.astro",
      fields: {
        subtitle: { value: "Default subtitle", start: 40, end: 58 },
        title: { value: "Default title", start: 10, end: 25 },
        image: { value: "/x.png", start: 70, end: 78 },
        count: { value: "3", start: 80, end: 83 },
      },
    };
    const declared = {
      ...declaration,
      count: { type: "number", label: "Count" },
    } as const;

    it("offers the code default of an unclaimed text field, with its file and range", () => {
      const fields = astroInspectorFields(
        selection({ fields: ["title"], sourceDefaults }),
        declared,
      );
      expect(fields).toEqual([
        // Claimed: this page's content, whatever default the source states.
        { key: "title", label: "Title", input: "text", codeOnly: null },
        {
          key: "subtitle",
          label: "Subtitle",
          input: "code-default",
          codeOnly: null,
          sourceDefault: {
            componentPath: "src/components/Hero.astro",
            value: "Default subtitle",
            start: 40,
            end: 58,
          },
        },
        // Not text: controlled by code, as before.
        {
          key: "image",
          label: "Image",
          input: null,
          codeOnly: "controlled-by-code",
        },
        // Deferred (Q4), default or not.
        { key: "count", label: "Count", input: null, codeOnly: "deferred-type" },
      ]);
    });

    it("stays controlled by code where Core proved no default", () => {
      expect(
        astroInspectorFields(selection({ fields: ["title"] }), declaration)[1],
      ).toEqual({
        key: "subtitle",
        label: "Subtitle",
        input: null,
        codeOnly: "controlled-by-code",
      });
    });

    it("is not offered for a literal before the spread the section does not hold: the literal shows there", () => {
      const fields = astroInspectorFields(
        selection({
          fields: ["title", "subtitle"],
          ownKeyFields: ["subtitle"],
          sourceDefaults,
        }),
        declaration,
        { title: "T" },
      );
      expect(fields[1]).toEqual({
        key: "subtitle",
        label: "Subtitle",
        input: null,
        codeOnly: "controlled-by-code",
      });
    });
  });
});

// D2 row 26: an Inspector reorder is undone and redone as one change to its
// list. Only a write that was exactly one list action on a top-level list.
describe("structuralListReplayPath", () => {
  const field = { value: [], sourceGeneration: 1 };
  it("names the list of a write that was one list action and nothing else", () => {
    expect(
      structuralListReplayPath({
        props: { items: [{ id: "b" }, { id: "a" }] },
        fields: { items: field },
        listActionPaths: ["items"],
      }),
    ).toBe("items");
  });

  it("names nothing for a row field edit, a plain field, or a list no action named", () => {
    expect(
      structuralListReplayPath({
        props: { items: [{ id: "a", title: "x" }] },
        fields: { "items.0.title": field },
        listActionPaths: ["items"],
      }),
    ).toBeUndefined();
    expect(
      structuralListReplayPath({
        props: { title: "x" },
        fields: { title: field },
      }),
    ).toBeUndefined();
    expect(
      structuralListReplayPath({
        props: { items: [] },
        fields: { items: field },
      }),
    ).toBeUndefined();
    expect(
      structuralListReplayPath({ props: { items: [] }, listActionPaths: ["items"] }),
    ).toBeUndefined();
  });

  it("names nothing when the write carried anything besides the list", () => {
    expect(
      structuralListReplayPath({
        props: { items: [], title: "x" },
        fields: { items: field, title: field },
        listActionPaths: ["items"],
      }),
    ).toBeUndefined();
    expect(
      structuralListReplayPath({
        props: { items: [], title: "x" },
        fields: { items: field },
        listActionPaths: ["items"],
      }),
    ).toBeUndefined();
    expect(
      structuralListReplayPath({
        props: { items: "not a list" },
        fields: { items: field },
        listActionPaths: ["items"],
      }),
    ).toBeUndefined();
  });
});
