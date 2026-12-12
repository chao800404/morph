import { describe, expect, it } from "vitest";

import type {
  AstroRouteBindingInstance,
  AstroRouteBindingsView,
} from "../source-language/astro-route-bindings";
import {
  ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE,
  ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
  ASTRO_SECTION_RENDERED_TWICE_MESSAGE,
  ASTRO_SECTION_VISIBILITY_MIXED_MESSAGE,
  ASTRO_SECTIONS_CHECKING_MESSAGE,
  ASTRO_SECTIONS_UNCONFIRMED_MESSAGE,
  astroHideUnsupportedMessage,
  astroPanelSections,
  astroSectionVisibilityRefusalMessage,
  astroVisibilityBasisRequests,
} from "./astro-section-visibility";

const SRC = "a".repeat(64);
const DIGEST = "b".repeat(64);
const NONCE = "0123456789abcdef";

function instance(
  section: string | null,
  start: number,
): AstroRouteBindingInstance {
  return {
    identity: { rule: 1, src: SRC, start, end: start + 20 },
    componentDigest: DIGEST,
    componentPath: "src/components/Team.astro",
    componentName: "Team",
    section,
    componentRef: "Team",
    sectionType: "team",
    declaredFields: [],
    claims: [],
  } as AstroRouteBindingInstance;
}

function view(
  extra: Partial<AstroRouteBindingsView> = {},
): AstroRouteBindingsView {
  return {
    routePath: "/about",
    routeFile: "src/pages/about.astro",
    sourceGeneration: 4,
    routeSourceDigest: SRC,
    boundaryRule: 1,
    status: { kind: "confirmed" },
    instances: [instance("intro", 10), instance("team", 40)],
    hide: {
      status: "planned",
      sections: {
        intro: { supported: true },
        team: {
          supported: false,
          reason: "early-computation",
          message: "its content is read before the page renders.",
          detail: "x",
        },
      },
    },
    ...extra,
  };
}

const STORED = [
  { id: "intro", type: "intro", name: "Intro" },
  { id: "team", type: "team" },
  { id: "faq", type: "faq", enabled: false },
];

describe("astroPanelSections", () => {
  it("lists every stored section, in order, with why its eye is off", () => {
    expect(astroPanelSections({ stored: STORED, view: view() })).toEqual([
      { id: "intro", label: "Intro", enabled: true, toggleUnavailable: null },
      {
        id: "team",
        label: "team",
        enabled: true,
        toggleUnavailable:
          "This section can't be hidden on this page: its content is read before the page renders. Nothing was changed.",
      },
      {
        id: "faq",
        label: "faq",
        enabled: false,
        toggleUnavailable: ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
      },
    ]);
  });

  it("allows Show on a hidden section whatever the plan says", () => {
    const rows = astroPanelSections({
      stored: [{ id: "team", type: "team", enabled: false }],
      view: view({ hide: { status: "unavailable", detail: "down" } }),
    });
    expect(rows[0]).toMatchObject({ enabled: false, toggleUnavailable: null });
  });

  it("says why before the view is read, when it is refused, or without a plan", () => {
    const stored = [{ id: "intro", type: "intro" }];
    expect(
      astroPanelSections({ stored, view: null })[0]!.toggleUnavailable,
    ).toBe(ASTRO_SECTIONS_CHECKING_MESSAGE);
    expect(
      astroPanelSections({
        stored,
        view: view({
          status: {
            kind: "refused",
            class: "temporarily-unconfirmable",
            reason: "parser-busy",
            detail: "d",
          },
        }),
      })[0]!.toggleUnavailable,
    ).toBe(ASTRO_SECTIONS_UNCONFIRMED_MESSAGE);
    expect(
      astroPanelSections({ stored, view: view({ hide: undefined }) })[0]!
        .toggleUnavailable,
    ).toBe(ASTRO_SECTIONS_CHECKING_MESSAGE);
    expect(
      astroPanelSections({
        stored,
        view: view({ hide: { status: "unavailable", detail: "down" } }),
      })[0]!.toggleUnavailable,
    ).toBe(ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE);
  });

  it("refuses a section the page renders twice, shown or hidden", () => {
    const twice = view({
      instances: [instance("intro", 10), instance("intro", 60)],
    });
    for (const enabled of [true, false]) {
      expect(
        astroPanelSections({
          stored: [{ id: "intro", type: "intro", enabled }],
          view: twice,
        })[0]!.toggleUnavailable,
      ).toBe(ASTRO_SECTION_RENDERED_TWICE_MESSAGE);
    }
  });
});

describe("astroVisibilityBasisRequests", () => {
  it("issues one basis per section rendered once, from Core's instance and the stored visibility", () => {
    const requests = astroVisibilityBasisRequests({
      stored: [
        { id: "intro", type: "intro" },
        { id: "team", type: "team", enabled: false },
        { id: "faq", type: "faq" },
      ],
      view: view(),
      nonce: NONCE,
    });
    expect(requests).toEqual([
      {
        sectionId: "intro",
        identity: `${NONCE}:1:${SRC}:10:30`,
        componentDigest: DIGEST,
        expect: "shown",
      },
      {
        sectionId: "team",
        identity: `${NONCE}:1:${SRC}:40:60`,
        componentDigest: DIGEST,
        expect: "hidden",
      },
    ]);
  });

  it("issues nothing without a nonce of the page or a confirmed view", () => {
    const stored = [{ id: "intro", type: "intro" }];
    expect(
      astroVisibilityBasisRequests({ stored, view: view(), nonce: null }),
    ).toEqual([]);
    expect(
      astroVisibilityBasisRequests({ stored, view: view(), nonce: "XYZ" }),
    ).toEqual([]);
    expect(
      astroVisibilityBasisRequests({ stored, view: null, nonce: NONCE }),
    ).toEqual([]);
  });
});

describe("astroSectionVisibilityRefusalMessage", () => {
  it("names each refusal of the visibility write", () => {
    expect(
      astroSectionVisibilityRefusalMessage({
        error: "SECTION_HIDE_UNSUPPORTED",
        message: "its content is read before the page renders.",
      }),
    ).toBe(
      astroHideUnsupportedMessage(
        "its content is read before the page renders",
      ),
    );
    expect(
      astroSectionVisibilityRefusalMessage({
        error: "SECTION_SOURCE_UNCONFIRMED",
        errors: { reason: ["section-visibility-mixed"] },
        message: "x",
      }),
    ).toBe(ASTRO_SECTION_VISIBILITY_MIXED_MESSAGE);
    expect(
      astroSectionVisibilityRefusalMessage({
        error: "SECTION_SOURCE_UNCONFIRMABLE",
        errors: { reason: ["hide-plan-unavailable"] },
        message: "x",
      }),
    ).toBe(ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE);
  });

  it("keeps the server's message for anything else", () => {
    expect(
      astroSectionVisibilityRefusalMessage({
        error: "SECTION_SOURCE_UNCONFIRMABLE",
        errors: { reason: ["parser-unavailable"] },
        message: "x",
      }),
    ).toBeNull();
    expect(
      astroSectionVisibilityRefusalMessage({ error: "OTHER", message: "x" }),
    ).toBeNull();
  });
});
