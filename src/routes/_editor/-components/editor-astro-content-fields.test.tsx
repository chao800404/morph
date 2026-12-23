import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AstroInspectorField } from "@/lib/storefront/editor/astro-inspector-write";
import {
  EditorAstroContentFields,
  type EditorAstroContent,
} from "./editor-astro-content-fields";

// D3 rows 5-9: a declared field Design cannot prove writable for this call
// site (a literal override, a plain literal, a value through author code, a
// value the page passes itself) is shown as controlled by code, with no
// input, so nothing the author does on it writes. Its sibling stays
// editable (rule 02 section 5.3.1).
const selection = {};

function content(
  fields: readonly AstroInspectorField[],
  onChange = vi.fn(),
): EditorAstroContent {
  return {
    sectionId: "hero",
    resetKey: "home:hero:1",
    fields,
    values: () => ({ title: "SALE", desc: "SALE" }),
    shown: { generation: 4, selection },
    heldFields: () => new Set(),
    onChange,
    onBlur: vi.fn(),
    onOpenInCode: vi.fn(),
  };
}

describe("EditorAstroContentFields", () => {
  it("shows a field controlled by code as such, with no input, and its sibling edits", () => {
    const onChange = vi.fn();
    render(
      <EditorAstroContentFields
        content={content(
          [
            {
              key: "title",
              label: "Title",
              input: null,
              codeOnly: "controlled-by-code",
            },
            { key: "desc", label: "Desc", input: "text", codeOnly: null },
          ],
          onChange,
        )}
      />,
    );
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    const notice = document.querySelector(
      '[data-astro-field-code-controlled="title"]',
    );
    expect(notice?.textContent).toBe(
      "Title is controlled by code on this page. Edit it in Code mode.",
    );
    const desc = screen.getByRole("textbox", { name: "Desc" });
    expect((desc as HTMLInputElement).value).toBe("SALE");
    fireEvent.change(desc, { target: { value: "new" } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("desc", "new", 4);
  });

  it("tells a type Design does not edit yet apart from a field the code controls", () => {
    render(
      <EditorAstroContentFields
        content={content([
          {
            key: "image",
            label: "Image",
            input: null,
            codeOnly: "unsupported-type",
          },
        ])}
      />,
    );
    expect(
      document.querySelector('[data-astro-field-code-controlled="image"]'),
    ).toBeNull();
    expect(screen.getByText("Image: edit this field in Code mode.")).toBeTruthy();
  });
  // Owner decision Q4: number, boolean and select are controlled by code on
  // an Astro page. The label is the owner's wording; there is no input, and
  // the only action opens Code.
  it("labels a deferred number, boolean or select as controlled by code, with only the jump to Code", () => {
    const value = content([
      { key: "count", label: "Count", input: null, codeOnly: "deferred-type" },
      {
        key: "featured",
        label: "Featured",
        input: null,
        codeOnly: "deferred-type",
      },
      { key: "tone", label: "Tone", input: null, codeOnly: "deferred-type" },
    ]);
    render(<EditorAstroContentFields content={value} />);
    for (const [key, label] of [
      ["count", "Count"],
      ["featured", "Featured"],
      ["tone", "Tone"],
    ] as const) {
      const row = document.querySelector(
        `[data-astro-field-code-controlled="${key}"]`,
      );
      expect(row?.getAttribute("data-astro-field-reason")).toBe(
        "deferred-type",
      );
      expect(row?.querySelector("p")?.textContent).toBe(
        `${label}: Controlled in code`,
      );
    }
    for (const role of [
      "textbox",
      "spinbutton",
      "checkbox",
      "switch",
      "combobox",
    ]) {
      expect(screen.queryAllByRole(role)).toEqual([]);
    }
    fireEvent.click(screen.getByRole("button", { name: "Open Tone in Code" }));
    expect(value.onOpenInCode).toHaveBeenCalledTimes(1);
    expect(value.onChange).not.toHaveBeenCalled();
  });

  it("draws nothing of its own for a list or an image: Start's controls draw those", () => {
    render(
      <EditorAstroContentFields
        content={content([
          { key: "items", label: "Items", input: "array", codeOnly: null },
          { key: "image", label: "Image", input: "image", codeOnly: null },
          { key: "more", label: "More", input: null, codeOnly: "unstored-list" },
        ])}
      />,
    );
    expect(screen.queryByText(/Items/)).toBeNull();
    expect(screen.queryByText(/^Image/)).toBeNull();
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(
      document.querySelector('[data-astro-field-unstored-list="more"]'),
    ).not.toBeNull();
  });
  // D2 row 31: Start's own code-default field (the badge and markers of
  // `InspectorField`), committed when the input is left, never as typed.
  it("shows a component code default as Start does, and commits it on blur only", () => {
    const onSourceDefaultChange = vi.fn();
    const field: AstroInspectorField = {
      key: "desc",
      label: "Desc",
      input: "code-default",
      codeOnly: null,
      sourceDefault: {
        componentPath: "src/components/Hero.astro",
        value: "Default desc",
        start: 40,
        end: 54,
      },
    };
    const value = { ...content([field]), onSourceDefaultChange };
    render(<EditorAstroContentFields content={value} />);
    const card = document.querySelector(
      '[data-astro-field-code-default="desc"] [data-slot="inspector-content-field"]',
    );
    expect(card?.getAttribute("data-content-store")).toBe("source-default");
    expect(
      card?.querySelector('[data-slot="inspector-code-default-badge"]')
        ?.textContent,
    ).toBe("Component code default");
    const input = screen.getByRole("textbox", { name: "Desc" });
    expect((input as HTMLInputElement).value).toBe("Default desc");
    fireEvent.change(input, { target: { value: "half a wo" } });
    expect(onSourceDefaultChange).not.toHaveBeenCalled();
    expect(value.onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "New default" } });
    fireEvent.blur(input);
    expect(onSourceDefaultChange).toHaveBeenCalledTimes(1);
    expect(onSourceDefaultChange).toHaveBeenCalledWith(field, "New default");
    // Never the Document's write path.
    expect(value.onChange).not.toHaveBeenCalled();
  });

  it("commits nothing when a code default is left as it was", () => {
    const onSourceDefaultChange = vi.fn();
    render(
      <EditorAstroContentFields
        content={{
          ...content([
            {
              key: "desc",
              label: "Desc",
              input: "code-default",
              codeOnly: null,
              sourceDefault: {
                componentPath: "src/components/Hero.astro",
                value: "Default desc",
                start: 40,
                end: 54,
              },
            },
          ]),
          onSourceDefaultChange,
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Desc" });
    fireEvent.focus(input);
    fireEvent.blur(input);
    expect(onSourceDefaultChange).not.toHaveBeenCalled();
  });
});
