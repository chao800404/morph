import { describe, expect, it } from "vitest";

import {
  outlineContents,
  type OutlineItem,
  type OutlineNode,
} from "./content-outline";

const node = (id: string, parentId: string | null): OutlineNode => ({
  id,
  parentId,
  label: id,
  kind: "container",
  tagName: "div",
  target: { sectionId: "/", sourceLocation: id, isSection: false },
});
const NODES = [
  node("page", null),
  node("nav", "page"),
  node("help", "nav"),
  node("help-text", "help"),
  node("set", "nav"),
  node("set-text", "set"),
  node("hero", "page"),
  node("cat", "hero"),
  node("wink", "hero"),
  node("title", "hero"),
  node("title-in", "title"),
  node("letter", "title-in"),
  node("cards", "page"),
  node("card", "cards"),
  node("card-in", "card"),
  node("strong", "card-in"),
  node("small", "card-in"),
  node("svg", "card"),
  node("other", "cards"),
  node("other-text", "other"),
];
const ALL = [
  ...["help", "help-text", "set", "set-text", "cat", "wink"],
  ...["letter", "letter", "card", "strong", "small", "other", "other-text"],
];
const say = (items: readonly OutlineItem<string>[]): unknown[] =>
  items.map((item) =>
    "entry" in item
      ? item.entry
      : { [`${item.node.id}${item.open ? "+" : ""}`]: say(item.items) },
  );
const outline = (entries: string[], selected: string) => {
  const items = outlineContents(entries, (entry) => entry, NODES, selected);
  return items && say(items);
};

describe("outlineContents", () => {
  it("has the tree's groups and order, open where the selection is", () => {
    expect(outline(ALL, "small")).toEqual([
      { nav: [{ help: ["help", "help-text"] }, { set: ["set", "set-text"] }] },
      { hero: ["cat", "wink", { title: ["letter", "letter"] }] },
      {
        "cards+": [
          { "card+": ["card", "strong", "small"] },
          { other: ["other", "other-text"] },
        ],
      },
    ]);
  });

  it("opens the group of an element that has no content itself", () => {
    expect(outline(ALL, "svg")!.at(-1)).toEqual({
      "cards+": [
        { "card+": ["card", "strong", "small"] },
        { other: ["other", "other-text"] },
      ],
    });
  });

  it("is all open inside the selection, which needs no name again", () => {
    expect(outline(ALL.slice(0, 4), "nav")).toEqual([
      { "help+": ["help", "help-text"] },
      { "set+": ["set", "set-text"] },
    ]);
    expect(outline(["card", "strong", "small"], "card")).toEqual([
      "card",
      "strong",
      "small",
    ]);
  });

  it("does not guess where the tree does not list a content", () => {
    expect(outline(["cat", "unknown"], "cat")).toBeNull();
  });
});
