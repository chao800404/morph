// @vitest-environment node
import { describe, expect, it } from "vitest";
import { routeIntentDecision } from "./editor-route-intent";

const HOME = "/";
const ROUTE = "/selection-field-home";

const pathsMatch = (left: string | null | undefined, right: string | null | undefined) =>
  (left ?? "/") === (right ?? "/");

const decide = (overrides: Partial<Parameters<typeof routeIntentDecision>[0]> = {}) =>
  routeIntentDecision({
    pendingRoutePath: ROUTE,
    intentAddress: "/editor?templateId=home",
    currentAddress: "/editor?templateId=home",
    searchRoutePath: HOME,
    navigatingRoutePath: null,
    hasRoute: true,
    pathsMatch,
    ...overrides,
  });

describe("a route intent the preview frame reported", () => {
  it("completes the address with the route when nothing moved", () => {
    expect(decide()).toBe("complete");
  });

  it("is dropped when the address moved after it was recorded", () => {
    // The author pressed Back: the address now names the page Back reached.
    // Completing it with the page the editor left would overwrite that entry.
    expect(
      decide({ currentAddress: "/editor?templateId=route&routePath=%2Fother" }),
    ).toBe("dropped");
  });

  it("is settled when the address already names that route", () => {
    expect(decide({ searchRoutePath: ROUTE })).toBe("settled");
  });

  it("is settled when a navigation to that route is already under way", () => {
    expect(decide({ navigatingRoutePath: ROUTE })).toBe("settled");
  });

  it("waits for a route the registry does not know yet", () => {
    expect(decide({ hasRoute: false })).toBe("waiting");
  });

  it("is idle with nothing pending", () => {
    expect(decide({ pendingRoutePath: null })).toBe("idle");
  });

  it("trusts the address even when the intent has no recorded address", () => {
    expect(decide({ intentAddress: null })).toBe("complete");
  });
});
