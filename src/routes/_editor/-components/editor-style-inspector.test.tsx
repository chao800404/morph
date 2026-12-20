import { act, render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StorefrontPageDocument } from "@/db/storefront.schema";
import { normalizeDocumentRowIds } from "@/lib/storefront/editor/normalize-row-ids";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import {
  EditorStyleInspector,
  resolveInspectorTailwindToken,
  resolveResponsivePaintClearUtility,
  resolveStyleInspectorClassName,
} from "./editor-style-inspector";

type TestSection = StorefrontPageDocument["sections"][number];

const baseSection = (
  type: string,
  props: TestSection["props"],
): TestSection => ({
  id: "section-1",
  type,
  componentRef: type + ".default",
  enabled: true,
  props,
});
const selectionDescriptor = (
  overrides: Partial<EditorSelectionDescriptor>,
): EditorSelectionDescriptor => ({
  sectionId: "section-1",
  kind: "custom",
  componentType: "test",
  tagName: null,
  role: null,
  inputType: null,
  nodeId: null,
  sourceFilePath: null,
  elementKey: null,
  fieldKey: null,
  fieldPath: null,
  className: "",
  isSection: false,
  computed: null,
  parentComputed: null,
  sectionComputed: null,
  inspectorOverride: null,
  ...overrides,
});

describe("resolveStyleInspectorClassName", () => {
  it("uses the selected node className even when the node has no classes", () => {
    expect(
      resolveStyleInspectorClassName(
        {
          elementName: "card-title-node",
          nodeId: "card-title-node",
          tag: "h2",
          className: "",
          isSelfClosing: false,
          location: { line: 1, column: 1 },
          startOffset: 0,
          endOffset: 10,
          openingStartOffset: 0,
          openingEndOffset: 10,
        },
        "section-grid bg-stone-100",
        null,
        "props-class",
      ),
    ).toBe("");
  });

  it("uses the rendered DOM class for a nested CMS target when source metadata is absent", () => {
    expect(
      resolveStyleInspectorClassName(
        undefined,
        "section-grid bg-stone-100",
        "principle-item flex gap-4",
      ),
    ).toBe("principle-item flex gap-4");
  });

  it("preserves an empty rendered DOM class instead of falling back to the section", () => {
    expect(
      resolveStyleInspectorClassName(
        undefined,
        "section-grid bg-stone-100",
        "",
      ),
    ).toBe("");
  });

  it("keeps section and props fallback for unresolved targets", () => {
    expect(resolveStyleInspectorClassName(undefined, "section-grid")).toBe(
      "section-grid",
    );
    expect(
      resolveStyleInspectorClassName(
        undefined,
        "",
        null,
        "props-class",
        "custom-class",
      ),
    ).toBe("props-class");
  });
});

describe("resolveInspectorTailwindToken", () => {
  it("resolves standard palette colors at the active breakpoint before the base color", () => {
    expect(
      resolveInspectorTailwindToken(
        "bg-red-300 lg:bg-blue-500/80",
        ["background", "background-color"],
        ["lg"],
      )?.raw,
    ).toBe("lg:bg-blue-500/80");
    expect(
      resolveInspectorTailwindToken(
        "text-rose-700 border-emerald-400",
        ["text-color"],
        ["md"],
      )?.raw,
    ).toBe("text-rose-700");
  });

  it("masks an inherited paint when clearing at a responsive breakpoint", () => {
    expect(
      resolveResponsivePaintClearUtility(
        "max-w-xl bg-red-500",
        ["background", "background-color"],
        ["lg"],
        "bg-transparent",
      ),
    ).toBe("bg-transparent");
    expect(
      resolveResponsivePaintClearUtility(
        "max-w-xl lg:bg-red-500",
        ["background", "background-color"],
        ["lg"],
        "bg-transparent",
      ),
    ).toBe("");
    expect(
      resolveResponsivePaintClearUtility(
        "max-w-xl bg-red-500",
        ["background", "background-color"],
        [],
        "bg-transparent",
      ),
    ).toBe("");
  });
});

describe("code-authored text content", () => {
  it("infers editable text fields from literal default props in legacy components", () => {
    const onPropsChange = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        section={{
          ...baseSection("custom", {}),
          id: "src/components/Header.tsx",
          componentRef: undefined,
        }}
        themeFiles={[
          {
            id: "header-source",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Header.tsx",
            content: `export default function Header({ storeName = "Online Store" }) {
              return <header>{storeName}</header>;
            }`,
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-25T00:00:00.000Z",
            updatedAt: "2026-08-25T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          sectionId: "src/components/Header.tsx",
          sourceFilePath: "src/components/Header.tsx",
          isSection: true,
        })}
        onPropsChange={onPropsChange}
      />,
    );

    const storeName = screen.getByDisplayValue("Online Store");
    expect(screen.getByText("Store Name")).toBeTruthy();
    fireEvent.input(storeName, { target: { value: "Studio Store" } });
    fireEvent.blur(storeName);
    expect(onPropsChange).toHaveBeenCalledWith(
      { storeName: "Studio Store" },
      { skipPreviewSync: true, inputFieldPath: "storeName" },
    );
  });

  it("edits a selected label even before the section has an authored prop", () => {
    const onPreviewSelectionField = vi.fn();
    const onPropsChange = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        section={baseSection("principles", { items: [] })}
        selection={selectionDescriptor({
          kind: "label",
          tagName: "p",
          nodeId: "principles-label",
          elementKey: "label",
          fieldKey: "label",
          fieldPath: "label",
        })}
        onPreviewSelectionField={onPreviewSelectionField}
        onPropsChange={onPropsChange}
      />,
    );

    // Nothing is stored for it, so the field starts empty: the text the canvas
    // shows is a rendering, not a value of this field.
    const label = screen.getByPlaceholderText(
      "Section label...",
    ) as HTMLInputElement;
    expect(label.value).toBe("");
    fireEvent.blur(label);
    expect(onPropsChange).not.toHaveBeenCalled();
    fireEvent.input(label, { target: { value: "Designed with purpose" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "label",
      null,
      "Designed with purpose",
    );
    fireEvent.blur(label);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [],
        label: "Designed with purpose",
      },
      { skipPreviewSync: true, inputFieldPath: "label" },
    );
  });

  it("uses Theme manifest contentFields for a custom code-authored heading", () => {
    const onPreviewSelectionField = vi.fn();
    const onPropsChange = vi.fn();
    const themeFileBase = {
      storefrontId: "storefront-1",
      themeId: "theme-1",
      mimeType: "text/typescript",
      isEntry: false,
      version: 1,
      createdAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:00.000Z",
    };
    render(
      <EditorStyleInspector
        view="content"
        section={baseSection("promo", {})}
        themeFiles={[
          {
            ...themeFileBase,
            id: "manifest",
            path: "morph.theme.json",
            mimeType: "application/json",
            content: JSON.stringify({
              components: {
                "promo.default": {
                  source: "src/components/Promo.tsx",
                  contentFields: {
                    heading: {
                      type: "text",
                      label: "Promo heading",
                      maxLength: 80,
                    },
                  },
                },
              },
            }),
          },
          {
            ...themeFileBase,
            id: "promo-source",
            path: "src/components/Promo.tsx",
            content: `export default function Promo({ heading = "A thoughtful default" }) {
              return <section data-morph-node="promo-root"><h2 data-morph-node="promo-heading" data-morph-element="heading">{heading}</h2></section>;
            }`,
          },
        ]}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h2",
          sourceFilePath: "src/components/Promo.tsx",
          nodeId: "promo-heading",
          elementKey: "heading",
          fieldKey: "heading",
          fieldPath: "heading",
        })}
        onPreviewSelectionField={onPreviewSelectionField}
        onPropsChange={onPropsChange}
      />,
    );

    const heading = screen.getByDisplayValue("A thoughtful default");
    expect(screen.getByText("Promo heading")).toBeTruthy();
    fireEvent.input(heading, {
      target: { value: "Designed for everyday use" },
    });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "heading",
      null,
      "Designed for everyday use",
    );
    fireEvent.blur(heading);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        heading: "Designed for everyday use",
      },
      { skipPreviewSync: true, inputFieldPath: "heading" },
    );
  });

  it("does not persist untouched default text controls but does persist an intentional clear", () => {
    const onPropsChange = vi.fn();
    const themeFileBase = {
      storefrontId: "storefront-1",
      themeId: "theme-1",
      mimeType: "text/typescript",
      isEntry: false,
      version: 1,
      createdAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:00.000Z",
    };
    render(
      <EditorStyleInspector
        view="content"
        section={baseSection("promo", {})}
        themeFiles={[
          {
            ...themeFileBase,
            id: "manifest",
            path: "morph.theme.json",
            mimeType: "application/json",
            content: JSON.stringify({
              components: {
                "promo.default": {
                  source: "src/components/Promo.tsx",
                  contentFields: {
                    label: { type: "text", label: "Promo label" },
                    heading: { type: "textarea", label: "Promo heading" },
                  },
                },
              },
            }),
          },
          {
            ...themeFileBase,
            id: "promo-source",
            path: "src/components/Promo.tsx",
            content: `export default function Promo({ label = "Default label", heading = "Default heading" }) {
              return <section data-morph-node="promo-root"><span data-morph-element="label">{label}</span><h2 data-morph-element="heading">{heading}</h2></section>;
            }`,
          },
        ]}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          sourceFilePath: "src/components/Promo.tsx",
          nodeId: "promo-root",
          isSection: true,
        })}
        onPropsChange={onPropsChange}
      />,
    );

    const label = screen.getByDisplayValue("Default label");
    const heading = screen.getByDisplayValue("Default heading");
    fireEvent.focus(label);
    fireEvent.blur(label);
    fireEvent.focus(heading);
    fireEvent.blur(heading);
    expect(onPropsChange).not.toHaveBeenCalled();

    fireEvent.input(heading, { target: { value: "" } });
    fireEvent.blur(heading);
    expect(onPropsChange).toHaveBeenCalledWith(
      { heading: "" },
      { skipPreviewSync: true, inputFieldPath: "heading" },
    );
  });

  it("persists a custom text field while it is edited", () => {
    const onPreviewSelectionField = vi.fn();
    const onPropsChange = vi.fn();
    const themeFileBase = {
      storefrontId: "storefront-1",
      themeId: "theme-1",
      mimeType: "text/typescript",
      isEntry: false,
      version: 1,
      createdAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:00.000Z",
    };
    const view = (nn?: string) => (
      <EditorStyleInspector
        view="content"
        section={baseSection("principles", { items: [], ...(nn === undefined ? {} : { nn }) })}
        themeFiles={[
          {
            ...themeFileBase,
            id: "manifest",
            path: "morph.theme.json",
            mimeType: "application/json",
            content: JSON.stringify({
              components: {
                "principles.default": {
                  source: "src/components/Principles.tsx",
                  contentFields: {
                    nn: { type: "text", label: "hello" },
                  },
                },
              },
            }),
          },
          {
            ...themeFileBase,
            id: "principles-source",
            path: "src/components/Principles.tsx",
            content: `export default function Principles({ nn = "t" }) {
              return <section data-morph-node="principles-root"><p data-morph-node="principles-nn" data-morph-element="nn">{nn}</p></section>;
            }`,
          },
        ]}
        selection={selectionDescriptor({
          kind: "text",
          tagName: "p",
          sourceFilePath: "src/components/Principles.tsx",
          nodeId: "principles-nn",
          elementKey: "nn",
          fieldKey: "nn",
          fieldPath: "nn",
        })}
        onPreviewSelectionField={onPreviewSelectionField}
        onPropsChange={onPropsChange}
      />
    );

    const { rerender } = render(view());
    const field = screen.getByDisplayValue("t");
    fireEvent.input(field, { target: { value: "saved nn" } });

    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "nn",
      null,
      "saved nn",
    );
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [],
        nn: "saved nn",
      },
      { skipPreviewSync: true, inputFieldPath: "nn" },
    );
    // Acknowledged input leaves the native control dirty. A newer read
    // must replace its displayed value before the next edit.
    rerender(view("saved nn"));
    onPropsChange.mockClear();
    rerender(view("Saved by another tab"));
    expect(screen.getByDisplayValue("Saved by another tab")).toBeTruthy();
    expect(onPropsChange).not.toHaveBeenCalled();
  });

  it("shows declared code defaults when the custom parent section is selected", () => {
    const themeFileBase = {
      storefrontId: "storefront-1",
      themeId: "theme-1",
      mimeType: "text/typescript",
      isEntry: false,
      version: 1,
      createdAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:00.000Z",
    };
    render(
      <EditorStyleInspector
        view="content"
        section={baseSection("promo", {})}
        themeFiles={[
          {
            ...themeFileBase,
            id: "manifest",
            path: "morph.theme.json",
            mimeType: "application/json",
            content: JSON.stringify({
              components: {
                "promo.default": {
                  source: "src/components/Promo.tsx",
                  contentFields: {
                    heading: { type: "text", label: "Promo heading" },
                  },
                },
              },
            }),
          },
          {
            ...themeFileBase,
            id: "promo-source",
            path: "src/components/Promo.tsx",
            content: `export default function Promo({ heading = "A thoughtful default" }) {
              return <section data-morph-node="promo-root"><h2 data-morph-node="promo-heading" data-morph-element="heading">{heading}</h2></section>;
            }`,
          },
        ]}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          sourceFilePath: "src/components/Promo.tsx",
          nodeId: "promo-root",
          isSection: true,
        })}
        onPropsChange={vi.fn()}
      />,
    );

    expect(screen.getByDisplayValue("A thoughtful default")).toBeTruthy();
  });
});

