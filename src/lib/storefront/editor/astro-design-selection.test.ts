import { describe, expect, it } from "vitest";
import type {
  AstroRouteBindingInstance,
  AstroRouteBindingsView,
} from "../source-language/astro-route-bindings";
import {
  astroDesignHint,
  astroDesignPageStatus,
  astroWriteIdentity,
  resolveAstroDesignSelection,
  type AstroDesignSelectionRequest,
} from "./astro-design-selection";

// M2 PR-F: what an Astro canvas click becomes once Core's binding view is
// read. Only an exact match with an instance Core confirmed on the same
// source generation and page is a Design selection; everything else is one
// of the plan's §6.2 status hints, and nothing falls back to a name, an
// ordinal or the stored Document.

const NONCE = "0123456789abcdef";
const SRC = "a".repeat(64);
const COMPONENT_DIGEST = "c".repeat(64);
const MARKER = `${NONCE}:2:${SRC}:120:158`;

function instance(
  overrides: Partial<AstroRouteBindingInstance> = {},
): AstroRouteBindingInstance {
  return {
    identity: { rule: 2, src: SRC, start: 120, end: 158 },
    componentDigest: COMPONENT_DIGEST,
    componentPath: "src/components/Hero.astro",
    componentName: "Hero",
    section: "hero",
    componentRef: "src/components/Hero.astro#default",
    sectionType: "hero",
    declaredFields: ["desc", "title"],
    claims: [
      { slot: "hero", field: "desc" },
      { slot: "hero", field: "title" },
    ],
    ...overrides,
  };
}

function view(
  overrides: Partial<AstroRouteBindingsView> = {},
): AstroRouteBindingsView {
  return {
    routePath: "/",
    routeFile: "src/pages/index.astro",
    sourceGeneration: 7,
    routeSourceDigest: SRC,
    boundaryRule: 2,
    status: { kind: "confirmed" },
    instances: [instance()],
    ...overrides,
  };
}

const pending: AstroDesignSelectionRequest = {
  status: "pending-core",
  marker: MARKER,
  sourceLocation: "src/components/Hero.astro:4:1",
  sourceDigest: COMPONENT_DIGEST,
};

const resolve = (
  args: Partial<Parameters<typeof resolveAstroDesignSelection>[0]> = {},
) =>
  resolveAstroDesignSelection({
    request: pending,
    view: view(),
    workspaceSourceGeneration: 7,
    routePath: "/",
    ...args,
  });

