import { describe, expect, it } from "vitest";
import { pageContentOverview } from "./page-content-overview";

describe("pageContentOverview", () => {
  it("shows a section's own words and counts lists, in the page's order", () => {
    expect(
      pageContentOverview([
        {
          id: "hero",
          type: "hero",
          name: "Hero",
          props: { title: "  Stone\n has  grain ", items: [1, 2], empty: "" },
        },
        { id: "faq", type: "faq", enabled: false },
      ]),
    ).toEqual([
      {
        id: "hero",
        label: "Hero",
        hidden: false,
        shared: false,
        values: [
          { key: "title", text: "Stone has grain" },
          { key: "items", text: "2 items" },
        ],
        more: 0,
      },
      {
        id: "faq",
        label: "faq",
        hidden: true,
        shared: false,
        values: [],
        more: 0,
      },
    ]);
  });

  it("lists the layout's sections after the page's own", () => {
    const rows = pageContentOverview(
      ["header", "footer", "hero"].map((id) => ({ id, type: id })),
      undefined,
      new Set(["header", "footer"]),
    );
    expect(rows.map((row) => [row.id, row.shared])).toEqual([
      ["hero", false],
      ["header", true],
      ["footer", true],
    ]);
  });

  it("leaves out addresses, colors, classes and objects", () => {
    const [section] = pageContentOverview([
      {
        id: "a",
        type: "a",
        props: {
          href: "contact",
          link: "/about",
          site: "https://example.com",
          tone: "#1c1b19",
          paint: "rgb(0, 0, 0)",
          className: "py-4",
          image: { source: "media" },
          title: "Kept",
        },
      },
    ]);
    expect(section!.values).toEqual([{ key: "title", text: "Kept" }]);
  });

  it("limits the values and leaves out sections the page does not render", () => {
    const props = { a: "1", b: "2", c: "3", d: "4", e: "5" };
    const rows = pageContentOverview(
      [
        { id: "a", type: "a", props },
        { id: "spare", type: "spare", props },
      ],
      new Set(["spare"]),
    );
    expect(rows.map((row) => row.id)).toEqual(["a"]);
    expect(rows[0]!.values).toHaveLength(3);
    expect(rows[0]!.more).toBe(2);
  });
});