// PR-1a: the built-in text inputs (eyebrow, label, heading, …) stage as they
// are typed, as declared content fields do, and the shell's per-section
// debounce batches the keystrokes. Before, they staged only on blur, so text
// typed with the focus kept stayed "Unsaved" with nothing sent.
describe("built-in text inputs save while typing", () => {
  const sectionSelection = {
    sectionId: "section-1",
    kind: "section",
    tagName: "section",
    isSection: true,
  } as never;
  const heroSection = (props: Record<string, unknown>) =>
    ({
      id: "section-1",
      type: "hero",
      componentRef: "hero.default",
      enabled: true,
      props,
    }) as never;
  const view = (
    props: Record<string, unknown>,
    onPropsChange: ReturnType<typeof vi.fn>,
    onPreviewSelectionField: ReturnType<typeof vi.fn> = vi.fn(),
  ) => (
    <EditorStyleInspector
      view="content"
      section={heroSection(props)}
      selection={sectionSelection}
      onPreviewSelectionField={onPreviewSelectionField}
      onPropsChange={onPropsChange}
    />
  );
  const eyebrow = () =>
    screen.getByPlaceholderText("Eyebrow text...") as HTMLInputElement;
  const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    input.value = value;
    fireEvent.input(input);
  };

  it("stages an input with its field and value, and still previews it on the canvas", () => {
    const onPropsChange = vi.fn();
    const onPreviewSelectionField = vi.fn();
    render(
      view(
        { eyebrow: "A", heading: "Heading" },
        onPropsChange,
        onPreviewSelectionField,
      ),
    );
    act(() => eyebrow().focus());
    type(eyebrow(), "B");

    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "eyebrow",
      null,
      "B",
    );
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { eyebrow: "B", heading: "Heading" },
      { skipPreviewSync: true, inputFieldPath: "eyebrow" },
    );
  });

  it("does not stage an input equal to the copy shown at focus before this focus staged anything", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ eyebrow: "A" }, onPropsChange));
    act(() => eyebrow().focus());
    // A newer stored value is read while the author is in the field: the
    // input keeps showing A, and A is not a change to write back over it.
    rerender(view({ eyebrow: "Newer" }, onPropsChange));
    expect(eyebrow().value).toBe("A");
    type(eyebrow(), "A");
    expect(onPropsChange).not.toHaveBeenCalled();
    act(() => eyebrow().blur());
    expect(onPropsChange).not.toHaveBeenCalled();
  });

  it("stages a return to the focus-entry text after B was staged and saved: A -> B (saved) -> A ends at A", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ eyebrow: "A" }, onPropsChange));
    act(() => eyebrow().focus());
    type(eyebrow(), "B");
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { eyebrow: "B" },
      { skipPreviewSync: true, inputFieldPath: "eyebrow" },
    );
    // B is saved and the section now holds it; focus is kept.
    rerender(view({ eyebrow: "B" }, onPropsChange));
    type(eyebrow(), "A");
    expect(onPropsChange).toHaveBeenCalledTimes(2);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { eyebrow: "A" },
      { skipPreviewSync: true, inputFieldPath: "eyebrow" },
    );
    // Leaving the field writes nothing more.
    act(() => eyebrow().blur());
    expect(onPropsChange).toHaveBeenCalledTimes(2);
  });

  it("stages A -> B -> A typed within one debounce as B then A, never leaving B last", () => {
    const onPropsChange = vi.fn();
    render(view({ eyebrow: "A" }, onPropsChange));
    act(() => eyebrow().focus());
    type(eyebrow(), "B");
    type(eyebrow(), "A");
    expect(onPropsChange.mock.calls.map(([props]) => props)).toEqual([
      { eyebrow: "B" },
      { eyebrow: "A" },
    ]);
    act(() => eyebrow().blur());
    expect(onPropsChange).toHaveBeenCalledTimes(2);
  });

  it("makes no second distinct write when the field is left after input", () => {
    const onPropsChange = vi.fn();
    render(view({ eyebrow: "A", heading: "Heading" }, onPropsChange));
    act(() => eyebrow().focus());
    type(eyebrow(), "B");
    act(() => eyebrow().blur());
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { eyebrow: "B", heading: "Heading" },
      { skipPreviewSync: true, inputFieldPath: "eyebrow" },
    );
  });

  it("stages the selected field's own input by its exact path as it is typed", () => {
    const onPropsChange = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        onPropsChange={onPropsChange}
        onPreviewSelectionField={vi.fn()}
        section={baseSection("principles", {
          items: [
            { id: "r0", title: "One", body: "First" },
            { id: "r1", title: "Two", body: "Second" },
          ],
        })}
        selection={selectionDescriptor({
          kind: "text",
          tagName: "span",
          elementKey: "title",
          fieldKey: "title",
          fieldPath: "items.1.title",
          itemId: "r1",
        })}
      />,
    );
    const title = screen.getByDisplayValue("Two") as HTMLTextAreaElement;
    act(() => title.focus());
    type(title, "Changed");
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [
          { id: "r0", title: "One", body: "First" },
          { id: "r1", title: "Changed", body: "Second" },
        ],
      },
      { skipPreviewSync: true, inputFieldPath: "items.1.title" },
    );
    // This input's blur re-emits what it holds (unchanged by PR-1a): the
    // same props, which the shell stages as no change. No distinct write.
    act(() => title.blur());
    expect(
      new Set(onPropsChange.mock.calls.map(([props]) => JSON.stringify(props)))
        .size,
    ).toBe(1);
  });

  it("does not stage a source-backed field as it is typed: previewed, then committed on blur only", () => {
    const onPropsChange = vi.fn();
    const onPreviewSelectionField = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        contentStore="source"
        section={heroSection({ eyebrow: "A" })}
        selection={sectionSelection}
        onPreviewSelectionField={onPreviewSelectionField}
        onPropsChange={onPropsChange}
      />,
    );
    act(() => eyebrow().focus());
    type(eyebrow(), "Bo");
    type(eyebrow(), "Bold");
    // Half a word never reaches the component's shared default.
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "eyebrow",
      null,
      "Bold",
    );
    expect(onPropsChange).not.toHaveBeenCalled();
    act(() => eyebrow().blur());
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { eyebrow: "Bold" },
      { inputFieldPath: "eyebrow" },
    );
  });
});

