import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import { ContentFieldControl } from "./content-field-control";

vi.mock("@/server/asset/get-media-asset.serverFn", () => ({
  getMediaAsset: vi.fn(async () => ({
    success: true,
    message: "",
    data: { status: "missing" },
  })),
}));
vi.mock("@/components/asset/asset-library-picker", () => ({
  AssetLibraryPicker: () => null,
}));

function renderControl(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

const control = (
  definition: ThemeContentFieldDefinition,
  value: unknown,
  onChange = vi.fn(),
  disabled = false,
) => {
  renderControl(
    <ContentFieldControl
      name="field"
      definition={definition}
      value={value}
      disabled={disabled}
      onChange={onChange}
    />,
  );
  return onChange;
};

describe("ContentFieldControl", () => {
  it("labels a field by its declaration, or by its key", () => {
    control({ type: "text", label: "標題" }, "A");
    expect(screen.getByText("標題")).toBeTruthy();
    control({ type: "text" }, "B");
    expect(screen.getByText("field")).toBeTruthy();
  });

  it("edits text and reports what was typed", () => {
    const onChange = control({ type: "text", maxLength: 10 }, "A");
    const input = screen.getByRole("textbox") as HTMLInputElement;
    expect(input.value).toBe("A");
    expect(input.maxLength).toBe(10);
    fireEvent.change(input, { target: { value: "AB" } });
    expect(onChange).toHaveBeenCalledWith("AB");
  });

  it("draws a textarea for long text", () => {
    control({ type: "textarea" }, "long");
    expect(screen.getByRole("textbox").tagName).toBe("TEXTAREA");
  });

  it("reports a number, and a cleared number as no value", () => {
    const onChange = control({ type: "number", min: 1, max: 9 }, 3);
    const input = screen.getByRole("spinbutton") as HTMLInputElement;
    expect(input.value).toBe("3");
    expect(input.min).toBe("1");
    fireEvent.change(input, { target: { value: "5" } });
    expect(onChange).toHaveBeenLastCalledWith(5);
    fireEvent.change(input, { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it("toggles a boolean", () => {
    const onChange = control({ type: "boolean", label: "精選" }, false);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("shows a select's stored option, and nothing for a value it no longer has", () => {
    const definition: ThemeContentFieldDefinition = {
      type: "select",
      options: [
        { label: "住宅", value: "home" },
        { label: "商業", value: "commercial" },
      ],
    };
    control(definition, "home");
    expect(screen.getByRole("combobox").textContent).toContain("住宅");
    control(definition, "gone");
    expect(screen.getAllByRole("combobox")[1]?.textContent).toContain("Choose");
  });

  it("edits a link as a typed address, with no route picker", () => {
    const onChange = control({ type: "link", label: "連結" }, { href: "/a" });
    const input = screen.getByLabelText("連結 path or URL") as HTMLInputElement;
    expect(input.value).toBe("/a");
    fireEvent.blur(input, { target: { value: "https://example.com" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ href: "https://example.com" }),
    );
    expect(screen.queryByLabelText("Link destination mode")).toBeNull();
    expect(screen.queryByLabelText("Link destination kind")).toBeNull();
  });

  it("draws the media field for an image", () => {
    control({ type: "image", label: "封面" }, undefined);
    expect(screen.getByText("封面")).toBeTruthy();
    expect(
      screen.getByRole("group", { name: "Media source kind" }),
    ).toBeTruthy();
  });

  it("shows a repeated field and offers nothing to edit it with", () => {
    control({ type: "array", fields: { name: { type: "text" } } }, [
      { name: "a" },
      { name: "b" },
    ]);
    expect(screen.getByText(/2 rows/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("disables its control", () => {
    control({ type: "text" }, "A", vi.fn(), true);
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
