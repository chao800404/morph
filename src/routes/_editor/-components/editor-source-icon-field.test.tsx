// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { ElementContent } from "@/lib/storefront/editor/component-uses";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import { EditorAstroElementFields } from "./editor-astro-element-fields";
import { useComponentElementEditing } from "./use-component-element-editing";
import { IconChoicesContext, type AskIconChoices } from "./use-icon-choices";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(cleanup);

const HOME = "src/home.tsx";
const SOURCE = `import { IconFish } from "@tabler/icons-react";
import { Wave } from "./wave";
export function Home() {
  return (
    <main>
      <h1>Milo</h1>
      <IconFish size={20} />
      <Wave />
    </main>
  );
}
`;
const at = (snippet: string) => {
  const lines = SOURCE.slice(0, SOURCE.indexOf(snippet)).split("\n");
  return `${HOME}:${lines.length}:${lines.at(-1)!.length + 1}`;
};
const svg = (d: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg"><path d="${d}"/></svg>`;
const entry = (
  snippet: string,
  tag: string,
  more: Partial<ElementContent>,
): ElementContent => ({
  at: at(snippet),
  tag,
  text: "",
  path: [],
  group: null,
  ...more,
});

const onOpenInCode = vi.fn();
function Panel({
  ask,
  graphic,
}: {
  ask: AskIconChoices;
  graphic?: true;
}) {
  const [source, setSource] = useState(SOURCE);
  const [selection] = useState(
    () =>
      ({
        sectionId: "/",
        tagName: "main",
        sourceLocation: at("<main>"),
        ownText: "",
        contents: [
          entry("<h1>", "h1", { text: "Milo" }),
          entry("<IconFish", "svg", { icon: svg("M1 1"), graphic }),
          entry("<Wave", "svg", { icon: "" }),
        ],
      }) as unknown as EditorSelectionDescriptor,
  );
  const value = useComponentElementEditing({
    files: [{ path: HOME, content: source }],
    selection,
    readSource: () => source,
    commit: ({ after }) => setSource(after),
    onOpenInCode,
    pictures: [],
    onDeselected: () => {},
  });
  return (
    <IconChoicesContext.Provider value={ask}>
      {value ? <EditorAstroElementFields value={value} tree={null} /> : null}
      <pre data-testid="source">{source}</pre>
    </IconChoicesContext.Provider>
  );
}
const source = () => screen.getByTestId("source").textContent;

describe("icons of the selected element", () => {
  it("shows each with its picture, and opens those drawn in code", () => {
    render(<Panel ask={async () => null} />);
    const fish = document.querySelector('[data-source-icon="IconFish"]')!;
    expect(fish.querySelector("img")?.getAttribute("src")).toBe(
      `data:image/svg+xml,${encodeURIComponent(svg("M1 1"))}`,
    );
    const wave = document.querySelector('[data-source-icon="Wave"]')!;
    expect(wave.textContent).toContain("Drawn in code");
    fireEvent.click(screen.getByRole("button", { name: "Open icon in Code" }));
    expect(onOpenInCode).toHaveBeenCalledWith(HOME, 8, 7);
  });

  it("calls a large or moving drawing a graphic, and offers no icon for it", () => {
    render(<Panel ask={async () => null} graphic />);
    const fish = document.querySelector('[data-source-icon="IconFish"]')!;
    expect(fish.textContent).toContain("Drawn in code");
    expect(screen.getByText("Graphic")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Open graphic in Code" }),
    );
    expect(onOpenInCode).toHaveBeenLastCalledWith(HOME, 7, 7);
  });

  it("replaces one with another of the site's own package", async () => {
    const ask = vi.fn<AskIconChoices>(async () => [
      { name: "IconWhirl", markup: svg("M2 2") },
    ]);
    render(<Panel ask={ask} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    fireEvent.click(await screen.findByText("IconWhirl"));
    expect(ask).toHaveBeenCalledWith({
      file: HOME,
      module: "@tabler/icons-react",
      name: "IconFish",
      query: "",
    });
    await waitFor(() => expect(source()).toContain("<IconWhirl size={20} />"));
    expect(source()).toContain(
      'import { IconWhirl } from "@tabler/icons-react"',
    );
  });

  it("says so when the package cannot be listed", async () => {
    render(<Panel ask={async () => null} />);
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(await screen.findByText(/cannot be listed here/)).toBeTruthy();
    expect(source()).toBe(SOURCE);
  });
});