describe("EditorStyleInspector selection content", () => {
  const common = {
    onPropsChange: vi.fn(),
    onUpdateThemeFileStyle: vi.fn(),
    onJumpToCode: vi.fn(),
  };

  it("offers a Code action for a dynamic class expression", () => {
    const onJumpToCode = vi.fn();
    render(
      <EditorStyleInspector
        {...common}
        onJumpToCode={onJumpToCode}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          {
            id: "hero-source",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content: `export function Hero({ active }) {
              return <section><h1 data-morph-node="heading" className={active ? "text-red-500" : "text-blue-500"}>Heading</h1></section>;
            }`,
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-25T00:00:00.000Z",
            updatedAt: "2026-08-25T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          nodeId: "heading",
          elementKey: "heading",
          sourceFilePath: "src/components/Hero.tsx",
          className: "text-red-500",
        })}
      />,
    );

    expect(screen.getByText(/Code-Controlled ClassName/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Open source in Code" }),
    );
    expect(onJumpToCode).toHaveBeenCalledWith(
      "src/components/Hero.tsx",
      2,
      expect.any(Number),
    );
  });

  it("shows only image content for an image selection", () => {
    const props = {
      ...common,
      section: baseSection("hero", {
        heading: "Heading",
        description: "Description",
        actionLabel: "Shop",
        actionHref: "/shop",
        imageSrc: "/image.png",
        imageAlt: "Alt",
      }),
      selection: selectionDescriptor({
        kind: "image",
        tagName: "img",
        elementKey: "image",
        fieldKey: "imageSrc",
      }),
    };
    const content = render(<EditorStyleInspector view="content" {...props} />);
    expect(screen.getByText("Media Image")).toBeTruthy();
    expect(
      (
        screen.getByPlaceholderText(
          "https://example.com/image",
        ) as HTMLInputElement
      ).value,
    ).toBe("/image.png");
    expect(
      screen.queryByRole("combobox", { name: "Object position" }),
    ).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Object fit" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Aspect ratio" })).toBeNull();
    content.unmount();

    render(<EditorStyleInspector view="styles" {...props} />);
    expect(screen.getByText("Media")).toBeTruthy();

    for (const name of ["Object position", "Object fit", "Aspect ratio"]) {
      const control = screen.getByRole("combobox", { name });
      expect(
        control.querySelector("[data-slot=select-value]")?.parentElement
          ?.className,
      ).toContain("ml-auto");
    }

    expect(screen.queryByText("Action Button")).toBeNull();
    expect(screen.queryByPlaceholderText("Main headline...")).toBeNull();
    expect(screen.queryByPlaceholderText("Body description...")).toBeNull();
  });

  it("uses the document image value after a preview image has been cleared", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("hero", {
          imageSrc: "",
          imageAlt: "Alt",
        })}
        selection={selectionDescriptor({
          kind: "image",
          tagName: "img",
          elementKey: "image",
          fieldKey: "imageSrc",
        })}
      />,
    );

    expect(screen.getByRole("img", { name: "No image selected" })).toBeTruthy();
    expect(
      (
        screen.getByPlaceholderText(
          "https://example.com/image",
        ) as HTMLInputElement
      ).value,
    ).toBe("");
  });

  it("writes image source and alt text together under the image field", () => {
    const onPropsChange = vi.fn();
    const onPreviewSelectionField = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        onPropsChange={onPropsChange}
        onPreviewSelectionField={onPreviewSelectionField}
        section={baseSection("hero", {
          image: { src: "/image.png", alt: "Original alt" },
        })}
        selection={selectionDescriptor({
          kind: "image",
          tagName: "img",
          elementKey: "image",
          fieldKey: "image",
        })}
      />,
    );

    expect(screen.getByDisplayValue("/image.png")).toBeTruthy();
    const alt = screen.getByRole("textbox", { name: "Media Image alt text" });
    fireEvent.input(alt, { target: { value: "Updated alt" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "image",
      "image.alt",
      "Updated alt",
    );
    fireEvent.blur(alt);

    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        image: { src: "/image.png", alt: "Updated alt" },
      },
      { inputFieldPath: "image" },
    );
  });

  it("shows an empty state for a layout element with no content fields", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("hero", { className: "flex min-h-32" })}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          className: "flex min-h-32",
        })}
      />,
    );

    expect(
      screen.getByText("This element has no editable content."),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Content & Fields" }),
    ).toBeNull();
  });

  it("shows only the selected heading field", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("hero", {
          heading: "Heading",
          description: "Description",
          actionLabel: "Shop",
          imageSrc: "/image.png",
        })}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          elementKey: "heading",
          fieldKey: "heading",
        })}
      />,
    );
    expect(screen.getByDisplayValue("Heading")).toBeTruthy();
    expect(screen.queryByDisplayValue("Description")).toBeNull();
    expect(screen.queryByText("Action Button")).toBeNull();
  });

  // EDIT-01: the Inspector used to seed its local props once per `section.id`
  // and send the whole merged object on every edit, so server state arriving
  // for the same section was written back over on the next keystroke.
  // EDIT-01: the Inspector seeded its local props once per `section.id` and
  // sends the whole merged object on every edit, so server state arriving for
  // the same section was written back over on the next keystroke. The bug is
  // about what gets *sent*, so that is what these assert — the controls
  // themselves are uncontrolled and keep whatever the user typed.
  describe("server changes to the same section (EDIT-01)", () => {
    const sectionSelection = {
      sectionId: "section-1",
      kind: "section",
      tagName: "section",
      isSection: true,
    } as never;

    const sectionWith = (id: string, props: Record<string, unknown>) =>
      ({
        id,
        type: "hero",
        componentRef: "hero.default",
        enabled: true,
        props,
      }) as never;

    const lastSent = (spy: ReturnType<typeof vi.fn>) =>
      spy.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;

    it("acknowledges a list reset after applying its epoch", () => {
      const onListResetApplied = vi.fn();
      render(
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", { heading: "Heading", items: [] })}
          selection={sectionSelection}
          listReset={{
            sectionId: "section-1",
            fieldPath: "items",
            value: [{ title: "Server row" }],
            epoch: 17,
          }}
          onListResetApplied={onListResetApplied}
          onPropsChange={vi.fn()}
        />,
      );

      // The shell clears this one-shot reset, so a later Inspector mount
      // cannot reapply it over a newer Add/Remove draft.
      expect(onListResetApplied).toHaveBeenCalledWith(17);
    });

    // Task 41 31-A: a reset is for the panel showing its list when it is
    // made. A panel mounted after it, or showing another section then, reads
    // the latest props itself; applying the old reset later would put the
    // list as it was at the discard back over newer input.
    it("does not apply a list reset made before it was mounted", () => {
      const onListResetApplied = vi.fn();
      const onPropsChange = vi.fn();
      render(
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", {
            description: "Description",
            items: [{ title: "Newer row" }],
          })}
          selection={sectionSelection}
          listReset={{
            sectionId: "section-1",
            fieldPath: "items",
            value: [{ title: "Reset row" }],
            epoch: 4,
          }}
          onListResetApplied={onListResetApplied}
          onPropsChange={onPropsChange}
        />,
      );
      expect(onListResetApplied).toHaveBeenCalledWith(4);
      const field = screen.getByDisplayValue("Description");
      fireEvent.change(field, { target: { value: "Edited" } });
      fireEvent.blur(field);
      expect(lastSent(onPropsChange)?.items).toEqual([{ title: "Newer row" }]);
    });

    it("does not apply another section's list reset when it later shows that section", () => {
      const onListResetApplied = vi.fn();
      const onPropsChange = vi.fn();
      const reset = {
        sectionId: "section-1",
        fieldPath: "items",
        value: [{ title: "Reset row" }],
        epoch: 5,
      };
      const view = (
        id: string,
        props: Record<string, unknown>,
        listReset: typeof reset | null,
      ) => (
        <EditorStyleInspector
          view="content"
          section={sectionWith(id, props)}
          selection={{ ...(sectionSelection as object), sectionId: id } as never}
          listReset={listReset}
          onListResetApplied={onListResetApplied}
          onPropsChange={onPropsChange}
        />
      );
      const { rerender } = render(
        view("section-2", { description: "Other", items: [] }, null),
      );
      // Made while this panel shows another section: nothing here to reset.
      rerender(view("section-2", { description: "Other", items: [] }, reset));
      expect(onListResetApplied).toHaveBeenCalledWith(5);
      rerender(
        view(
          "section-1",
          { description: "Description", items: [{ title: "Newer row" }] },
          reset,
        ),
      );
      const field = screen.getByDisplayValue("Description");
      fireEvent.change(field, { target: { value: "Edited" } });
      fireEvent.blur(field);
      expect(lastSent(onPropsChange)?.items).toEqual([{ title: "Newer row" }]);
    });

    // Task 41 R2-1: section ids are only unique within a document. A reset
    // for another page's section of the same id is spent here, not applied.
    it("does not apply a list reset for a same-id section of another document", () => {
      const onListResetApplied = vi.fn();
      const onPropsChange = vi.fn();
      const view = (
        listReset: {
          sectionId: string;
          fieldPath: string;
          value: unknown;
          epoch: number;
          ownedHere: boolean;
        } | null,
      ) => (
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", {
            description: "Description",
            items: [{ title: "Home row" }],
          })}
          selection={sectionSelection}
          listReset={listReset}
          onListResetApplied={onListResetApplied}
          onPropsChange={onPropsChange}
        />
      );
      const { rerender } = render(view(null));
      rerender(
        view({
          sectionId: "section-1",
          fieldPath: "items",
          value: [{ title: "About row" }],
          epoch: 3,
          ownedHere: false,
        }),
      );
      expect(onListResetApplied).toHaveBeenCalledWith(3);
      const field = screen.getByDisplayValue("Description");
      fireEvent.change(field, { target: { value: "Edited" } });
      fireEvent.blur(field);
      expect(lastSent(onPropsChange)?.items).toEqual([{ title: "Home row" }]);
    });

    it("applies each newer list reset while it stays mounted", () => {
      const onListResetApplied = vi.fn();
      const onPropsChange = vi.fn();
      const view = (reset: { value: unknown; epoch: number } | null) => (
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", {
            description: "Description",
            items: [{ title: "Mine" }],
          })}
          selection={sectionSelection}
          listReset={
            reset
              ? { sectionId: "section-1", fieldPath: "items", ...reset }
              : null
          }
          onListResetApplied={onListResetApplied}
          onPropsChange={onPropsChange}
        />
      );
      const { rerender } = render(view(null));
      rerender(view({ value: [{ title: "First reset" }], epoch: 1 }));
      rerender(view(null));
      rerender(view({ value: [{ title: "Second reset" }], epoch: 2 }));
      expect(onListResetApplied.mock.calls).toEqual([[1], [2]]);
      const field = screen.getByDisplayValue("Description");
      fireEvent.change(field, { target: { value: "Edited" } });
      fireEvent.blur(field);
      expect(lastSent(onPropsChange)?.items).toEqual([
        { title: "Second reset" },
      ]);
    });

    it("does not send back a field the server changed elsewhere", () => {
      const onPropsChange = vi.fn();
      const view = (props: Record<string, unknown>) => (
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", props)}
          selection={sectionSelection}
          onPropsChange={onPropsChange}
        />
      );

      const { rerender } = render(
        view({
          heading: "Original heading",
          description: "Original description",
        }),
      );

      // Same section id, new server props — a refetch, an undo, a reorder.
      rerender(
        view({
          heading: "Changed elsewhere",
          description: "Original description",
        }),
      );

      const field = screen.getByDisplayValue("Original description");
      fireEvent.change(field, { target: { value: "Edited here" } });
      fireEvent.blur(field);

      const sent = lastSent(onPropsChange);
      expect(sent?.description).toBe("Edited here");
      // Without the rebase this carried the stale "Original heading" and
      // silently reverted the other change.
      expect(sent?.heading).toBe("Changed elsewhere");
    });

    it("keeps an in-progress edit when server state lands mid-typing", () => {
      const onPropsChange = vi.fn();
      const view = (props: Record<string, unknown>) => (
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", props)}
          selection={sectionSelection}
          onPropsChange={onPropsChange}
        />
      );

      const { rerender } = render(
        view({
          heading: "Original heading",
          description: "Original description",
        }),
      );

      fireEvent.change(screen.getByDisplayValue("Original description"), {
        target: { value: "Half-typed" },
      });

      rerender(
        view({
          heading: "Changed elsewhere",
          description: "Original description",
        }),
      );

      // Continue typing; the next send must carry both the new server value
      // and the field being edited.
      const typing = screen.getByDisplayValue("Half-typed");
      fireEvent.change(typing, { target: { value: "Half-typed more" } });
      fireEvent.blur(typing);

      const sent = lastSent(onPropsChange);
      expect(sent?.description).toBe("Half-typed more");
      expect(sent?.heading).toBe("Changed elsewhere");
    });

    // `Object.is` compares references, and every refetch parses fresh JSON, so
    // an array prop was always read as "the user changed it" and never rebased
    // — a repeater kept a stale local copy over whatever the server had.
    it("rebases an array field the server changed", () => {
      const onPropsChange = vi.fn();
      const view = (props: Record<string, unknown>) => (
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", props)}
          selection={sectionSelection}
          onPropsChange={onPropsChange}
        />
      );

      const { rerender } = render(
        view({ heading: "Heading", items: [{ title: "Row one" }] }),
      );

      // Structurally identical but a new reference, as a refetch produces.
      rerender(view({ heading: "Heading", items: [{ title: "Row one" }] }));

      // Then the server actually changes it.
      rerender(
        view({
          heading: "Heading",
          items: [{ title: "Row one" }, { title: "Row two" }],
        }),
      );

      const field = screen.getByDisplayValue("Heading");
      fireEvent.change(field, { target: { value: "Edited heading" } });
      fireEvent.blur(field);

      const sent = lastSent(onPropsChange);
      expect(sent?.items).toEqual([{ title: "Row one" }, { title: "Row two" }]);
    });

    it("takes the new section wholesale when the section itself changes", () => {
      const onPropsChange = vi.fn();
      const { rerender } = render(
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-1", {
            heading: "Hero heading",
            description: "Hero description",
          })}
          selection={sectionSelection}
          onPropsChange={onPropsChange}
        />,
      );

      rerender(
        <EditorStyleInspector
          view="content"
          section={sectionWith("section-2", {
            heading: "Promo heading",
            description: "Promo description",
          })}
          selection={
            {
              sectionId: "section-2",
              kind: "section",
              tagName: "section",
              isSection: true,
            } as never
          }
          onPropsChange={onPropsChange}
        />,
      );

      const promo = screen.getByDisplayValue("Promo description");
      fireEvent.change(promo, { target: { value: "Edited promo" } });
      fireEvent.blur(promo);

      const sent = lastSent(onPropsChange);
      // Nothing of the previous section may ride along.
      expect(sent?.heading).toBe("Promo heading");
      expect(sent?.description).toBe("Edited promo");
    });
  });

  it("reflects a value committed from the live preview", () => {
    const section = baseSection("hero", { heading: "Original heading" });
    const selection = selectionDescriptor({
      kind: "heading",
      tagName: "h1",
      elementKey: "heading",
      fieldKey: "heading",
      fieldPath: "heading",
    });
    const { rerender } = render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={section}
        selection={selection}
      />,
    );

    expect(screen.getByDisplayValue("Original heading")).toBeTruthy();

    // The stored props have not been refetched yet; the commit carries the
    // value the canvas edit is writing.
    rerender(
      <EditorStyleInspector
        view="content"
        {...common}
        section={section}
        selection={selection}
        inlineTextCommit={{
          id: 1,
          sectionId: "section-1",
          fieldPath: "heading",
          value: "Edited in preview",
        }}
      />,
    );

    expect(screen.getByDisplayValue("Edited in preview")).toBeTruthy();
    expect(screen.queryByDisplayValue("Original heading")).toBeNull();
  });

  it("leaves a commit to another section's field alone", () => {
    const section = baseSection("hero", { heading: "Hero heading" });
    const selection = selectionDescriptor({
      kind: "heading",
      tagName: "h1",
      elementKey: "heading",
      fieldKey: "heading",
      fieldPath: "heading",
    });
    const { rerender } = render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={section}
        selection={selection}
      />,
    );

    // The same component on the page twice: an edit of the other instance
    // must not show up as this one's value.
    rerender(
      <EditorStyleInspector
        view="content"
        {...common}
        section={section}
        selection={selection}
        inlineTextCommit={{
          id: 1,
          sectionId: "section-2",
          fieldPath: "heading",
          value: "Other instance",
        }}
      />,
    );

    expect(screen.getByDisplayValue("Hero heading")).toBeTruthy();
    expect(screen.queryByDisplayValue("Other instance")).toBeNull();
  });

  it("does not apply a commit it was mounted with a second time", () => {
    const onPropsChange = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        onPropsChange={onPropsChange}
        // Refetched since: the stored value is newer than the commit.
        section={baseSection("hero", { heading: "Stored after commit" })}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          elementKey: "heading",
          fieldKey: "heading",
          fieldPath: "heading",
        })}
        inlineTextCommit={{
          id: 3,
          sectionId: "section-1",
          fieldPath: "heading",
          value: "Older inline value",
        }}
      />,
    );

    expect(screen.getByDisplayValue("Stored after commit")).toBeTruthy();
    expect(onPropsChange).not.toHaveBeenCalled();
  });

  it("shows and edits only the bound child fields when a parent component is selected", () => {
    const onPreviewSelectionField = vi.fn();
    const onPropsChange = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("hero", {
          content: "01",
          eyebrow: "New collection",
          heading: "Heading",
          description: "Description",
          actionLabel: "Shop",
          actionHref: "/shop",
          imageSrc: "/image.png",
          imageAlt: "Alt",
        })}
        selection={selectionDescriptor({
          kind: "container",
          tagName: "div",
          nodeId: "hero-content",
          elementKey: "content",
          fieldKey: null,
          fieldPath: null,
          descendantFields: [
            { fieldKey: "eyebrow", fieldPath: "eyebrow", sectionId: null },
            { fieldKey: "heading", fieldPath: "heading", sectionId: null },
            {
              fieldKey: "description",
              fieldPath: "description",
              sectionId: null,
            },
            {
              fieldKey: "actionLabel",
              fieldPath: "actionLabel",
              sectionId: null,
            },
          ],
        })}
        onPreviewSelectionField={onPreviewSelectionField}
        onPropsChange={onPropsChange}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Content & Fields" }),
    ).toBeTruthy();
    expect(screen.getByDisplayValue("New collection")).toBeTruthy();
    expect(screen.getByDisplayValue("Heading")).toBeTruthy();
    expect(screen.getByDisplayValue("Description")).toBeTruthy();
    expect(screen.getByText("Action Button")).toBeTruthy();
    expect(screen.queryByDisplayValue("01")).toBeNull();
    expect(screen.queryByText("Media Image")).toBeNull();

    const simpleContentFields = [
      "Eyebrow / Subtitle",
      "Heading",
      "Description",
    ].map((label) => {
      const labelElement = screen
        .getAllByText(label)
        .find((element) => element.tagName === "LABEL");
      return labelElement?.closest('[data-slot="inspector-content-field"]');
    });
    expect(simpleContentFields.every(Boolean)).toBe(true);
    expect(
      new Set(simpleContentFields.map((field) => field?.className)).size,
    ).toBe(1);
    expect(simpleContentFields[0]?.className).toContain("bg-muted/20");
    expect(simpleContentFields[0]?.className).toContain("w-full");

    const heading = screen.getByPlaceholderText("Main headline...");
    fireEvent.input(heading, { target: { value: "Updated heading" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "heading",
      "heading",
      "Updated heading",
    );
    fireEvent.blur(heading);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        heading: "Updated heading",
        description: "Description",
        imageSrc: "/image.png",
      }),
      { skipPreviewSync: true, inputFieldPath: "heading" },
    );
  });

  it("keeps exact nested field paths when a repeated parent component is selected", () => {
    const onPreviewSelectionField = vi.fn();
    const onPropsChange = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("principles", {
          items: [
            { id: "r0", title: "First title", body: "First body" },
            { id: "r1", title: "Second title", body: "Second body" },
          ],
        })}
        selection={selectionDescriptor({
          kind: "component",
          tagName: "article",
          nodeId: "principle-card",
          elementKey: "principle-item",
          fieldKey: null,
          fieldPath: "items.1",
          itemId: "r1",
          descendantFields: [
            {
              fieldKey: "title",
              fieldPath: "items.1.title",
              sectionId: null,
              itemId: "r1",
            },
            {
              fieldKey: "body",
              fieldPath: "items.1.body",
              sectionId: null,
              itemId: "r1",
            },
          ],
        })}
        onPreviewSelectionField={onPreviewSelectionField}
        onPropsChange={onPropsChange}
      />,
    );

    const title = screen.getByDisplayValue("Second title");
    expect(screen.getByDisplayValue("Second body")).toBeTruthy();
    expect(screen.queryByDisplayValue("First title")).toBeNull();

    fireEvent.input(title, { target: { value: "Updated second title" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "title",
      "items.1.title",
      "Updated second title",
    );
    fireEvent.blur(title);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [
          { id: "r0", title: "First title", body: "First body" },
          { id: "r1", title: "Updated second title", body: "Second body" },
        ],
      },
      { inputFieldPath: "items.1.title" },
    );
  });

  it("shows fill controls for text and commits text color only after editing finishes", () => {
    const onPreviewSelectionStyle = vi.fn();
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 3,
    );
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content:
              'export function Hero() { return <section data-morph-node="section" className="bg-white"><h1 data-morph-node="heading" className="font-serif text-stone-900 text-[48px]">Heading</h1></section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          nodeId: "heading",
          elementKey: "heading",
          fieldKey: "heading",
        })}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    expect(screen.getByText("Fills & Background")).toBeTruthy();
    const textColorInput = screen.getByRole("textbox", {
      name: "Text color value",
    }) as HTMLInputElement;
    expect(textColorInput.value).toBe("#1c1917");
    expect(
      screen.getByRole("button", { name: "Open Text color picker" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open Background color picker" }),
    ).toBeTruthy();
    expect(screen.queryByText("Theme palette")).toBeNull();

    fireEvent.focus(textColorInput);
    fireEvent.input(textColorInput, { target: { value: "#123456" } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { color: "#123456" },
      "heading",
    );
    expect(onUpdateThemeFileStyle).not.toHaveBeenCalled();

    fireEvent.blur(textColorInput);
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);
    const updater = onUpdateThemeFileStyle.mock.calls[0]?.[2];
    expect(updater?.("font-serif text-stone-900 text-[48px]")).toBe(
      "font-serif text-[#123456] text-[48px]",
    );

    const gradient = "linear-gradient(90deg, #1c1917 0%, #d8d0c3 100%)";
    fireEvent.focus(textColorInput);
    fireEvent.input(textColorInput, { target: { value: gradient } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      {
        color: "transparent",
        "background-image": gradient,
        "background-clip": "text",
        "-webkit-background-clip": "text",
      },
      "heading",
    );
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);

    fireEvent.blur(textColorInput);
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(2);
    const gradientUpdater = onUpdateThemeFileStyle.mock.calls[1]?.[2];
    const gradientClasses = gradientUpdater?.(
      "font-serif text-[#123456] text-[48px]",
    );
    expect(gradientClasses).toContain("text-transparent");
    expect(gradientClasses).toContain("bg-clip-text");
    expect(gradientClasses).toContain(
      "bg-[linear-gradient(90deg,_#1c1917_0%,_#d8d0c3_100%)]",
    );
  });

  it("removes text and background color utilities from the selected source element", () => {
    const onPreviewSelectionStyle = vi.fn();
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 4,
    );
    const themeFile = (content: string) => ({
      id: "file-hero",
      storefrontId: "storefront-1",
      themeId: "theme-1",
      path: "src/components/Hero.tsx",
      content,
      mimeType: "text/typescript",
      isEntry: false,
      version: 1,
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
    });
    const selection = selectionDescriptor({
      kind: "heading",
      tagName: "h1",
      nodeId: "heading",
      elementKey: "heading",
      fieldKey: "heading",
      computed: {
        color: "rgb(28, 25, 23)",
        backgroundColor: "rgb(255, 255, 255)",
      },
    });
    const { rerender } = render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          themeFile(
            'export function Hero() { return <section data-morph-node="section" className=""><h1 data-morph-node="heading" className="font-serif text-stone-900 bg-white text-[48px]">Heading</h1></section>; }',
          ),
        ]}
        selection={selection}
        activeComputedStyleRevision={1}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open Text color picker" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove Text color" }));

    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      {
        color: "",
        "background-image": "",
        "background-clip": "",
        "-webkit-background-clip": "",
      },
      "heading",
    );
    const textUpdater = onUpdateThemeFileStyle.mock.calls[0]?.[2];
    expect(textUpdater?.("font-serif text-stone-900 text-[48px]")).toBe(
      "font-serif text-[48px]",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open Background color picker" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Background color" }),
    );

    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "background-color": "transparent", "background-image": "none" },
      "heading",
    );
    const backgroundUpdater = onUpdateThemeFileStyle.mock.calls[1]?.[2];
    expect(backgroundUpdater?.("bg-white px-4")).toBe("px-4");

    rerender(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          themeFile(
            'export function Hero() { return <section data-morph-node="section" className=""><h1 data-morph-node="heading" className="font-serif text-[48px]">Heading</h1></section>; }',
          ),
        ]}
        selection={selection}
        activeComputedStyleRevision={4}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    expect(
      (
        screen.getByRole("textbox", {
          name: "Text color value",
        }) as HTMLInputElement
      ).value,
    ).toBe("");
    expect(
      (
        screen.getByRole("textbox", {
          name: "Background color value",
        }) as HTMLInputElement
      ).value,
    ).toBe("");
  }, 10_000);

  it("refreshes standard Tailwind palette colors from Code mode and removes their exact token", () => {
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 5,
    );
    const themeFile = (background: string) => ({
      id: "file-hero",
      storefrontId: "storefront-1",
      themeId: "theme-1",
      path: "src/components/Hero.tsx",
      content: `export function Hero() { return <section><h1 data-morph-node="heading" className="font-serif ${background} text-[48px]">Heading</h1></section>; }`,
      mimeType: "text/typescript",
      isEntry: false,
      version: 1,
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
    });
    const selection = (background: string, computedColor: string) =>
      selectionDescriptor({
        kind: "heading",
        tagName: "h1",
        nodeId: "heading",
        elementKey: "heading",
        fieldKey: "heading",
        className: `font-serif ${background} text-[48px]`,
        computed: { backgroundColor: computedColor },
      });
    const { rerender } = render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[themeFile("bg-red-300")]}
        selection={selection("bg-red-300", "oklch(80.8% 0.114 19.571)")}
        activeComputedStyleRevision={1}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    expect(
      (screen.getByLabelText("Background color value") as HTMLInputElement)
        .value,
    ).toBe("oklch(80.8% 0.114 19.571)");

    rerender(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[themeFile("bg-blue-500")]}
        selection={selection("bg-blue-500", "oklch(62.3% 0.214 259.815)")}
        activeComputedStyleRevision={2}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    expect(
      (screen.getByLabelText("Background color value") as HTMLInputElement)
        .value,
    ).toBe("oklch(62.3% 0.214 259.815)");

    fireEvent.click(
      screen.getByRole("button", { name: "Tailwind CSS Classes · 3" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove bg-blue-500" }));

    const updater = onUpdateThemeFileStyle.mock.calls.at(-1)?.[2];
    expect(updater?.("font-serif bg-blue-500 text-[48px]")).toBe(
      "font-serif text-[48px]",
    );
  });

  it("shows section content when the section itself is selected", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("hero", {
          heading: "Heading",
          description: "Description",
          actionLabel: "Shop",
          imageSrc: "/image.png",
        })}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
        })}
      />,
    );
    expect(screen.getByDisplayValue("Heading")).toBeTruthy();
    expect(screen.getByDisplayValue("Description")).toBeTruthy();
    expect(screen.getByText("Action Button")).toBeTruthy();
  });

  it("shows section content when the sidebar has cleared the canvas selection", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("hero", {
          eyebrow: "Frame work is good to use",
          heading: "Tanstack start good use",
          description: "Quiet essentials.",
          actionLabel: "Explore the collection",
          actionHref: "/aboutus",
          imageSrc: "/hero.png",
          imageAlt: "Ceramic objects",
        })}
        selection={null}
      />,
    );

    expect(screen.getByDisplayValue("Frame work is good to use")).toBeTruthy();
    expect(screen.getByDisplayValue("Tanstack start good use")).toBeTruthy();
    expect(screen.getByDisplayValue("Quiet essentials.")).toBeTruthy();
    expect(screen.getByText("Action Button")).toBeTruthy();
    expect(screen.getByDisplayValue("/hero.png")).toBeTruthy();
  });

  it("updates only the selected nested item", () => {
    const onPropsChange = vi.fn();
    const onPreviewSelectionField = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        onPropsChange={onPropsChange}
        onPreviewSelectionField={onPreviewSelectionField}
        section={baseSection("principles", {
          items: [
            { id: "r0", title: "One", body: "First" },
            { id: "r1", title: "Two", body: "Second" },
          ],
        })}
        selection={selectionDescriptor({
          kind: "text",
          tagName: "span",
          elementKey: "title",
          fieldKey: "title",
          fieldPath: "items.1.title",
          itemId: "r1",
        })}
      />,
    );
    const input = screen.getByDisplayValue("Two");
    fireEvent.input(input, { target: { value: "Changed" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "title",
      "items.1.title",
      "Changed",
    );
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    fireEvent.blur(input);
    expect(onPropsChange).toHaveBeenCalledWith(
      {
        items: [
          { id: "r0", title: "One", body: "First" },
          { id: "r1", title: "Changed", body: "Second" },
        ],
      },
      { inputFieldPath: "items.1.title" },
    );
  });

  it("renders a nested category image field and hides unrelated section fields", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("category-showcase", {
          heading: "Collections",
          items: [
            {
              id: "r0",
              imageSrc: "/one.png",
              imageAlt: "One",
              imagePosition: "center",
            },
            {
              id: "r1",
              imageSrc: "/two.png",
              imageAlt: "Two",
              imagePosition: "top",
            },
          ],
        })}
        selection={selectionDescriptor({
          kind: "image",
          tagName: "img",
          elementKey: "image",
          fieldKey: "imageSrc",
          fieldPath: "items.1.imageSrc",
          itemId: "r1",
        })}
      />,
    );
    expect(screen.getByDisplayValue("/two.png")).toBeTruthy();
    expect(screen.getByDisplayValue("Two")).toBeTruthy();
    expect(screen.queryByDisplayValue("Collections")).toBeNull();
    expect(screen.queryByText("Action Button")).toBeNull();
  });

  it("keeps pending numeric styles ahead of stale preview computed values", () => {
    const onUpdateThemeFileStyle = vi.fn(() => 9);
    const themeFiles = [
      {
        id: "file-hero",
        storefrontId: "storefront-1",
        themeId: "theme-1",
        path: "src/components/Hero.tsx",
        content:
          'export function Hero() { return <section data-morph-node="section" className="p-[16px] m-[12px] bg-[#ffffff] rounded-[2px]"><h1 data-morph-node="heading" className="font-serif font-normal text-left text-[48px] leading-[1.1]">Heading</h1></section>; }',
        mimeType: "text/typescript",
        isEntry: false,
        version: 1,
        createdAt: "2026-08-20T00:00:00.000Z",
        updatedAt: "2026-08-20T00:00:00.000Z",
      },
    ];
    const renderInspector = () => (
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", {
          heading: "Heading",
          className: "m-[12px]",
        })}
        themeFiles={themeFiles}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          className: "p-[16px] m-[12px]",
          computed: {
            fontSize: "48px",
            lineHeight: "52.8px",
            fontFamily: "serif",
            fontWeight: "400",
            textAlign: "left",
          },
          sectionComputed: {
            paddingTop: "16px",
            marginTop: "12px",
            marginBottom: "12px",
            marginLeft: "12px",
            marginRight: "12px",
            paddingBottom: "16px",
            paddingLeft: "16px",
            paddingRight: "16px",
            backgroundColor: "rgb(255, 255, 255)",
            borderRadius: "2px",
          },
        })}
        activeComputedStyleRevision={1}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />
    );
    const { rerender } = render(renderInspector());

    for (const name of ["Font family", "Font weight"]) {
      const control = screen.getByLabelText(name);
      expect(control.getAttribute("data-size")).toBe("sm");
      expect(
        control.closest('[data-slot="inspector-control-row"]')?.className,
      ).toContain("dark:bg-input/30");
      expect(
        control.querySelector("[data-slot=select-value]")?.parentElement
          ?.className,
      ).toContain("ml-auto");
    }

    const changeNumber = (name: string, value: string) => {
      const input = screen.getByLabelText(name);
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    };

    const marginInput = screen.getByLabelText("Section margin");
    expect((marginInput as HTMLInputElement).value).toBe("12");
    const paddingInput = screen.getByLabelText("Section padding");
    expect(screen.getByLabelText("Heading font size unit").textContent).toBe(
      "px",
    );
    expect(
      screen.getByLabelText("Line height multiplier").closest("form")
        ?.textContent,
    ).toContain("×");
    const displayRow = screen
      .getByLabelText("Element display")
      .closest('[data-slot="inspector-control-row"]');
    const paddingRow = paddingInput.closest(
      '[data-slot="inspector-control-row"]',
    );
    const marginRow = marginInput.closest(
      '[data-slot="inspector-control-row"]',
    );
    const alignmentRow = screen
      .getByText("Alignment")
      .closest('[data-slot="inspector-control-row"]');
    for (const row of [displayRow, paddingRow, marginRow, alignmentRow]) {
      expect(row).toBeTruthy();
      expect(row?.className.split(" ")).toEqual(
        expect.arrayContaining(["h-8", "px-2", "border-input"]),
      );
      expect(row?.className).not.toMatch(/\bpl-(?:2|4)\b/);
    }
    expect(alignmentRow?.className.split(" ")).toContain("pr-0");
    const alignmentControl = screen.getByLabelText("Align left").parentElement;
    expect(alignmentControl?.className.split(" ")).not.toEqual(
      expect.arrayContaining(["rounded-lg", "border", "bg-muted/30"]),
    );
    expect(paddingRow?.className).toContain("dark:bg-input/30");
    const paddingLabel = screen.getByText("Padding");
    expect(paddingLabel.parentElement).toBe(paddingRow);
    expect(paddingLabel.className).toContain("text-xs");
    expect(paddingLabel.className).not.toContain("text-[10px]");
    const expandPaddingButton = screen.getByRole("button", {
      name: "Expand individual padding sides",
    });
    expect(expandPaddingButton.parentElement).toBe(paddingRow?.parentElement);
    expect(expandPaddingButton.parentElement).not.toBe(paddingRow);
    expect(screen.queryByLabelText("Top padding")).toBeNull();

    fireEvent.click(expandPaddingButton);

    expect(
      screen
        .getByRole("button", {
          name: "Collapse individual padding sides",
        })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByLabelText("Top padding")).not.toBeNull();
    for (const side of ["Top", "Bottom", "Left", "Right"]) {
      expect(screen.getByLabelText(`${side} padding`)).not.toBeNull();
    }
    expect(paddingRow?.parentElement?.className).not.toMatch(
      /\b(?:border|bg-background|dark:bg-input\/30)\b/,
    );
    expect(screen.getByLabelText("Section padding")).toBe(paddingInput);
    changeNumber("Top padding", "20");
    changeNumber("Bottom padding", "24");
    changeNumber("Left padding", "28");
    changeNumber("Right padding", "32");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand individual margin sides",
      }),
    );
    for (const side of ["Top", "Bottom", "Left", "Right"]) {
      expect(screen.getByLabelText(`${side} margin`)).not.toBeNull();
    }
    changeNumber("Top margin", "-20");
    changeNumber("Bottom margin", "-24");
    changeNumber("Left margin", "-28");
    changeNumber("Right margin", "-32");
    changeNumber("Section margin", "24");

    changeNumber("Section padding", "64");
    changeNumber("Heading font size", "60");
    changeNumber("Line height multiplier", "1.4");
    const radiusInput = screen.getByLabelText("Corner radius");
    expect(
      radiusInput.closest('[data-slot="inspector-control-row"]')?.className,
    ).toContain("rounded-md");
    expect(
      screen
        .getByLabelText("Heading font size")
        .closest('[data-slot="inspector-control-row"]')?.className,
    ).toContain("dark:bg-input/30");
    expect(
      screen.getByLabelText("Background color value").parentElement?.className,
    ).toContain("dark:bg-input/30");
    changeNumber("Corner radius", "12");

    rerender(renderInspector());

    expect(
      (screen.getByLabelText("Section padding") as HTMLInputElement).value,
    ).toBe("64");
    expect(
      (screen.getByLabelText("Heading font size") as HTMLInputElement).value,
    ).toBe("60");
    expect(
      (screen.getByLabelText("Line height multiplier") as HTMLInputElement)
        .value,
    ).toBe("1.4");
    expect(
      (screen.getByLabelText("Corner radius") as HTMLInputElement).value,
    ).toBe("12");
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(13);
  }, 20_000);

  it("switches font size units while keeping line height unitless", async () => {
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 2,
    );
    const onPreviewSelectionStyle = vi.fn();
    const renderInspector = () => (
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content:
              'export function Hero() { return <section data-morph-node="section"><h1 data-morph-node="heading" className="font-serif text-[48px] leading-[1.1]">Heading</h1></section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          nodeId: "heading",
          elementKey: "heading",
          fieldKey: "heading",
          computed: {
            fontSize: "48px",
            lineHeight: "52.8px",
          },
        })}
        activeViewport="mobile"
        activeComputedStyleRevision={1}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />
    );
    const { rerender } = render(renderInspector());

    const unit = screen.getByRole("combobox", {
      name: "Heading font size unit",
    });
    fireEvent.keyDown(unit, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "rem" }));

    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "font-size": "48rem" },
      "heading",
    );
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);
    expect(
      onUpdateThemeFileStyle.mock.calls[0]?.[2]?.(
        "font-serif text-[48px] leading-[1.1]",
      ),
    ).toBe("font-serif text-[48rem] leading-[1.1]");

    rerender(renderInspector());
    expect(
      screen.getByRole("combobox", { name: "Heading font size unit" })
        .textContent,
    ).toBe("rem");

    const sizeInput = screen.getByRole("spinbutton", {
      name: "Heading font size",
    });
    fireEvent.focus(sizeInput);
    fireEvent.change(sizeInput, { target: { value: "1.5" } });
    fireEvent.blur(sizeInput);
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(2);
    expect(
      onUpdateThemeFileStyle.mock.calls[1]?.[2]?.(
        "font-serif text-[48rem] leading-[1.1]",
      ),
    ).toBe("font-serif text-[1.5rem] leading-[1.1]");

    const lineHeight = screen.getByRole("spinbutton", {
      name: "Line height multiplier",
    });
    expect(lineHeight.closest("form")?.textContent).toContain("×");
    expect(
      screen.queryByRole("combobox", {
        name: "Line height multiplier unit",
      }),
    ).toBeNull();
  });

  it("stores responsive Margin Auto without changing Padding", async () => {
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 2,
    );
    const onPreviewSelectionStyle = vi.fn();
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content:
              'export function Hero() { return <section data-morph-node="section" className="p-[16px] m-[12px] md:m-[20px]">Hero</section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          className: "p-[16px] m-[12px] md:m-[20px]",
          sectionComputed: {
            paddingTop: "16px",
            paddingBottom: "16px",
            paddingLeft: "16px",
            paddingRight: "16px",
            marginTop: "20px",
            marginBottom: "20px",
            marginLeft: "20px",
            marginRight: "20px",
          },
        })}
        activeViewport="tablet"
        activeComputedStyleRevision={1}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    const marginUnit = screen.getByRole("combobox", {
      name: "Section margin unit",
    });
    fireEvent.keyDown(marginUnit, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Auto" }));

    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      {
        "margin-top": "auto",
        "margin-bottom": "auto",
        "margin-left": "auto",
        "margin-right": "auto",
      },
      "section",
    );
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);
    expect(
      onUpdateThemeFileStyle.mock.calls[0]?.[2]?.(
        "p-[16px] m-[12px] md:m-[20px]",
      ),
    ).toBe("p-[16px] m-[12px] md:m-auto");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand individual margin sides",
      }),
    );
    for (const side of ["Top", "Bottom", "Left", "Right"]) {
      const unit = screen.getByRole("combobox", {
        name: `${side} margin unit`,
      });
      fireEvent.keyDown(unit, { key: "ArrowDown" });
      expect(await screen.findByRole("option", { name: "Auto" })).toBeTruthy();
      fireEvent.keyDown(unit, { key: "Escape" });
    }

    const paddingUnit = screen.getByRole("combobox", {
      name: "Section padding unit",
    });
    fireEvent.keyDown(paddingUnit, { key: "ArrowDown" });
    expect(screen.queryByRole("option", { name: "Auto" })).toBeNull();
  }, 20_000);

  it("shows a standard mt utility from the selected element computed style", () => {
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content:
              'export function Hero() { return <section data-morph-node="section"><h1 data-morph-node="heading" className="mt-6">Heading</h1></section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          nodeId: "heading",
          elementKey: "heading",
          fieldKey: "heading",
          className: "mt-6",
          computed: {
            marginTop: "24px",
            marginBottom: "0px",
            marginLeft: "0px",
            marginRight: "0px",
          },
        })}
        activeViewport="desktop"
        activeComputedStyleRevision={1}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand individual margin sides",
      }),
    );
    expect(
      (
        screen.getByRole("spinbutton", {
          name: "Top margin",
        }) as HTMLInputElement
      ).value,
    ).toBe("24");
    expect(
      (
        screen.getByRole("spinbutton", {
          name: "Bottom margin",
        }) as HTMLInputElement
      ).value,
    ).toBe("0");
  });

  it("previews scrubbing without updating source until pointer up", () => {
    const onUpdateThemeFileStyle = vi.fn(() => 2);
    const onPreviewSelectionStyle = vi.fn();
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading" })}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content:
              'export function Hero() { return <section data-morph-node="section" className="p-[16px]">Hero</section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          sectionComputed: {
            paddingTop: "16px",
            marginTop: "12px",
            marginBottom: "12px",
            marginLeft: "12px",
            marginRight: "12px",
            paddingBottom: "16px",
            paddingLeft: "16px",
            paddingRight: "16px",
          },
        })}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    const input = screen.getByRole("spinbutton", {
      name: "Section padding",
    });
    Object.defineProperty(input, "setPointerCapture", { value: vi.fn() });

    fireEvent.pointerDown(input, {
      button: 0,
      pointerId: 1,
      clientX: 100,
    });
    fireEvent.pointerMove(input, { pointerId: 1, clientX: 116 });

    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      {
        "padding-top": "32px",
        "padding-bottom": "32px",
        "padding-left": "32px",
        "padding-right": "32px",
      },
      "section",
    );
    expect(onUpdateThemeFileStyle).not.toHaveBeenCalled();

    fireEvent.pointerUp(input, { pointerId: 1, clientX: 116 });
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);
  });

  it("updates the matched first-child padding variant for a repeated card", () => {
    const classes =
      "border-b py-8 lg:border-b-0 lg:border-r lg:px-8 lg:first:pl-0 lg:last:border-r-0";
    const onPreviewSelectionStyle = vi.fn();
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 2,
    );
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("principles", {
          items: [
            { id: "r0", title: "First", body: "First body" },
            { id: "r1", title: "Second", body: "Second body" },
          ],
        })}
        themeFiles={[
          {
            id: "file-principles",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Principles.tsx",
            content:
              'export function Principles({ items }) { return <section data-morph-node="section">{items.map((item) => <article data-morph-node="principle-card" className="' +
              classes +
              '">{item.title}</article>)}</section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "component",
          tagName: "article",
          nodeId: "principle-card",
          sourceFilePath: "src/components/Principles.tsx",
          elementKey: "card",
          fieldKey: "title",
          fieldPath: "items.0.title",
          itemId: "r0",
          className: classes,
          computed: {
            paddingTop: "32px",
            paddingBottom: "32px",
            paddingLeft: "0px",
            paddingRight: "32px",
          },
        })}
        activeViewport="desktop"
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand individual padding sides",
      }),
    );
    const left = screen.getByRole("spinbutton", { name: "Left padding" });
    fireEvent.focus(left);
    fireEvent.change(left, { target: { value: "28" } });
    fireEvent.blur(left);

    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "padding-left": "28px" },
      "principle-card",
    );
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);
    expect(onUpdateThemeFileStyle.mock.calls[0]?.[2]?.(classes)).toBe(
      "border-b py-8 lg:border-b-0 lg:border-r lg:px-8 lg:first:pl-[28px] lg:last:border-r-0",
    );
  });

  it("keeps Tailwind classes out of the content view, and content out of styles", () => {
    // These write to different sources of truth — Tailwind to the Theme
    // Source, content fields to the Page Document — so neither view may offer
    // the other's controls. This replaces an ordering assertion that only made
    // sense while both lived in one scrolling panel.
    const props = {
      ...common,
      section: baseSection("hero", {
        heading: "Heading",
        className: "min-h-[30rem] overflow-hidden",
      }),
      selection: selectionDescriptor({
        kind: "section",
        tagName: "section",
        isSection: true,
        className: "min-h-[30rem] overflow-hidden",
      }),
    };

    const styles = render(<EditorStyleInspector {...props} />);
    expect(
      screen.getByRole("button", { name: "Tailwind CSS Classes · 2" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Content & Fields" }),
    ).toBeNull();
    styles.unmount();

    render(<EditorStyleInspector {...props} view="content" />);
    expect(
      screen.getByRole("button", { name: "Content & Fields" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Tailwind CSS Classes/ }),
    ).toBeNull();
  });

  it("keeps the Tailwind editor collapsed until it is asked for", () => {
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", {
          heading: "Heading",
          className: "min-h-[30rem] overflow-hidden",
        })}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          className: "min-h-[30rem] overflow-hidden",
        })}
      />,
    );

    const tailwindToggle = screen.getByRole("button", {
      name: "Tailwind CSS Classes · 2",
    });
    expect(tailwindToggle.parentElement?.className).not.toContain(
      "overflow-hidden",
    );
    expect(tailwindToggle.parentElement?.className).toContain(
      "focus-within:z-20",
    );
    expect(
      screen.queryByRole("textbox", { name: "Add Tailwind CSS class" }),
    ).toBeNull();

    fireEvent.click(tailwindToggle);
    expect(
      screen.getByRole("textbox", { name: "Add Tailwind CSS class" }),
    ).toBeTruthy();
  });

  it("edits overall and per-side border widths and expands independent corner radii", () => {
    const onPreviewSelectionStyle = vi.fn();
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 6,
    );
    const sourceClasses =
      "border-[2px] border-t-[1px] border-dashed border-[#d8d0c3] rounded-[8px] rounded-tl-[4px]";
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", {})}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content: `export function Hero() { return <section data-morph-node="section" className="${sourceClasses}">Hero</section>; }`,
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          sectionComputed: {
            borderTopWidth: "1px",
            borderBottomWidth: "2px",
            borderLeftWidth: "2px",
            borderRightWidth: "2px",
            borderTopStyle: "dashed",
            borderTopColor: "rgb(216, 208, 195)",
            borderRadius: "8px",
            borderTopLeftRadius: "4px",
          },
        })}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    expect(screen.getByText("Border & Radius").closest("button")).toBeNull();

    const borderWidth = screen.getByLabelText(
      "Border width",
    ) as HTMLInputElement;
    expect(borderWidth.value).toBe("2");
    expect(screen.getByLabelText("Border style").textContent).toContain(
      "dashed",
    );
    const borderColor = screen.getByLabelText(
      "Color color value",
    ) as HTMLInputElement;
    expect(borderColor.value).toBe("#d8d0c3");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand individual border sides",
      }),
    );
    const topBorderWidth = screen.getByLabelText(
      "Top border width",
    ) as HTMLInputElement;
    expect(topBorderWidth.value).toBe("1");
    expect(
      (screen.getByLabelText("Bottom border width") as HTMLInputElement).value,
    ).toBe("2");
    expect(
      (screen.getByLabelText("Left border width") as HTMLInputElement).value,
    ).toBe("2");
    expect(
      (screen.getByLabelText("Right border width") as HTMLInputElement).value,
    ).toBe("2");

    fireEvent.focus(topBorderWidth);
    fireEvent.change(topBorderWidth, { target: { value: "5" } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "border-top-width": "5px" },
      "section",
    );
    fireEvent.blur(topBorderWidth);
    const topWidthUpdater = onUpdateThemeFileStyle.mock.calls.at(-1)?.[2];
    expect(topWidthUpdater?.(sourceClasses)).toContain("border-t-[5px]");
    onUpdateThemeFileStyle.mockClear();

    fireEvent.input(borderColor, { target: { value: "#292524" } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "border-color": "#292524" },
      "section",
    );
    expect(onUpdateThemeFileStyle).not.toHaveBeenCalled();
    fireEvent.blur(borderColor);
    const colorUpdater = onUpdateThemeFileStyle.mock.calls.at(-1)?.[2];
    expect(colorUpdater?.(sourceClasses)).toContain("border-[#292524]");
    onUpdateThemeFileStyle.mockClear();

    fireEvent.focus(borderWidth);
    fireEvent.change(borderWidth, { target: { value: "3" } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      {
        "border-top-width": "3px",
        "border-bottom-width": "3px",
        "border-left-width": "3px",
        "border-right-width": "3px",
      },
      "section",
    );
    expect(onUpdateThemeFileStyle).not.toHaveBeenCalled();
    fireEvent.blur(borderWidth);
    const widthUpdater = onUpdateThemeFileStyle.mock.calls.at(-1)?.[2];
    const updatedWidthClasses = widthUpdater?.(sourceClasses);
    expect(updatedWidthClasses).toContain("border-[3px]");
    expect(updatedWidthClasses).not.toContain("border-t-[1px]");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand individual corner radii",
      }),
    );
    const topLeft = screen.getByLabelText(
      "Top left corner radius",
    ) as HTMLInputElement;
    expect(topLeft.value).toBe("4");
    expect(screen.getByLabelText("Top right corner radius")).toBeTruthy();
    expect(screen.getByLabelText("Bottom left corner radius")).toBeTruthy();
    expect(screen.getByLabelText("Bottom right corner radius")).toBeTruthy();

    fireEvent.focus(topLeft);
    fireEvent.change(topLeft, { target: { value: "12" } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "border-top-left-radius": "12px" },
      "section",
    );
    fireEvent.blur(topLeft);
    const cornerUpdater = onUpdateThemeFileStyle.mock.calls.at(-1)?.[2];
    expect(cornerUpdater?.(sourceClasses)).toContain("rounded-tl-[12px]");
  });

  it("uses an allowlisted module profile and commits sizing only after input completes", () => {
    const onPreviewSelectionStyle = vi.fn();
    const onUpdateThemeFileStyle = vi.fn(
      (
        _filePath: string,
        _elementName: string,
        _updater: (previous: string) => string,
      ) => 4,
    );
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", {})}
        themeFiles={[
          {
            id: "file-hero",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            path: "src/components/Hero.tsx",
            content:
              'export function Hero() { return <section data-morph-node="section" className="w-[100px] h-[200.536px] min-w-[2rem] min-h-[20px] max-w-none max-h-[80vh]">Hero</section>; }',
            mimeType: "text/typescript",
            isEntry: false,
            version: 1,
            createdAt: "2026-08-20T00:00:00.000Z",
            updatedAt: "2026-08-20T00:00:00.000Z",
          },
        ]}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
          computed: {
            width: "100px",
            height: "200.536px",
            minWidth: "32px",
            minHeight: "20px",
            maxWidth: "none",
            maxHeight: "800px",
          },
          sectionComputed: {
            width: "100px",
            height: "200.536px",
            minWidth: "32px",
            minHeight: "20px",
            maxWidth: "none",
            maxHeight: "800px",
          },
          inspectorOverride: ["sizing", "appearance"],
        })}
        onPreviewSelectionStyle={onPreviewSelectionStyle}
        onUpdateThemeFileStyle={onUpdateThemeFileStyle}
      />,
    );

    expect(screen.queryByRole("button", { name: "Design" })).toBeNull();
    expect(screen.getByText("Sizing")).toBeTruthy();
    expect(screen.getByText("Appearance")).toBeTruthy();
    const overflow = screen.getByRole("combobox", { name: "Element overflow" });
    const opacityLabel = screen.getByText("Opacity");
    const overflowLabel = overflow
      .closest('[data-slot="inspector-control-row"]')
      ?.querySelector('[data-slot="inspector-control-row-label"]');
    expect(opacityLabel.className.split(" ")).toContain("text-xs");
    expect(opacityLabel.className).not.toContain("text-[10px]");
    expect(overflowLabel?.className.split(" ")).toContain("text-xs");
    expect(overflow.getAttribute("data-size")).toBe("sm");
    expect(
      overflow.closest('[data-slot="inspector-control-row"]')?.textContent,
    ).toContain("Overflow");
    expect(overflow.textContent).toContain("visible");
    expect(
      overflow.querySelector("[data-slot=select-value]")?.parentElement
        ?.className,
    ).toContain("ml-auto");

    expect(screen.queryByRole("button", { name: "Layout" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Content & Fields" }),
    ).toBeNull();

    const width = screen.getByRole("spinbutton", { name: "Element width" });
    const height = screen.getByRole("spinbutton", { name: "Element height" });
    const minWidth = screen.getByRole("spinbutton", {
      name: "Element minimum width",
    });
    const maxHeight = screen.getByRole("spinbutton", {
      name: "Element maximum height",
    });
    expect((height as HTMLInputElement).value).toBe("200.54");
    expect((minWidth as HTMLInputElement).value).toBe("2");
    expect((maxHeight as HTMLInputElement).value).toBe("80");
    expect(screen.getByText("None")).toBeTruthy();
    const widthRow = width.closest('[data-slot="inspector-control-row"]');
    expect(widthRow?.className).toContain("items-center");
    expect(widthRow?.className).toContain("rounded-md");

    Object.defineProperty(width, "setPointerCapture", { value: vi.fn() });
    fireEvent.pointerDown(width, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(width, { pointerId: 1, clientX: 124 });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { width: "106px" },
      "section",
    );
    expect(onUpdateThemeFileStyle).not.toHaveBeenCalled();
    fireEvent.pointerUp(width, { pointerId: 1, clientX: 124 });
    expect(onUpdateThemeFileStyle).toHaveBeenCalledTimes(1);

    onUpdateThemeFileStyle.mockClear();
    fireEvent.focus(minWidth);
    fireEvent.change(minWidth, { target: { value: "3" } });
    expect(onPreviewSelectionStyle).toHaveBeenLastCalledWith(
      { "min-width": "3rem" },
      "section",
    );
    expect(onUpdateThemeFileStyle).not.toHaveBeenCalled();
    fireEvent.blur(minWidth);
    const minWidthUpdater = onUpdateThemeFileStyle.mock.calls.at(-1)?.[2];
    expect(
      minWidthUpdater?.(
        "w-[100px] h-[200.536px] min-w-[2rem] min-h-[20px] max-w-none max-h-[80vh]",
      ),
    ).toContain("min-w-[3rem]");
  });
  it("renders a nested category image field and hides unrelated section fields", () => {
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        section={baseSection("category-showcase", {
          heading: "Collections",
          items: [
            {
              id: "r0",
              imageSrc: "/one.png",
              imageAlt: "One",
              imagePosition: "center",
            },
            {
              id: "r1",
              imageSrc: "/two.png",
              imageAlt: "Two",
              imagePosition: "top",
            },
          ],
        })}
        selection={selectionDescriptor({
          kind: "image",
          tagName: "img",
          elementKey: "image",
          fieldKey: "imageSrc",
          fieldPath: "items.1.imageSrc",
          itemId: "r1",
        })}
      />,
    );
    expect(screen.getByDisplayValue("/two.png")).toBeTruthy();
    expect(screen.getByDisplayValue("Two")).toBeTruthy();
    expect(screen.queryByDisplayValue("Collections")).toBeNull();
    expect(screen.queryByText("Action Button")).toBeNull();
  });

  it("renders and writes a repeated item body field by its exact path", () => {
    const onPropsChange = vi.fn();
    const onPreviewSelectionField = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        onPropsChange={onPropsChange}
        onPreviewSelectionField={onPreviewSelectionField}
        section={baseSection("principles", {
          items: [
            { id: "r0", title: "One", body: "First" },
            { id: "r1", title: "Two", body: "Second" },
          ],
        })}
        selection={selectionDescriptor({
          kind: "paragraph",
          tagName: "p",
          elementKey: "body",
          fieldKey: "body",
          fieldPath: "items.1.body",
          itemId: "r1",
        })}
      />,
    );
    const body = screen.getByDisplayValue("Second");
    fireEvent.input(body, { target: { value: "Changed body" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "body",
      "items.1.body",
      "Changed body",
    );
    fireEvent.blur(body);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [
          { id: "r0", title: "One", body: "First" },
          { id: "r1", title: "Two", body: "Changed body" },
        ],
      },
      { skipPreviewSync: true, inputFieldPath: "items.1.body" },
    );
  });

  it("keeps the top-level body field behavior unchanged", () => {
    const onPropsChange = vi.fn();
    const onPreviewSelectionField = vi.fn();
    render(
      <EditorStyleInspector
        view="content"
        {...common}
        onPropsChange={onPropsChange}
        onPreviewSelectionField={onPreviewSelectionField}
        section={baseSection("image-with-text", { body: "Section body" })}
        selection={selectionDescriptor({
          kind: "paragraph",
          tagName: "p",
          elementKey: "body",
          fieldKey: "body",
          fieldPath: "body",
        })}
      />,
    );
    const body = screen.getByDisplayValue("Section body");
    fireEvent.input(body, { target: { value: "Updated section body" } });
    expect(onPreviewSelectionField).toHaveBeenLastCalledWith(
      "section-1",
      "body",
      null,
      "Updated section body",
    );
    fireEvent.blur(body);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        body: "Updated section body",
      },
      { skipPreviewSync: true, inputFieldPath: "body" },
    );
  });

  it("does not render a standalone Design accordion while retaining nested design controls", () => {
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", { heading: "Heading", className: "py-8" })}
        selection={selectionDescriptor({
          kind: "section",
          tagName: "section",
          isSection: true,
        })}
      />,
    );

    const stylesCard = document.querySelector("[data-inspector-module=Styles]");
    expect(stylesCard).toBeTruthy();
    expect(stylesCard?.className).not.toContain("border");
    expect(stylesCard?.className).toContain("rounded-xl");
    const sizingCard = stylesCard?.querySelector(
      "[data-inspector-module=Sizing]",
    );
    expect(sizingCard?.className).not.toContain("rounded");
    expect(sizingCard?.className).toContain("border-b");
    expect(
      stylesCard?.querySelector("[data-inspector-module=Sizing]"),
    ).toBeTruthy();
    expect(
      stylesCard?.querySelector('[data-inspector-module="Content & Fields"]'),
    ).toBeNull();
    expect(
      screen
        .getByRole("button", { name: /Tailwind CSS Classes/ })
        .closest("[data-inspector-module=Styles]"),
    ).toBeNull();
    expect(screen.queryByText("Layout & Spacing")).toBeNull();
    expect(screen.getByText("Margin")).toBeTruthy();
    const layoutOrder = [
      "Display",
      "Padding",
      "Margin",
      "Alignment",
      "Sizing",
    ].map((label) => screen.getByText(label));
    for (let index = 1; index < layoutOrder.length; index += 1) {
      expect(
        layoutOrder[index - 1].compareDocumentPosition(layoutOrder[index]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(screen.getByText("Sizing").closest("button")).toBeNull();
    expect(screen.getByText("Appearance").closest("button")).toBeNull();
    expect(screen.getByText("Typography").closest("button")).toBeNull();
    // Content fields are no longer part of this view; that they still render,
    // and only in the content view, is asserted where the split is tested.
  });

  it("keeps Layout wrapper and spacing controls for heading selections", () => {
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("hero", {
          heading: "Heading",
          className: "p-4 m-2",
        })}
        selection={selectionDescriptor({
          kind: "heading",
          tagName: "h1",
          nodeId: "heading",
          elementKey: "heading",
          fieldKey: "heading",
          className: "p-4 m-2",
          computed: { display: "block", color: "rgb(28, 25, 23)" },
          sectionComputed: {
            paddingTop: "16px",
            paddingBottom: "16px",
            paddingLeft: "16px",
            paddingRight: "16px",
          },
        })}
      />,
    );
    const layout = screen
      .getByText("Layout")
      .closest("[data-inspector-module=Layout]");
    expect(layout).toBeTruthy();
    expect(layout?.className).toContain("border-b");
    expect(layout?.querySelector(".border-t")).toBeTruthy();
    expect(
      layout?.querySelector('[aria-label="Element display"]'),
    ).toBeTruthy();
    expect(
      layout?.querySelector('[aria-label="Section padding"]'),
    ).toBeTruthy();
    expect(layout?.querySelector('[aria-label="Section margin"]')).toBeTruthy();
    expect(layout?.querySelector('[aria-label="Element width"]')).toBeNull();
    expect(
      layout!.compareDocumentPosition(
        screen.getByText("Sizing").closest("[data-inspector-module=Sizing]")!,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("discards only the old resource's local props when another template reuses the section id", () => {
    const section = baseSection("hero", { heading: "Template A" });
    const props = {
      ...common,
      section,
      view: "content" as const,
      onPropsChange: vi.fn(),
    };
    const rendered = render(
      <EditorStyleInspector {...props} resourceKey="store:theme:A" />,
    );
    fireEvent.input(screen.getByDisplayValue("Template A"), {
      target: { value: "Unsaved A" },
    });
    fireEvent.blur(screen.getByDisplayValue("Unsaved A"));
    rendered.rerender(
      <EditorStyleInspector
        {...props}
        resourceKey="store:theme:B"
        section={{ ...section, props: { heading: "Template B" } }}
      />,
    );
    expect(screen.getByDisplayValue("Template B")).toBeTruthy();
    expect(screen.queryByDisplayValue("Unsaved A")).toBeNull();
  });
});

describe("a section whose component file is gone", () => {
  const common = {
    onPropsChange: vi.fn(),
    onUpdateThemeFileStyle: vi.fn(),
    onJumpToCode: vi.fn(),
  };
  const keptCard = {
    id: "kept-source",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    path: "src/components/KeptCard.tsx",
    content: "export default function KeptCard() { return <section />; }",
    mimeType: "text/typescript",
    isEntry: false,
    version: 1,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
  };

  it("says it cannot render and names the missing file, rather than CMS-only", () => {
    render(
      <EditorStyleInspector
        {...common}
        section={{
          ...baseSection("recovery-card", {}),
          componentRef: "src/components/RecoveryCard.tsx",
        }}
        themeFiles={[keptCard]}
      />,
    );

    expect(screen.getByText("Cannot render")).toBeTruthy();
    expect(screen.getByText("RecoveryCard.tsx")).toBeTruthy();
    expect(screen.queryByText("CMS-only")).toBeNull();
  });

  it("still calls a section that never named a file CMS-only", () => {
    render(
      <EditorStyleInspector
        {...common}
        section={baseSection("newsletter", {})}
        themeFiles={[keptCard]}
      />,
    );

    expect(screen.getByText("CMS-only")).toBeTruthy();
    expect(screen.queryByText("Cannot render")).toBeNull();
  });
});

/**
 * Two lists the Document does not store yet, in one section. Each row card is
 * keyed from the first render by the id its list's first edit stores, which is
 * the id the server derives for the same rows; editing one list neither
 * replaces nor renumbers the rows of the other. (Synthetic input events.)
 */
describe("rows of lists nothing stores yet", () => {
  const ENTRIES_PATH = "src/components/Entries.tsx";
  const ITEMS = [{ title: "One" }, { title: "Two" }];
  const LINKS = [{ label: "Alpha" }, { label: "Beta" }];
  const TEMPLATE_ID = "template-1";
  const entriesFile = {
    id: "entries-source",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    path: ENTRIES_PATH,
    content: `export const contentFields = {
  items: {
    type: "array",
    label: "Entries",
    fields: { title: { type: "text", label: "Title" } },
  },
  links: {
    type: "array",
    label: "Links",
    fields: { label: { type: "text", label: "Label" } },
  },
} as const;
export default function Entries({ items = ${JSON.stringify(ITEMS)}, links = ${JSON.stringify(LINKS)} }: { items?: { id?: string; title?: string }[]; links?: { id?: string; label?: string }[] }) {
  return <section>{items.map((item, index) => <h3 key={item.id ?? index}>{item.title}</h3>)}{links.map((link, index) => <a key={link.id ?? index}>{link.label}</a>)}</section>;
}`,
    mimeType: "text/typescript",
    isEntry: false,
    version: 1,
    createdAt: "2026-11-06T00:00:00.000Z",
    updatedAt: "2026-11-06T00:00:00.000Z",
  };
  /** The ids the server gives both default lists of this section. */
  const serverIds = () => {
    const props = normalizeDocumentRowIds(
      { sections: [{ id: "section-1", props: { items: ITEMS, links: LINKS } }] },
      TEMPLATE_ID,
    ).value.sections[0]!.props as unknown as {
      items: Array<{ id: string }>;
      links: Array<{ id: string }>;
    };
    return {
      items: props.items.map((row) => row.id),
      links: props.links.map((row) => row.id),
    };
  };
  const press = (input: HTMLInputElement, key: string) => {
    const caret = input.selectionStart ?? input.value.length;
    const next = input.value.slice(0, caret) + key + input.value.slice(caret);
    input.value = next;
    input.setSelectionRange(caret + key.length, caret + key.length);
    fireEvent.input(input);
  };
  const renderEntries = (onPropsChange = vi.fn()) => {
    render(
      <EditorStyleInspector
        view="content"
        onPropsChange={onPropsChange}
        onUpdateThemeFileStyle={vi.fn()}
        onJumpToCode={vi.fn()}
        resourceKey="storefront-1:theme-1:template-1"
        rowIdTemplateId={TEMPLATE_ID}
        section={{
          id: "section-1",
          type: "entries",
          componentRef: ENTRIES_PATH,
          enabled: true,
          props: {},
        }}
        themeFiles={[entriesFile]}
      />,
    );
    return onPropsChange;
  };
  const cardOf = (input: HTMLElement) =>
    input.closest<HTMLElement>('[class*="bg-muted/30"]');

  // Task 41 round 2: a list both writers changed, in this section.
  const conflictStatus = {
    notSaved: true,
    conflict: true,
    unknown: false,
    savedChange: false,
    busy: false,
  };
  const renderHeldList = (
    selection?: EditorSelectionDescriptor,
    onDiscardListConflict = vi.fn(),
  ) => {
    render(
      <EditorStyleInspector
        view="content"
        onPropsChange={vi.fn()}
        onUpdateThemeFileStyle={vi.fn()}
        onJumpToCode={vi.fn()}
        resourceKey="storefront-1:theme-1:template-1"
        rowIdTemplateId={TEMPLATE_ID}
        section={{
          id: "section-1",
          type: "entries",
          componentRef: ENTRIES_PATH,
          enabled: true,
          props: {},
        }}
        selection={selection}
        themeFiles={[entriesFile]}
        listWriteStatuses={{ items: conflictStatus }}
        onDiscardListConflict={onDiscardListConflict}
      />,
    );
    return onDiscardListConflict;
  };

  it("points a list conflict at the list's own discard below, not at Load latest (R2-5)", () => {
    renderHeldList();
    const notice = document.querySelector('[data-list-not-saved="items"]');
    expect(notice?.textContent).toContain(
      "Discard unsaved changes to Entries below",
    );
    expect(notice?.textContent).not.toContain("recovery controls above");
  });

  it("keeps a held list's discard while the selection blocks writing (R2-2)", () => {
    const onDiscard = renderHeldList({
      sectionId: "section-1",
      kind: "section",
      tagName: "section",
      isSection: true,
      contentUnavailable: "value-not-from-row",
    } as unknown as EditorSelectionDescriptor);
    // Nothing may be written from this selection: no list card is drawn.
    expect(screen.queryByRole("button", { name: "Add entry" })).toBeNull();
    // The way out the editor told the author about still exists here.
    fireEvent.click(
      screen.getByRole("button", { name: "Discard unsaved changes to Entries" }),
    );
    expect(onDiscard).toHaveBeenCalledWith("section-1", "items");
  });

  // Task 41 R3-3: the list's own discard stays reachable with the Content
  // group collapsed. (A list whose row shape never resolved has no own
  // discard by the shared rule; see list-discard-control.test.ts.)
  it("keeps a held list's discard while the Content group is collapsed (R3-3)", () => {
    const onDiscard = renderHeldList();
    fireEvent.click(screen.getByRole("button", { name: /Content & Fields/ }));
    expect(screen.queryByRole("button", { name: "Add entry" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Discard unsaved changes to Entries" }),
    );
    expect(onDiscard).toHaveBeenCalledWith("section-1", "items");
  });

  it("sends nothing by drawing the lists", () => {
    const onPropsChange = renderEntries();
    expect(screen.getByDisplayValue("Two")).toBeTruthy();
    expect(screen.getByDisplayValue("Beta")).toBeTruthy();
    expect(onPropsChange).not.toHaveBeenCalled();
  });

  it("keeps every row's input and card, and gives each list the server's ids, as both are edited", () => {
    const ids = serverIds();
    const onPropsChange = renderEntries();
    const two = screen.getByDisplayValue("Two") as HTMLInputElement;
    const alpha = screen.getByDisplayValue("Alpha") as HTMLInputElement;
    const beta = screen.getByDisplayValue("Beta") as HTMLInputElement;
    const cards = [two, alpha, beta].map(cardOf);
    expect(cards.every(Boolean)).toBe(true);

    act(() => two.focus());
    two.setSelectionRange(3, 3);
    press(two, "!");
    expect(two.isConnected).toBe(true);
    expect(document.activeElement).toBe(two);
    expect(two.selectionStart).toBe(4);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [
          { id: ids.items[0], title: "One" },
          { id: ids.items[1], title: "Two!" },
        ],
      },
      { inputFieldPath: "items.1.title" },
    );

    act(() => beta.focus());
    beta.setSelectionRange(4, 4);
    press(beta, "?");
    expect(beta.isConnected).toBe(true);
    expect(document.activeElement).toBe(beta);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [
          { id: ids.items[0], title: "One" },
          { id: ids.items[1], title: "Two!" },
        ],
        links: [
          { id: ids.links[0], label: "Alpha" },
          { id: ids.links[1], label: "Beta?" },
        ],
      },
      { inputFieldPath: "links.1.label" },
    );
    // Nothing either list did replaced a row of the other, or its own.
    expect([two, alpha, beta].every((input) => input.isConnected)).toBe(true);
    expect(cards.every((card) => card!.isConnected)).toBe(true);
  });

  const addButtons = () => screen.getAllByRole("button", { name: "Add entry" });
  const removeButtonOf = (input: HTMLElement) =>
    Array.from(cardOf(input)!.querySelectorAll("button")).find(
      (button) => button.textContent === "Remove",
    )!;

  it("adds an entry after the rows it draws, keeping them and their ids", () => {
    const ids = serverIds();
    const onPropsChange = renderEntries();
    const one = screen.getByDisplayValue("One") as HTMLInputElement;
    const two = screen.getByDisplayValue("Two") as HTMLInputElement;
    const cards = [one, two].map(cardOf);

    // The first list's button: lists render in declaration order.
    fireEvent.click(addButtons()[0]!);

    expect(onPropsChange).toHaveBeenCalledTimes(1);
    const [sent] = onPropsChange.mock.calls[0]!;
    expect(sent).toEqual({
      items: [
        { id: ids.items[0], title: "One" },
        { id: ids.items[1], title: "Two" },
        { id: expect.stringMatching(/^morph-/), title: "" },
      ],
    });
    // The new row's id is minted once, not derived like the defaults'.
    expect(ids.items).not.toContain(sent.items[2].id);
    // The rows already drawn keep their cards: their keys are the ids sent.
    expect([one, two].every((input) => input.isConnected)).toBe(true);
    expect(cards.every((card) => card!.isConnected)).toBe(true);
  });

  it("removes the entry pressed, keeping the other rows and their ids", () => {
    const ids = serverIds();
    const onPropsChange = renderEntries();
    const one = screen.getByDisplayValue("One") as HTMLInputElement;
    const two = screen.getByDisplayValue("Two") as HTMLInputElement;
    const twoCard = cardOf(two);

    fireEvent.click(removeButtonOf(one));

    expect(onPropsChange).toHaveBeenCalledTimes(1);
    expect(onPropsChange.mock.calls[0]![0]).toEqual({
      items: [{ id: ids.items[1], title: "Two" }],
    });
    expect(two.isConnected).toBe(true);
    expect(twoCard!.isConnected).toBe(true);
    expect(one.isConnected).toBe(false);
  });

  it("edits a default row by its id after an entry was added", () => {
    const ids = serverIds();
    const onPropsChange = renderEntries();
    fireEvent.click(addButtons()[0]!);
    const added = onPropsChange.mock.calls[0]![0].items[2];

    const two = screen.getByDisplayValue("Two") as HTMLInputElement;
    act(() => two.focus());
    two.setSelectionRange(3, 3);
    press(two, "!");

    expect(onPropsChange).toHaveBeenLastCalledWith(
      {
        items: [
          { id: ids.items[0], title: "One" },
          { id: ids.items[1], title: "Two!" },
          added,
        ],
      },
      { inputFieldPath: "items.1.title" },
    );
  });

  /**
   * #388 round 3, B (red before the fix where noted). A row field of a list
   * nothing stores yet is selected on the canvas, with no row id. The row is
   * refused (`row-id-missing`) and the list is offered instead; a list write
   * there names the list as its input and the selection's own path as the key
   * of its source proof, and nothing else does.
   */
  describe("a list write while a row of the unstored list is selected", () => {
    const renderSelected = (
      selected: Partial<EditorSelectionDescriptor>,
      onPropsChange = vi.fn(),
    ) => {
      render(
        <EditorStyleInspector
          view="content"
          onPropsChange={onPropsChange}
          onUpdateThemeFileStyle={vi.fn()}
          onJumpToCode={vi.fn()}
          resourceKey="storefront-1:theme-1:template-1"
          rowIdTemplateId={TEMPLATE_ID}
          section={{
            id: "section-1",
            type: "entries",
            componentRef: ENTRIES_PATH,
            enabled: true,
            props: {},
          }}
          selection={selectionDescriptor({
            kind: "heading",
            tagName: "h3",
            sourceFilePath: ENTRIES_PATH,
            ...selected,
          })}
          themeFiles={[entriesFile]}
        />,
      );
      return onPropsChange;
    };
    const itemsTitle = {
      sectionId: "section-1",
      elementKey: "title",
      fieldKey: "title",
      fieldPath: "items.1.title",
      itemId: null,
    } as Partial<EditorSelectionDescriptor>;
    /** The Add button drawn under the list whose row card shows `shown`. */
    const addFor = (shown: string) => {
      const input = screen.getByDisplayValue(shown);
      const buttons = addButtons();
      const button = buttons.find((candidate) => {
        const card = cardOf(input)!;
        // The list's Add button follows its row cards in document order.
        return (
          card.compareDocumentPosition(candidate) &
          Node.DOCUMENT_POSITION_FOLLOWING
        );
      });
      expect(button, `an Add button after "${shown}"`).toBeTruthy();
      return button!;
    };

    it("offers the list, says why the row is not, and names the list and the selection on Add", () => {
      const onPropsChange = renderSelected(itemsTitle);
      expect(
        screen.getByText(/This entry has no id yet/),
        "the row-id-missing message",
      ).toBeTruthy();

      fireEvent.click(addFor("Two"));

      expect(onPropsChange).toHaveBeenCalledTimes(1);
      expect(onPropsChange.mock.calls[0]![1]).toEqual({
        inputFieldPath: "items",
        listActionPath: "items",
        selectionFieldPath: "items.1.title",
      });
    });

    it("names the list and the selection on Remove", () => {
      const onPropsChange = renderSelected(itemsTitle);

      fireEvent.click(removeButtonOf(screen.getByDisplayValue("One")));

      expect(onPropsChange).toHaveBeenCalledTimes(1);
      expect(onPropsChange.mock.calls[0]![1]).toEqual({
        inputFieldPath: "items",
        listActionPath: "items",
        selectionFieldPath: "items.1.title",
      });
    });

    it("names nothing for a selection in another section", () => {
      const onPropsChange = renderSelected({
        ...itemsTitle,
        sectionId: "section-2",
      });
      // The list is still drawn (the row is refused either way).
      fireEvent.click(addFor("Two"));

      expect(onPropsChange).toHaveBeenCalledTimes(1);
      const [, options] = onPropsChange.mock.calls[0]!;
      expect(options?.inputFieldPath).toBeUndefined();
      expect(options?.selectionFieldPath).toBeUndefined();
    });

    // "Selected in `links`, Add pressed on `items`" cannot be reached from
    // the panel: with a row of one list selected, only that list is drawn.
    // Pinned here, with the selected list's own write.
    it("offers only the selected row's list, and names that list and the selection on its Add", () => {
      const onPropsChange = renderSelected({
        ...itemsTitle,
        elementKey: "label",
        fieldKey: "label",
        fieldPath: "links.1.label",
      });
      expect(
        screen.queryByDisplayValue("Two"),
        "items is not drawn",
      ).toBeNull();
      expect(screen.getAllByRole("button", { name: "Add entry" })).toHaveLength(
        1,
      );

      fireEvent.click(addFor("Beta"));

      expect(onPropsChange).toHaveBeenCalledTimes(1);
      const [sent, options] = onPropsChange.mock.calls[0]!;
      expect(Object.keys(sent)).toEqual(["links"]);
      expect(options).toEqual({
        inputFieldPath: "links",
        listActionPath: "links",
        selectionFieldPath: "links.1.label",
      });
    });
  });
});