describe("resolveAstroDesignSelection", () => {
  it("confirms the instance Core confirmed, with Core's digest and the proven fields", () => {
    expect(resolve()).toEqual({
      status: "confirmed",
      sectionId: "hero",
      identity: MARKER,
      componentDigest: COMPONENT_DIGEST,
      componentRef: "src/components/Hero.astro#default",
      sectionType: "hero",
      declaredFields: ["desc", "title"],
      fields: ["desc", "title"],
      ownKeyFields: [],
    });
  });

  // D3 row 5: the binding view says which claims hold only while the stored
  // section has the key (a literal before the spread); the selection keeps
  // that, so the Inspector can leave them to Code when the key is absent.
  it("keeps the fields a literal before the spread takes only while the section holds them", () => {
    const literalFirst = view({
      instances: [
        instance({
          claims: [
            { slot: "hero", field: "desc" },
            { slot: "hero", field: "title", requiresOwnKey: true },
          ],
        }),
      ],
    });
    expect(resolve({ view: literalFirst })).toMatchObject({
      status: "confirmed",
      fields: ["desc", "title"],
      ownKeyFields: ["title"],
    });
  });

  // D2 rows 27 and 31: what Core proved on the component itself is carried
  // for the Inspector, narrowed by this call site's claims. A position only
  // for a list the section provides; a code default only for a declared
  // field the section does not provide.
  it("carries the proven image position of a claimed list and the code default of an unclaimed field", () => {
    const proven = view({
      instances: [
        instance({
          declaredFields: ["desc", "items", "rows", "title"],
          claims: [
            { slot: "hero", field: "items" },
            { slot: "hero", field: "title" },
          ],
          positionFields: { items: "imagePosition", rows: "position" },
          sourceDefaults: {
            desc: { value: "Default desc", start: 40, end: 54 },
            title: { value: "Default title", start: 10, end: 25 },
            undeclared: { value: "x", start: 1, end: 4 },
          },
        }),
      ],
    });
    expect(resolve({ view: proven })).toMatchObject({
      status: "confirmed",
      fields: ["items", "title"],
      positionFields: { items: "imagePosition" },
      sourceDefaults: {
        componentPath: "src/components/Hero.astro",
        fields: { desc: { value: "Default desc", start: 40, end: 54 } },
      },
    });
    const result = resolve({ view: proven });
    if (result.status !== "confirmed") throw new Error("not confirmed");
    expect(Object.keys(result.sourceDefaults!.fields)).toEqual(["desc"]);
    expect(Object.keys(result.positionFields!)).toEqual(["items"]);
  });

  it("carries neither when Core proved none", () => {
    const result = resolve();
    expect(result).not.toHaveProperty("positionFields");
    expect(result).not.toHaveProperty("sourceDefaults");
  });

  it("waits while the view is not read yet", () => {
    expect(resolve({ view: null })).toEqual({ status: "checking" });
  });

  it("asks for a reload when the frame is older than the v2 identity", () => {
    const result = resolve({ request: { status: "needs-reload" } });
    expect(result).toMatchObject({
      status: "refused",
      hint: {
        class: "temporarily-unconfirmable",
        reason: "preview-identity-legacy",
        action: "reload-preview",
      },
    });
  });

  it("is no Design selection for a click outside every boundary", () => {
    const result = resolve({
      request: { status: "unavailable", reason: "outside" },
    });
    expect(result).toMatchObject({
      status: "refused",
      hint: { reason: "outside-section", action: "open-code" },
    });
  });

  it("refuses a view of another source generation as stale (A)", () => {
    expect(resolve({ workspaceSourceGeneration: 8 })).toMatchObject({
      status: "refused",
      hint: {
        class: "temporarily-unconfirmable",
        reason: "source-stale",
        action: "reload-preview",
      },
    });
  });

  it("refuses a view of another page", () => {
    expect(resolve({ routePath: "/about" })).toMatchObject({
      status: "refused",
      hint: { class: "temporarily-unconfirmable", reason: "source-stale" },
    });
  });

  it("carries the view's own refusal class and reason", () => {
    const refused = view({
      status: {
        kind: "refused",
        class: "capability-limit",
        reason: "source-too-large",
        detail: "src/pages/index.astro: over the limit",
      },
      instances: [],
    });
    expect(resolve({ view: refused })).toMatchObject({
      status: "refused",
      hint: {
        class: "capability-limit",
        reason: "source-too-large",
        action: "open-code",
      },
    });
  });

  it("refuses an identity no confirmed instance has (no ordinal or name fallback)", () => {
    const other = view({
      instances: [
        instance({ identity: { rule: 2, src: SRC, start: 200, end: 240 } }),
      ],
    });
    expect(resolve({ view: other })).toMatchObject({
      status: "refused",
      hint: {
        class: "temporarily-unconfirmable",
        reason: "preview-identity-mismatch",
        action: "reload-preview",
      },
    });
  });

  it("refuses when the frame's component digest is not Core's", () => {
    expect(
      resolve({ request: { ...pending, sourceDigest: "e".repeat(64) } }),
    ).toMatchObject({
      status: "refused",
      hint: { reason: "preview-identity-mismatch" },
    });
  });

  it("an element the page itself puts inside a component is in no section", () => {
    // `<Page><h1>…</h1></Page>`: the boundary is the layout's, the heading is
    // the route file's own.
    expect(
      resolve({
        request: {
          ...pending,
          sourceLocation: "src/pages/index.astro:20:7",
          sourceDigest: SRC,
        },
      }),
    ).toMatchObject({
      status: "refused",
      hint: { reason: "outside-section", action: "open-code" },
    });
  });

  // Astro-Paper, ScrewFast and AstroWind on staging: every click on a page of
  // plain components told the author to reload a preview that was current.
  it("an element of the current page file is in no section when its component is no instance", () => {
    expect(
      resolve({
        view: view({ instances: [] }),
        request: {
          ...pending,
          sourceLocation: "src/pages/index.astro:30:7",
          sourceDigest: SRC,
        },
      }),
    ).toMatchObject({ status: "refused", hint: { reason: "outside-section" } });
  });

  it("an element of a component inside the section's component is in no section", () => {
    expect(
      resolve({
        request: {
          ...pending,
          sourceLocation: "src/components/ui/Card.astro:9:3",
          sourceDigest: "d".repeat(64),
        },
      }),
    ).toMatchObject({ status: "refused", hint: { reason: "outside-section" } });
  });

  it("still asks for a reload when the page's own file is from before an edit", () => {
    const old = "e".repeat(64);
    expect(
      resolve({
        view: view({ instances: [] }),
        request: {
          ...pending,
          marker: `${NONCE}:2:${old}:120:158`,
          sourceLocation: "src/pages/index.astro:30:7",
          sourceDigest: old,
        },
      }),
    ).toMatchObject({
      status: "refused",
      hint: { reason: "preview-identity-mismatch" },
    });
  });

  it("refuses an identity of another boundary rule or route source", () => {
    expect(
      resolve({
        request: { ...pending, marker: `${NONCE}:2:${"b".repeat(64)}:120:158` },
      }),
    ).toMatchObject({ status: "refused", hint: { reason: "preview-identity-mismatch" } });
    expect(
      resolve({ request: { ...pending, marker: `${NONCE}:3:${SRC}:120:158` } }),
    ).toMatchObject({ status: "refused", hint: { reason: "preview-identity-mismatch" } });
  });

  it("is controlled by code (D) when the instance renders no section", () => {
    const unbound = view({ instances: [instance({ section: null, claims: [] })] });
    expect(resolve({ view: unbound })).toMatchObject({
      status: "refused",
      hint: { class: "controlled-by-code", reason: "section-unbound" },
    });
  });

  it.each(["input", "fallback"] as const)(
    "offers only proven %s fields, never defaults or rendered output",
    (kind) => {
      const island = instance({
        serverIsland: true,
        claims: [],
        pageInput: { kind, claims: [{ slot: "hero", field: "title" }] },
        sourceDefaults: { desc: { value: "Code", start: 1, end: 5 } },
      });
      const selection = resolve({ view: view({ instances: [island] }) });
      expect(selection).toMatchObject({
        status: "confirmed",
        sectionId: "hero",
        fields: ["title"],
        pageInput: kind,
      });
      expect(selection).not.toHaveProperty("sourceDefaults");
    },
  );

  it("says a Server Island is edited in Code, for that click only, with or without a section (D2 design §4)", () => {
    for (const island of [
      instance({ section: null, claims: [], serverIsland: true }),
      instance({ claims: [], serverIsland: true }),
    ]) {
      expect(resolve({ view: view({ instances: [island] }) })).toEqual({
        status: "refused",
        hint: {
          class: "controlled-by-code",
          reason: "server-island",
          action: "open-code",
          message:
            "This is a Server Island (server:defer): Astro renders it on its own request after the page, so it can't be edited in Design. Edit it in Code mode.",
        },
      });
    }
    // The same page's other instance is selected as before.
    expect(resolve({ view: view({ instances: [instance({})] }) })).toMatchObject({
      status: "confirmed",
    });
  });

  it("is controlled by code (D) when no declared field is proven from the section", () => {
    const unproven = view({ instances: [instance({ claims: [] })] });
    expect(resolve({ view: unproven })).toMatchObject({
      status: "refused",
      hint: { class: "controlled-by-code", reason: "no-proven-field" },
    });
  });

  it("offers only proven fields that the component declares", () => {
    const partly = view({
      instances: [
        instance({
          declaredFields: ["title"],
          claims: [
            { slot: "hero", field: "title" },
            { slot: "hero", field: "undeclared" },
          ],
        }),
      ],
    });
    expect(resolve({ view: partly })).toMatchObject({
      status: "confirmed",
      fields: ["title"],
    });
  });
});

