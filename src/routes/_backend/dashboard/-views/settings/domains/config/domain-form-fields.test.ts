import { describe, expect, it } from "vitest";
import { validateFormField } from "@/lib/validations/form";
import {
  domainFormFields,
  domainRouteFormFields,
  routePathFromChoice,
  WHOLE_STOREFRONT_CHOICE,
} from "./domain-form-fields";

const routes = [
  { path: "/about", hostname: null },
  { path: "/member", hostname: "member.example.com" },
  { path: "/member/orders", hostname: "member.example.com" },
];
const optionsOf = (fields: ReturnType<typeof domainFormFields>) => {
  const field = fields.find((item) => item.name === "routePath");
  return field?.type === "select" ? field.options : null;
};

describe("domainFormFields", () => {
  it("asks only for the hostname until the published pages are known", () => {
    expect(domainFormFields().map((field) => field.name)).toEqual(["hostname"]);
    expect(
      domainFormFields({ available: false, reason: "No release", routes: [] })
        .map((field) => field.name),
    ).toEqual(["hostname"]);
  });

  it("offers the whole storefront first, then each published page no hostname serves yet", () => {
    const fields = domainFormFields({ available: true, reason: null, routes });
    expect(optionsOf(fields)).toEqual([
      { label: "Whole storefront", value: WHOLE_STOREFRONT_CHOICE },
      { label: "/about", value: "/about" },
    ]);
    expect(fields.find((field) => field.name === "routePath")).toMatchObject({
      type: "select",
      value: WHOLE_STOREFRONT_CHOICE,
    });
  });

  it("says that a page subdomain has its own login", () => {
    const fields = domainFormFields({ available: true, reason: null, routes });
    expect(
      fields.find((field) => field.name === "routePath")?.description,
    ).toMatch(/sign in/i);
  });

  it("produces fields the shared form accepts", () => {
    for (const field of domainFormFields({
      available: true,
      reason: null,
      routes,
    })) {
      expect(validateFormField(field)).not.toBeNull();
    }
  });
});

describe("domainRouteFormFields", () => {
  const domain = {
    id: "22222222-2222-4222-8222-222222222222",
    hostname: "member.example.com",
    routePath: "/member",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };

  it("carries the row and the version it was read at, and selects its current page", () => {
    const fields = domainRouteFormFields(domain, {
      available: true,
      reason: null,
      routes,
    });
    expect(fields).toEqual(
      expect.arrayContaining([
        { type: "hidden", name: "id", value: domain.id },
        {
          type: "hidden",
          name: "expectedUpdatedAt",
          value: domain.updatedAt,
        },
      ]),
    );
    expect(fields.find((field) => field.name === "routePath")).toMatchObject({
      type: "select",
      value: "/member",
    });
    // Its own pages stay offered; another hostname's would not be.
    expect(optionsOf(fields)?.map((option) => option.value)).toEqual([
      WHOLE_STOREFRONT_CHOICE,
      "/about",
      "/member",
      "/member/orders",
    ]);
  });

  it("keeps a page the live release no longer has selectable, so saving something else is a choice", () => {
    const fields = domainRouteFormFields(
      { ...domain, routePath: "/retired" },
      { available: true, reason: null, routes },
    );
    expect(optionsOf(fields)?.map((option) => option.value)).toContain(
      "/retired",
    );
    for (const field of fields) expect(validateFormField(field)).not.toBeNull();
  });

  it("offers only the whole storefront when the pages cannot be read", () => {
    const fields = domainRouteFormFields(
      { ...domain, routePath: null },
      { available: false, reason: "No release", routes: [] },
    );
    expect(optionsOf(fields)).toEqual([
      { label: "Whole storefront", value: WHOLE_STOREFRONT_CHOICE },
    ]);
  });

  it("never offers more options than the shared select accepts", () => {
    const many = Array.from({ length: 300 }, (_, index) => ({
      path: `/page-${index}`,
      hostname: null,
    }));
    const fields = domainRouteFormFields(
      { ...domain, routePath: "/page-299" },
      { available: true, reason: null, routes: many },
    );
    const options = optionsOf(fields)!;
    expect(options.length).toBeLessThanOrEqual(100);
    expect(options.map((option) => option.value)).toContain("/page-299");
    for (const field of fields) expect(validateFormField(field)).not.toBeNull();
  });
});

describe("routePathFromChoice", () => {
  it("reads the whole-storefront choice and an empty one as no page", () => {
    expect(routePathFromChoice(WHOLE_STOREFRONT_CHOICE)).toBeNull();
    expect(routePathFromChoice("")).toBeNull();
    expect(routePathFromChoice(null)).toBeNull();
    expect(routePathFromChoice("/member")).toBe("/member");
  });
});