/**
 * A default the source states as `null` is a stated default, not a missing
 * one (`staticLiteralValue` reports `{ ok: true, value: null }`). The panel
 * shows the field as the component renders it with that value: a select falls
 * back to its first option, as it does for any value the field does not hold.
 * Read through the shared declaration helper, `null` must not turn into `""`.
 */
describe("a content default the source states as null", () => {
  const PATH = "src/components/Sized.tsx";
  const sizedFile = {
    id: "sized-source",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    path: PATH,
    content: `export const contentFields = {
  size: {
    type: "select",
    label: "Size",
    options: [
      { label: "Small", value: "sm" },
      { label: "Large", value: "lg" },
    ],
  },
} as const;
export default function Sized({ size = null }: { size?: string | null }) {
  return <section data-size={size ?? "sm"} />;
}`,
    mimeType: "text/typescript",
    isEntry: false,
    version: 1,
    createdAt: "2026-11-07T00:00:00.000Z",
    updatedAt: "2026-11-07T00:00:00.000Z",
  };

  it("shows the select's first option, not a blank value", () => {
    render(
      <EditorStyleInspector
        view="content"
        onPropsChange={vi.fn()}
        onUpdateThemeFileStyle={vi.fn()}
        onJumpToCode={vi.fn()}
        resourceKey="storefront-1:theme-1:template-1"
        section={{
          id: "section-1",
          type: "sized",
          componentRef: PATH,
          enabled: true,
          props: {},
        }}
        themeFiles={[sizedFile]}
      />,
    );
    expect(
      screen.getByRole("combobox", { name: "Size" }).textContent,
    ).toContain("Small");
  });
});

