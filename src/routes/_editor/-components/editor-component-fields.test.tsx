import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { ComponentField } from "@/lib/storefront/ast/component-fields";
import {
  componentFieldsHold,
  EditorComponentFields,
} from "./editor-component-fields";
import type { EditorComponentFieldsValue } from "./use-component-field-editing";

vi.mock("./editor-media-field", () => ({
  EditorMediaField: ({ label }: { label: string }) => <div>{label}</div>,
}));

const PATH = "src/pages/index.astro";
const PAGES = [
  { path: "/", label: "Home" },
  { path: "/shop", label: "Shop" },
];
const written = (
  id: string,
  kind: "text" | "link",
  value: string,
  start: number,
): ComponentField => ({
  id,
  label: id,
  path: PATH,
  line: start,
  kind,
  text: {
    line: start,
    column: 1,
    expression: value,
    origin: {
      kind: "string",
      path: PATH,
      start,
      end: start + 1,
      value,
      line: start,
    },
  } as unknown as Extract<ComponentField, { kind: "text" }>["text"],
});

function setup(): EditorComponentFieldsValue {
  const title = written("title", "text", "Welcome", 10);
  return {
    levels: [
      {
        name: "PrimaryCTA",
        path: "src/components/Hero.astro",
        line: 3,
        fields: [written("url", "link", "/shop", 5)],
      },
      {
        name: "HeroSection",
        path: PATH,
        line: 8,
        fields: [
          title,
          {
            id: "cards",
            label: "Cards",
            path: PATH,
            line: 12,
            kind: "list",
            list: {
              path: PATH,
              start: 0,
              end: 9,
              rows: [
                [1, 2],
                [3, 4],
              ],
            },
            rows: [
              written("cards.0", "text", "First", 12),
              written("cards.1", "text", "Second", 13),
            ],
          },
          {
            id: "size",
            label: "Size",
            path: PATH,
            line: 9,
            kind: "code",
            value: "lg",
          },
        ],
      },
    ],
    origins: "text" in title && title.text.origin ? [title.text.origin] : [],
    pictures: [],
    pictureOf: () => ({ path: null, shared: false }),
    onEdit: vi.fn(),
    onOpen: vi.fn(),
  };
}

it("shows the component that is given the clicked text first", () => {
  const value = setup();
  const { container } = render(
    <EditorComponentFields value={value} pages={PAGES} />,
  );
  expect(
    screen
      .getAllByRole("button", { name: /HeroSection|PrimaryCTA/ })
      .map(({ textContent }) => textContent),
  ).toEqual(["HeroSection", "PrimaryCTA"]);
  expect(
    container
      .querySelector("[data-clicked]")
      ?.getAttribute("data-component-field"),
  ).toBe("title");
  expect(componentFieldsHold(value, value.origins[0]!)).toBe(true);
  expect(screen.getByText("Size: lg · Controlled in code")).toBeTruthy();
});

it("writes a text when it is left, and only when it changed", () => {
  const value = setup();
  render(<EditorComponentFields value={value} pages={[]} />);
  const input = screen.getByRole("textbox", { name: "title" });
  fireEvent.blur(input);
  expect(value.onEdit).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "Hello" } });
  fireEvent.blur(input);
  expect(value.onEdit).toHaveBeenCalledWith(1, "title", {
    type: "value",
    value: "Hello",
  });
});

it("moves, removes and adds a list's rows", () => {
  const value = setup();
  render(<EditorComponentFields value={value} pages={[]} />);
  const list = within(screen.getByRole("group", { name: "Cards" }));
  fireEvent.click(list.getAllByRole("button", { name: "Move down" })[0]!);
  fireEvent.click(list.getAllByRole("button", { name: "Remove" })[1]!);
  fireEvent.click(list.getByRole("button", { name: "Add" }));
  expect(vi.mocked(value.onEdit).mock.calls).toEqual([
    [1, "cards", { type: "move", index: 0, to: 1 }],
    [1, "cards", { type: "remove", index: 1 }],
    [1, "cards", { type: "add" }],
  ]);
});

it("goes to the component inside, and offers its link the pages", () => {
  const value = setup();
  render(<EditorComponentFields value={value} pages={PAGES} />);
  fireEvent.click(screen.getByRole("button", { name: "PrimaryCTA" }));
  const link = screen.getByRole("combobox", { name: "url page" });
  expect(link.textContent).toBe("Shop");
  fireEvent.keyDown(link, { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: "Home" }));
  expect(value.onEdit).toHaveBeenCalledWith(0, "url", {
    type: "value",
    value: "/",
  });
});

it("does not offer again what the element's own fields already are", () => {
  const value = setup();
  render(
    <EditorComponentFields
      value={value}
      pages={[]}
      isShown={(field) => field.id === "url"}
    />,
  );
  expect(screen.queryByRole("button", { name: "PrimaryCTA" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "title" })).toBeTruthy();
});

it("edits a date, a number, a switch and a choice as what they are", () => {
  const value = setup();
  const literal = (id: string, kind: "number" | "boolean", now: string) =>
    ({
      id,
      label: id,
      path: PATH,
      line: 1,
      kind,
      literal: { path: PATH, start: 0, end: now.length, value: now },
    }) as const;
  const text = (id: string, now: string) => {
    const field = written(id, "text", now, 1);
    if (!("text" in field)) throw new Error("no text");
    return field.text;
  };
  const base = { path: PATH, line: 1 };
  const fields: ComponentField[] = [
    {
      ...base,
      id: "a",
      label: "Starts",
      kind: "date",
      text: text("a", "2027-01-31"),
    },
    {
      ...base,
      id: "c",
      label: "Side",
      kind: "select",
      text: text("c", "left"),
      options: ["left", "right"],
    },
    literal("Rating", "number", "4"),
    literal("Shown", "boolean", "true"),
  ];
  render(
    <EditorComponentFields
      value={{
        ...value,
        origins: [],
        levels: [{ name: "Card", path: PATH, line: 1, fields }],
      }}
      pages={[]}
    />,
  );
  const date = screen.getByLabelText<HTMLInputElement>("Starts");
  expect(date.type).toBe("date");
  fireEvent.change(date, { target: { value: "2027-02-01" } });
  expect(value.onEdit).not.toHaveBeenCalled();
  fireEvent.blur(date);
  expect(value.onEdit).toHaveBeenLastCalledWith(0, "a", {
    type: "value",
    value: "2027-02-01",
  });
  const rating = screen.getByLabelText("Rating");
  fireEvent.change(rating, { target: { value: "5" } });
  fireEvent.blur(rating);
  expect(value.onEdit).toHaveBeenLastCalledWith(0, "Rating", {
    type: "literal",
    value: 5,
  });
  fireEvent.click(screen.getByRole("checkbox", { name: "Shown" }));
  expect(value.onEdit).toHaveBeenLastCalledWith(0, "Shown", {
    type: "literal",
    value: false,
  });
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Side" }), {
    key: "Enter",
  });
  fireEvent.click(screen.getByRole("option", { name: "right" }));
  expect(value.onEdit).toHaveBeenLastCalledWith(0, "c", {
    type: "value",
    value: "right",
  });
  expect(value.onEdit).toHaveBeenCalledTimes(4);
});