describe("astroDesignPageStatus", () => {
  it("is checking, confirmed or refused from the view, never from the framework name", () => {
    expect(
      astroDesignPageStatus({
        view: null,
        workspaceSourceGeneration: 7,
        routePath: "/",
      }),
    ).toEqual({ status: "checking" });
    expect(
      astroDesignPageStatus({
        view: view(),
        workspaceSourceGeneration: 7,
        routePath: "/",
      }),
    ).toEqual({ status: "confirmed" });
    expect(
      astroDesignPageStatus({
        view: view(),
        workspaceSourceGeneration: 6,
        routePath: "/",
      }),
    ).toMatchObject({ status: "refused", hint: { reason: "source-stale" } });
  });
});

describe("astroDesignHint", () => {
  it("words binding-missing as this environment, not as a source problem", () => {
    const hint = astroDesignHint("temporarily-unconfirmable", "parser-binding-missing");
    expect(hint.action).toBe("open-code");
    expect(hint.message).toMatch(/environment/i);
    expect(hint.message).toMatch(/Code mode/);
  });

  it("asks to retry a busy parser and to reload a stale identity", () => {
    expect(astroDesignHint("temporarily-unconfirmable", "parser-busy").action).toBe(
      "retry",
    );
    expect(
      astroDesignHint("temporarily-unconfirmable", "preview-identity-mismatch").action,
    ).toBe("reload-preview");
  });

  it("never calls a capability limit an error, and says syntax errors are the file's", () => {
    expect(astroDesignHint("capability-limit", "source-too-large").message).not.toMatch(
      /error/i,
    );
    expect(astroDesignHint("author-syntax", "author-syntax").message).toMatch(
      /syntax error/i,
    );
  });

  it("says Design cannot read this Astro version, and offers Code, when the toolchain has no parser", () => {
    expect(
      astroDesignHint("capability-limit", "parser-toolchain-unsupported"),
    ).toEqual({
      class: "capability-limit",
      reason: "parser-toolchain-unsupported",
      action: "open-code",
      message:
        "Design can't read pages for this site's Astro version. You can edit them in Code mode.",
    });
  });

  it("uses the code-controlled wording only for class D", () => {
    expect(astroDesignHint("controlled-by-code", "analysis-diagnostics").message).toMatch(
      /controlled by code/i,
    );
    for (const klass of [
      "temporarily-unconfirmable",
      "capability-limit",
      "author-syntax",
    ] as const) {
      expect(astroDesignHint(klass, "x").message).not.toMatch(/controlled by code/i);
    }
  });
});

describe("astroWriteIdentity", () => {
  it("is the confirmed identity and Core's component digest, and nothing for Start", () => {
    const selection = resolve();
    expect(astroWriteIdentity(selection)).toEqual({
      identity: MARKER,
      componentDigest: COMPONENT_DIGEST,
    });
    expect(astroWriteIdentity(null)).toEqual({});
    expect(astroWriteIdentity({ status: "checking" })).toEqual({});
  });
});
