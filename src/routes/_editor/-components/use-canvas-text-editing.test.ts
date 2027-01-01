// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";

import {
  canvasTextTarget,
  useCanvasTextEditing,
} from "./use-canvas-text-editing";

vi.mock("sonner", () => ({ toast: { info: vi.fn() } }));

type Fields = NonNullable<Parameters<typeof canvasTextTarget>[0]>;

const fieldsOf = (texts: string[], origins: (string | null)[] = []) => {
  const onEdit = vi.fn();
  const onEditComputed = vi.fn();
  const fields = {
    filePath: "src/page.tsx",
    element: { texts: texts.map((value) => ({ value })) },
    computed: origins.map((value) => ({
      origin: value === null ? null : { path: "src/data.ts", value },
    })),
    onEdit,
    onEditComputed,
  } as unknown as Fields;
  return { fields, onEdit, onEditComputed };
};

describe("where a text on the canvas is written", () => {
  it("is the element's own literal", () => {
    const { fields, onEdit } = fieldsOf(["Hello world"]);
    const target = canvasTextTarget(fields, "Hello\n  world");
    expect(target?.path).toBe("src/page.tsx");
    target!.write("New\ntext");
    expect(onEdit).toHaveBeenCalledWith({
      type: "text",
      index: 0,
      value: "New text",
    });
  });

  it("is the one place code takes it from", () => {
    const { fields, onEditComputed } = fieldsOf([], ["Title", null]);
    const target = canvasTextTarget(fields, "Title");
    expect(target?.path).toBe("src/data.ts");
    target!.write("New");
    expect(onEditComputed).toHaveBeenCalledWith(fields.computed[0], "New");
  });

  it("is the selected piece's, not its neighbours'", () => {
    const other = fieldsOf(["Same"]);
    const own = fieldsOf(["Same"]);
    const fields = {
      ...fieldsOf([]).fields,
      contents: [
        { ...other.fields, selected: false },
        { ...own.fields, selected: true },
      ],
    } as unknown as Fields;
    canvasTextTarget(fields, "Same")!.write("New");
    expect(other.onEdit).not.toHaveBeenCalled();
    expect(own.onEdit).toHaveBeenCalledOnce();
  });

  it("is unknown for part of it, for two places and for none", () => {
    expect(canvasTextTarget(null, "Hi")).toBeNull();
    expect(canvasTextTarget(fieldsOf(["Hi"]).fields, "Hi Bob")).toBeNull();
    expect(
      canvasTextTarget(fieldsOf([], ["Hi", "Hi"]).fields, "Hi"),
    ).toBeNull();
    expect(canvasTextTarget(fieldsOf([], [null]).fields, "Hi")).toBeNull();
  });
});

it("says why a text cannot be typed over without covering the canvas", () => {
  const { result } = renderHook(() =>
    useCanvasTextEditing({
      fields: fieldsOf([], [null]).fields,
      waits: false,
      readSource: () => undefined,
      post: vi.fn(),
    }),
  );
  act(() => result.current.request(1, "Hi"));
  act(() => result.current.request(2, null));
  expect(vi.mocked(toast.info).mock.calls).toEqual([
    [
      expect.stringContaining("Content panel"),
      expect.objectContaining({ className: "pointer-events-none!" }),
    ],
    [
      expect.stringContaining("Content panel"),
      expect.objectContaining({ className: "pointer-events-none!" }),
    ],
  ]);
});
