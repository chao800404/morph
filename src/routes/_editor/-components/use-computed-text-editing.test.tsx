import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { componentComputedTexts } from "@/lib/storefront/ast/text-origin";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import { useComputedTextEditing } from "./use-computed-text-editing";

const PAGE = "src/routes/index.tsx";
const DATA = "src/data.ts";

it("keeps a text editable after its edit is undone, and done again", () => {
  const sources: Record<string, string> = {
    [PAGE]: `import { mail } from "@/data";\nexport const A = () => <p>{mail}</p>;`,
    [DATA]: `export const mail = "a@example.com";`,
  };
  const original = sources[DATA]!;
  let ownText = "a@example.com";
  const view = renderHook(() => {
    const editing = useComputedTextEditing({
      selection: {
        sourceLocation: `${PAGE}:2:24`,
        ownText,
      } as unknown as EditorSelectionDescriptor,
      readSource: (path) => sources[path],
      commit: ({ path, after }) => {
        sources[path] = after;
      },
      onOpenInCode: vi.fn(),
    });
    const computed = componentComputedTexts({
      path: PAGE,
      key: "2:24",
      read: (path) => sources[path],
      renderPath: [],
      shown: editing.shown,
    });
    return { ...editing, value: computed[0]?.origin?.value };
  });
  const says = (value: string) => {
    view.rerender();
    expect(view.result.current.value).toBe(value);
  };
  says("a@example.com");
  act(() => {
    const [text] = componentComputedTexts({
      path: PAGE,
      key: "2:24",
      read: (path) => sources[path],
      renderPath: [],
      shown: ownText,
    });
    view.result.current.onEditComputed(text!, "b@example.com");
  });
  const edited = sources[DATA]!;
  // Each time first the source, then the canvas.
  says("b@example.com");
  ownText = "b@example.com";
  says("b@example.com");
  sources[DATA] = original;
  says("a@example.com");
  ownText = "a@example.com";
  says("a@example.com");
  sources[DATA] = edited;
  says("b@example.com");
});
