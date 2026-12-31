import { describe, expect, it } from "vitest";
import {
  findBreadcrumbsFromCollections,
  findCollection,
} from "@/lib/config/navigation";
import { General } from "../general";
import { Marketing } from "./index";

describe("Marketing navigation hierarchy", () => {
  it("lists Google right after Promotions, and Settings no longer does", () => {
    const slugs = Marketing.collections.map(({ slug }) => slug);
    expect(slugs[slugs.indexOf("promotions") + 1]).toBe("google");
    expect(findCollection([General], "google")).toBeUndefined();
  });

  it("nests Ads under Google and keeps its address", () => {
    const google = Marketing.collections.find(({ slug }) => slug === "google");
    expect(google?.items?.map(({ title, slug }) => ({ title, slug }))).toEqual([
      { title: "Ads", slug: "google-ads" },
    ]);
    expect(Marketing.collections.map(({ slug }) => slug)).not.toContain(
      "google-ads",
    );
    expect(
      findBreadcrumbsFromCollections([Marketing], ["google-ads"]),
    ).toEqual([
      { name: "Google", href: "/dashboard/google" },
      { name: "Ads", href: "/dashboard/google-ads" },
    ]);
  });

  it("nests campaigns and gift cards under Promotions without changing their routes", () => {
    const promotions = Marketing.collections.find(
      (collection) => collection.slug === "promotions",
    );

    expect(promotions?.items?.map(({ slug }) => slug)).toEqual([
      "campaigns",
      "gift-cards",
    ]);
    expect(Marketing.collections.map(({ slug }) => slug)).not.toEqual(
      expect.arrayContaining(["campaigns", "gift-cards"]),
    );

    for (const slug of ["campaigns", "gift-cards"]) {
      expect(findCollection([Marketing], slug)?.slug).toBe(slug);
    }

    const children = [
      { slug: "campaigns", name: "Campaigns" },
      { slug: "gift-cards", name: "Gift Cards" },
    ];

    for (const { slug, name } of children) {
      expect(findBreadcrumbsFromCollections([Marketing], [slug])).toEqual([
        { name: "Promotions", href: "/dashboard/promotions" },
        { name, href: `/dashboard/${slug}` },
      ]);
    }
  });
});
