/**
 * An element of a page without Tailwind: its styles come from CSS rules, so
 * the panel says what those decide, not that its classes set nothing.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  astroElementsAsComponentMeta,
  type AstroElement,
} from "@/lib/storefront/ast/astro-element-source";
import { EditorStyleInspector } from "./editor-style-inspector";

const PATH = "src/pages/index.astro";
const element = {
  key: "3:3",
  tag: "p",
  start: 20,
  openingEnd: 23,
  end: 40,
  selfClosing: false,
  attributes: { class: { state: "absent" } },
} as unknown as AstroElement;

const declared: Record<string, string> = {
  "margin-top": "5vh",
  "max-width": "30em",
  "margin-left": "",
  "padding-bottom": "2rem",
};

describe("the Style panel of an element that CSS rules style", () => {
  it("shows what the rules decide", () => {
    render(
      <EditorStyleInspector
        view="styles"
        resourceKey="element"
        framework="astro"
        section={
          {
            id: "source:3:3",
            type: "custom",
            enabled: true,
            props: {},
          } as never
        }
        contentStore="source"
        sourceMeta={astroElementsAsComponentMeta([element], "rule")}
        themeFiles={
          [{ path: PATH, content: "", mimeType: "text/plain" }] as never
        }
        routeSourcePath={PATH}
        selection={
          {
            sectionId: "source:3:3",
            kind: "text",
            tagName: "p",
            sourceFilePath: PATH,
            sourceLocation: `${PATH}:3:3`,
            isSection: false,
            descendantFields: [],
            computed: {
              marginTop: "51.4px",
              marginLeft: "12px",
              marginBottom: "0px",
              paddingTop: "0px",
              paddingRight: "0px",
              paddingBottom: "32px",
              paddingLeft: "0px",
              maxWidth: "600px",
              fontFamily: '"Helvetica Neue", Arial, sans-serif',
              color: "rgb(10, 20, 30)",
              backgroundColor: "rgba(0, 0, 0, 0)",
            },
          } as never
        }
        onUpdateThemeFileStyle={vi.fn()}
        onPropsChange={vi.fn()}
        cssRules={null}
        writesCssRules
        declaredStyle={(property) => declared[property]}
      />,
    );
    const value = (name: string) =>
      (screen.getByLabelText(name) as HTMLInputElement).value;
    expect(value("Top margin")).toBe("5");
    expect(value("Left margin")).toBe("12");
    expect(value("Bottom margin")).toBe("0");
    // Its sides differ: one side's margin is not said of them all.
    expect(value("Section margin")).toBe("0");
    expect(value("Bottom padding")).toBe("2");
    expect(value("Section padding")).toBe("0");
    expect(value("Element maximum width")).toBe("30");
    expect(screen.getByDisplayValue("#0a141e")).toBeTruthy();
    expect(screen.getByLabelText("Font family").textContent).toContain(
      "Sans-serif",
    );
    // Nothing gives it a background.
    expect(screen.queryByDisplayValue("#fafaf9")).toBeNull();
  });
});
