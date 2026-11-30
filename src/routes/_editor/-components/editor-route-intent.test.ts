// @vitest-environment node
import { describe, expect, it } from "vitest";
import { routeIntentDecision } from "./editor-route-intent";

const HOME = "/";
const ROUTE = "/selection-field-home";

const pathsMatch = (
  left: string | null | undefined,
  right: string | null | undefined,
) => (left ?? "/") === (right ?? "/");

const decide = (
  overrides: Partial<Parameters<typeof routeIntentDecision>[0]> = {},
) =>
  routeIntentDecision({
    pendingRoutePath: ROUTE,
    intentRoutePath: HOME,
    currentRoutePath: HOME,
    searchRoutePath: HOME,
    navigatingRoutePath: null,
    hasRoute: true,
    pathsMatch,
    ...overrides,
  });

describe("a route intent the preview frame or toolbar reported", () => {
  it("completes the address with the route when nothing moved", () => {
    expect(decide()).toBe("complete");
  });

  it("is dropped when the editor's page moved after it was recorded", () => {
    // The author pressed Back to another page: completing the address with
    // the page the editor left would overwrite the entry they are looking at.
    expect(decide({ currentRoutePath: "/selection-field-other" })).toBe(
      "dropped",
    );
  });

  it("is settled when the address already names that route", () => {
    expect(decide({ searchRoutePath: ROUTE })).toBe("settled");
  });

  it("is settled when a navigation to that route is under way", () => {
    expect(decide({ navigatingRoutePath: ROUTE })).toBe("settled");
  });

  it("is settled even when the recorded page already moved on", () => {
    // A replace to the intended destination updates the URL while its route
    // is still loading; that is on its way there, not a move away.
    expect(
      decide({ searchRoutePath: ROUTE, currentRoutePath: "/other" }),
    ).toBe("settled");
  });

  it("waits for a route the registry does not know yet", () => {
    expect(decide({ hasRoute: false })).toBe("waiting");
  });

  it("is idle with nothing pending", () => {
    expect(decide({ pendingRoutePath: null })).toBe("idle");
  });

  it("trusts the page when the intent has no recorded origin", () => {
    expect(decide({ intentRoutePath: null })).toBe("complete");
  });

  it("does not drop for a same-page rewrite (canonical id, search, slash)", () => {
    // The route path is the page identity; these change the URL only.
    expect(decide({ currentRoutePath: HOME, searchRoutePath: HOME })).toBe(
      "complete",
    );
  });
});