describe("a declared number field", () => {
  const PATH = "src/components/Grid.tsx";
  const gridFile = {
    id: "grid-source",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    path: PATH,
    content: `export const contentFields = {
  columns: { type: "number", label: "Columns" },
} as const;
export default function Grid({ columns = 3 }: { columns?: number }) {
  return <section data-columns={columns} />;
}`,
    mimeType: "text/typescript",
    isEntry: false,
    version: 1,
    createdAt: "2026-11-19T00:00:00.000Z",
    updatedAt: "2026-11-19T00:00:00.000Z",
  };
  const view = (
    props: { columns: number },
    onPropsChange: ReturnType<typeof vi.fn>,
    resourceKey = "storefront-1:theme-1:template-1:document:0",
  ) => (
    <EditorStyleInspector
      view="content"
      onPropsChange={onPropsChange}
      onUpdateThemeFileStyle={vi.fn()}
      onJumpToCode={vi.fn()}
      resourceKey={resourceKey}
      section={{
        id: "section-1",
        type: "grid",
        componentRef: PATH,
        enabled: true,
        props,
      }}
      themeFiles={[gridFile]}
    />
  );
  const columnsInput = () => {
    const inputs = screen.getAllByRole("spinbutton");
    expect(inputs).toHaveLength(1);
    return inputs[0] as HTMLInputElement;
  };
  /** The author enters the field and leaves it without typing anything. */
  const focusAndLeave = () => {
    const input = columnsInput();
    act(() => input.focus());
    act(() => input.blur());
  };
  const typeAndLeave = (value: string) => {
    const input = columnsInput();
    act(() => input.focus());
    input.value = value;
    fireEvent.input(input);
    act(() => input.blur());
  };

  it("writes a typed value exactly once", () => {
    const onPropsChange = vi.fn();
    render(view({ columns: 2 }, onPropsChange));
    expect(columnsInput().value).toBe("2");

    typeAndLeave("5");

    expect(onPropsChange).toHaveBeenCalledTimes(1);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { columns: 5 },
      { inputFieldPath: "columns" },
    );
  });

  it("shows the value an undo restores and writes nothing when left untouched", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ columns: 2 }, onPropsChange));
    typeAndLeave("5");
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    // The write lands, then an undo puts the stored value back.
    rerender(view({ columns: 5 }, onPropsChange));
    rerender(view({ columns: 2 }, onPropsChange));

    expect(columnsInput().value).toBe("2");
    focusAndLeave();
    expect(onPropsChange).toHaveBeenCalledTimes(1);
  });

  it("shows a value changed elsewhere and writes nothing when left untouched", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ columns: 2 }, onPropsChange));
    rerender(view({ columns: 7 }, onPropsChange));

    expect(columnsInput().value).toBe("7");
    focusAndLeave();
    expect(onPropsChange).not.toHaveBeenCalled();
  });

  it("shows the stored value after a discard and writes nothing when left untouched", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ columns: 2 }, onPropsChange));
    typeAndLeave("5");
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    // A discard drops the unsaved value and starts the panel over.
    rerender(
      view(
        { columns: 2 },
        onPropsChange,
        "storefront-1:theme-1:template-1:document:1",
      ),
    );

    expect(columnsInput().value).toBe("2");
    focusAndLeave();
    expect(onPropsChange).toHaveBeenCalledTimes(1);
  });

  it("does not write a saved value again when left untouched", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ columns: 2 }, onPropsChange));
    typeAndLeave("5");
    expect(onPropsChange).toHaveBeenCalledTimes(1);
    rerender(view({ columns: 5 }, onPropsChange));

    expect(columnsInput().value).toBe("5");
    focusAndLeave();
    expect(onPropsChange).toHaveBeenCalledTimes(1);
  });

  it("writes a value typed after an undo exactly once", () => {
    const onPropsChange = vi.fn();
    const { rerender } = render(view({ columns: 2 }, onPropsChange));
    typeAndLeave("5");
    rerender(view({ columns: 5 }, onPropsChange));
    rerender(view({ columns: 2 }, onPropsChange));

    typeAndLeave("4");
    expect(onPropsChange).toHaveBeenCalledTimes(2);
    expect(onPropsChange).toHaveBeenLastCalledWith(
      { columns: 4 },
      { inputFieldPath: "columns" },
    );
  });
});
