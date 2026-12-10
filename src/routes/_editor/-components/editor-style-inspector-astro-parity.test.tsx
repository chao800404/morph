/**
 * D2 rows 25 to 27: an Astro section's list is edited by Start's own
 * Inspector controls (`EditorStyleInspector`), not by a copy of them. The
 * panel is handed the section, the `.fields.ts` declaration it reads through
 * the same capability lookup, and the narrowing the shell derived from Core's
 * proof (`astroParity`): which declared fields to draw, which row field an
 * image's position provably reads, and whether a list action may leave now.
 *
 * Every write is the whole top-level list, through `onPropsChange`: the one
 * content write path of the shell.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StorefrontPageDocument } from "@/db/storefront.schema";
import {
  D2_LIST,
  D2_LIST_FIELDS_PATH,
  D2_LIST_PATH,
  D2_LIST_REF,
  d2ListFields,
  d2ListPage,
  d2Rows,
} from "@/lib/test-utils/astro-d3-cases";
import { EditorStyleInspector } from "./editor-style-inspector";

type TestSection = StorefrontPageDocument["sections"][number];

const themeFiles = [
  { path: "astro.config.mjs", content: 'export default { output: "server" };\n' },
  { path: D2_LIST_PATH, content: D2_LIST },
  { path: D2_LIST_FIELDS_PATH, content: d2ListFields() },
  { path: "src/pages/index.astro", content: d2ListPage() },
].map((file) => ({ ...file, mimeType: "text/plain" })) as never;

const rows = d2Rows("gallery");
const stored = {
  heading: "Gallery",
  items: rows,
  count: 3,
  featured: false,
  tone: "plain",
};

function renderAstroList(
  options: {
    listActionAllowed?: () => boolean;
    positionFields?: Record<string, string>;
    fields?: string[];
  } = {},
) {
  const onPropsChange = vi.fn();
  render(
    <EditorStyleInspector
      view="content"
      framework="astro"
      section={
        {
          id: "gallery",
          type: "list",
          componentRef: D2_LIST_REF,
          enabled: true,
          props: stored,
        } as TestSection
      }
      themeFiles={themeFiles}
      selection={null}
      onPropsChange={onPropsChange}
      astroParity={{
        fields: new Set(options.fields ?? ["items"]),
        positionFields: options.positionFields ?? {},
        listActionAllowed: options.listActionAllowed ?? (() => true),
      }}
    />,
  );
  return { onPropsChange };
}

const lastWrite = (onPropsChange: ReturnType<typeof vi.fn>) => {
  const call = onPropsChange.mock.calls.at(-1);
  if (!call) throw new Error("nothing was written");
  return {
    props: call[0] as typeof stored & { items: Record<string, unknown>[] },
    options: call[1] as Record<string, unknown>,
  };
};

const rowCards = () =>
  screen
    .getAllByRole("button", { name: "Remove" })
    .map((button) => button.parentElement!.parentElement!);

describe("an Astro section's list in Start's Inspector (D2 rows 25, 26)", () => {
  it("draws only the fields the shell names: the list, not the section's other declared fields", () => {
    renderAstroList();
    expect(screen.getByText("Items")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Add entry" })).toBeTruthy();
    // Heading is the labelled Astro input's; count, featured and tone are
    // deferred (Q4). None of them is drawn here.
    expect(screen.queryByDisplayValue("Gallery")).toBeNull();
    expect(screen.queryByText("Count")).toBeNull();
    expect(screen.queryByText("Featured")).toBeNull();
    expect(screen.queryByText("Tone")).toBeNull();
    expect(screen.queryAllByRole("spinbutton")).toEqual([]);
    // No TSX reading of the `.astro` component: no syntax alert, no header.
    expect(screen.queryByText("TSX Syntax Errors in Source")).toBeNull();
    expect(screen.queryByText(/Edit in Code/)).toBeNull();
  });

  it("row 25: a row's field edit writes the whole list, the other row and every other prop as stored", () => {
    const { onPropsChange } = renderAstroList();
    const title = screen.getByDisplayValue("gallery first");
    fireEvent.input(title, { target: { value: "edited" } });
    const { props, options } = lastWrite(onPropsChange);
    expect(props).toEqual({
      ...stored,
      items: [{ ...rows[0], title: "edited" }, rows[1]],
    });
    expect(options.inputFieldPath).toBe("items.0.title");
    expect(options.listActionPath).toBeUndefined();
  });

  it("row 26: Add entry appends one row with an id and every declared row field", () => {
    const { onPropsChange } = renderAstroList();
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    const { props, options } = lastWrite(onPropsChange);
    expect(props.items.slice(0, 2)).toEqual(rows);
    expect(props.items).toHaveLength(3);
    expect(Object.keys(props.items[2]!).sort()).toEqual([
      "id",
      "image",
      "imagePosition",
      "title",
    ]);
    expect(String(props.items[2]!.id)).toMatch(/^morph-/);
    expect(options.listActionPath).toBe("items");
    expect({ ...props, items: undefined }).toEqual({
      ...stored,
      items: undefined,
    });
  });

  it("row 26: Remove takes exactly that row", () => {
    const { onPropsChange } = renderAstroList();
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
    const { props, options } = lastWrite(onPropsChange);
    expect(props).toEqual({ ...stored, items: [rows[1]] });
    expect(options.listActionPath).toBe("items");
  });

  it("row 26: Move down and Move up swap two rows, values and ids intact", () => {
    const { onPropsChange } = renderAstroList();
    const first = within(rowCards()[0]!);
    expect(
      (first.getByRole("button", { name: "Move up" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(first.getByRole("button", { name: "Move down" }));
    const down = lastWrite(onPropsChange);
    expect(down.props).toEqual({ ...stored, items: [rows[1], rows[0]] });
    expect(down.options.listActionPath).toBe("items");
    // One structural change to the list, as Start's canvas reorder stages
    // it: left to be found leaf by leaf, every field of both rows would be
    // staged on its own and the write refused (Mac run d2a-list-5968abf).
    expect(down.options.inputFieldPath).toBe("items");
    // The cards follow the rows: the first card is now the second row's.
    const nowFirst = within(rowCards()[0]!);
    expect(nowFirst.getByDisplayValue("gallery second")).toBeTruthy();
    const last = within(rowCards()[1]!);
    expect(
      (last.getByRole("button", { name: "Move down" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(last.getByRole("button", { name: "Move up" }));
    expect(lastWrite(onPropsChange).props).toEqual(stored);
  });

  it("refuses every list action while the shell says the page's basis does not prove one", () => {
    const { onPropsChange } = renderAstroList({
      listActionAllowed: () => false,
    });
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
    fireEvent.click(
      within(rowCards()[0]!).getByRole("button", { name: "Move down" }),
    );
    expect(onPropsChange).not.toHaveBeenCalled();
    // The list is as it was.
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(2);
    expect(
      within(rowCards()[0]!).getByDisplayValue("gallery first"),
    ).toBeTruthy();
  });
});

describe("an Astro list image's position (D2 row 27)", () => {
  it("offers Start's Object position control for the row field Core proved, showing the stored value", () => {
    renderAstroList({ positionFields: { items: "imagePosition" } });
    const controls = screen.getAllByRole("combobox", {
      name: "Object position",
    });
    expect(controls).toHaveLength(2);
    // Shown as stored, never normalized.
    expect(controls[0]!.textContent).toContain("30% center");
    // The proven field is the control's, not also a free text input.
    expect(screen.queryByDisplayValue("30% center")).toBeNull();
  });

  it("writes the chosen position into that row of the whole list", async () => {
    const { onPropsChange } = renderAstroList({
      positionFields: { items: "imagePosition" },
    });
    const trigger = screen.getAllByRole("combobox", {
      name: "Object position",
    })[1]!;
    fireEvent.keyDown(trigger, { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const option = screen.getByRole("option", { name: "Top" });
    fireEvent.keyDown(option, { key: "Enter" });
    fireEvent.click(option);
    const { props, options } = lastWrite(onPropsChange);
    expect(props).toEqual({
      ...stored,
      items: [rows[0], { ...rows[1], imagePosition: "top" }],
    });
    expect(options.inputFieldPath).toBe("items.1.imagePosition");
  });

  it("leaves the row field a plain text input where no position is proven", () => {
    renderAstroList();
    expect(
      screen.queryAllByRole("combobox", { name: "Object position" }),
    ).toEqual([]);
    expect(screen.getByDisplayValue("30% center")).toBeTruthy();
  });
});
