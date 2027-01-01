import { describe, expect, it } from "vitest";
import { cmsConfig as config } from "@/cms.config";
import {
  finishStoreSetupInputSchema,
  isCommerceSlug,
  setupTasks,
  withoutCommerce,
} from "./store-setup";

const slugs = (
  groups: { collections: { slug: string; items?: { slug: string }[] }[] }[],
) =>
  groups.flatMap((group) =>
    group.collections.flatMap((item) => [
      item.slug,
      ...(item.items ?? []).map((sub) => sub.slug),
    ]),
  );

describe("the menu of a store that does not sell", () => {
  it("has no shop entry, and keeps the site's own", () => {
    const left = [
      ...slugs(withoutCommerce(config.collections.global)),
      ...slugs(withoutCommerce(config.collections.settings)),
    ];
    expect(left.filter(isCommerceSlug)).toEqual([]);
    expect(left).toEqual(
      expect.arrayContaining(["online-store", "customers", "store", "users"]),
    );
  });

  it("hides entries the menu really has", () => {
    const before = [
      ...slugs(config.collections.global),
      ...slugs(config.collections.settings),
    ];
    expect(before.filter(isCommerceSlug).length).toBeGreaterThan(10);
  });
});

const nothing = {
  publish: false,
  domain: false,
  "api-key": false,
  region: false,
  product: false,
  location: false,
  shipping: false,
  tax: false,
  order: false,
  staff: false,
  google: false,
};

describe("the tasks", () => {
  it("ask an API-only store for a key, not for a site or a domain", () => {
    const ids = setupTasks(
      { siteSource: "api", commerceEnabled: false },
      nothing,
    ).map((task) => task.id);
    expect(ids).toEqual(["api-key", "staff"]);
  });

  it("are those of a shop when the guide was closed", () => {
    const ids = setupTasks(
      { siteSource: null, commerceEnabled: true },
      nothing,
    ).map((task) => task.id);
    expect(ids).toContain("publish");
    expect(ids).toContain("region");
  });
});

it("a shop needs a country and a currency; a site does not", () => {
  const site = {
    name: "A",
    siteSource: "template",
    siteFramework: "astro",
  };
  expect(
    finishStoreSetupInputSchema.safeParse({ ...site, commerceEnabled: true })
      .success,
  ).toBe(false);
  expect(
    finishStoreSetupInputSchema.safeParse({ ...site, commerceEnabled: false })
      .success,
  ).toBe(true);
});
