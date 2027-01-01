import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactElement } from "react";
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
    const input = screen.getByLabelText("field") as HTMLInputElement;
    expect(input.value).toBe("3");
    fireEvent.change(input, { target: { value: "5" } });
    expect(onChange).toHaveBeenLastCalledWith(5);
    fireEvent.change(input, { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it("keeps a number as it is being typed: a trailing dot, a leading minus", () => {
    const onChange = control({ type: "number" }, 3);
    const input = screen.getByLabelText("field") as HTMLInputElement;
    // "1." on the way to "1.5": the dot stays, and 1 is the value so far.
    fireEvent.change(input, { target: { value: "1." } });
    expect(input.value).toBe("1.");
    expect(onChange).toHaveBeenLastCalledWith(1);
    fireEvent.change(input, { target: { value: "1.5" } });
    expect(onChange).toHaveBeenLastCalledWith(1.5);
    // "-" on the way to "-2": no number yet, and the minus stays.
    fireEvent.change(input, { target: { value: "-" } });
    expect(input.value).toBe("-");
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    fireEvent.change(input, { target: { value: "-2" } });
    expect(input.value).toBe("-2");
    expect(onChange).toHaveBeenLastCalledWith(-2);
  });

  it("settles what was typed into the number it stands for when the field is left", () => {
    const Harness = () => {
      const [value, setValue] = useState<unknown>(3);
      return (
        <ContentFieldControl
          name="field"
          definition={{ type: "number" }}
          value={value}
          onChange={setValue}
        />
      );
    };
    renderControl(<Harness />);
    const input = screen.getByLabelText("field") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1." } });
    expect(input.value).toBe("1.");
    fireEvent.blur(input);
    expect(input.value).toBe("1");
  });

  it("keeps text that is no number, says so under the field, and reports itself invalid", () => {
    const onValidityChange = vi.fn();
    const Harness = () => {
      const [value, setValue] = useState<unknown>(3);
      return (
        <ContentFieldControl
          name="year"
          definition={{ type: "number", label: "年份" }}
          value={value}
          onChange={setValue}
          onValidityChange={onValidityChange}
        />
      );
    };
    renderControl(<Harness />);
    const input = screen.getByLabelText("年份") as HTMLInputElement;
    expect(input.inputMode).toBe("decimal");
    expect(onValidityChange).not.toHaveBeenCalled();

    // "1e" may still become "1e3": invalid for a save, but not said yet.
    fireEvent.change(input, { target: { value: "1e" } });
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole("alert")).toBeNull();
    // Left as it is, it is said, and the text is not cleared.
    fireEvent.blur(input);
    expect(input.value).toBe("1e");
    expect(screen.getByRole("alert").textContent).toBe("Enter a number");
    expect(input.getAttribute("aria-invalid")).toBe("true");

    // Text that can never become a number is said at once.
    fireEvent.change(input, { target: { value: "二〇二六" } });
    expect(input.value).toBe("二〇二六");
    expect(screen.getByRole("alert").textContent).toBe("Enter a number");

    // A number again: nothing to say, and the save is no longer held.
    fireEvent.change(input, { target: { value: "2026" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
    // An emptied field is a cleared value, not an invalid one.
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
  });

  it("shows a number set from outside the control", () => {
    const client = new QueryClient();
    const ui = (value: unknown) => (
      <QueryClientProvider client={client}>
        <ContentFieldControl
          name="field"
          definition={{ type: "number" }}
          value={value}
          onChange={() => {}}
        />
      </QueryClientProvider>
    );
    const view = render(ui(3));
    const input = screen.getByLabelText("field") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "7." } });
    view.rerender(ui(2021));
    expect(input.value).toBe("2021");
    view.rerender(ui(undefined));
    expect(input.value).toBe("");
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

  it("edits, adds, moves and removes the rows of a repeated field", () => {
    let latest: unknown;
    const definition = {
      type: "array",
      label: "Team",
      minRows: 1,
      maxRows: 3,
      fields: {
        name: { type: "text", label: "Name" },
        years: { type: "number", label: "Years" },
      },
    } as const;
    function Held() {
      const [value, setValue] = useState<unknown>([
        { id: "a", name: "Ann", years: 1 },
        { id: "b", name: "Bo", years: 2 },
      ]);
      latest = value;
      return (
        <ContentFieldControl
          name="team"
          definition={definition}
          value={value}
          onChange={setValue}
        />
      );
    }
    renderControl(<Held />);
    const button = (name: string) =>
      screen.getAllByRole<HTMLButtonElement>("button", { name });
    fireEvent.change(screen.getAllByLabelText("Name")[1]!, {
      target: { value: "Bob" },
    });
    fireEvent.change(screen.getAllByLabelText("Years")[1]!, {
      target: { value: "" },
    });
    expect(latest).toEqual([
      { id: "a", name: "Ann", years: 1 },
      { id: "b", name: "Bob" },
    ]);
    expect(button("Move up")[0]!.disabled).toBe(true);
    fireEvent.click(button("Move up")[1]!);
    fireEvent.click(button("Add")[0]!);
    expect(latest).toEqual([
      { id: "b", name: "Bob" },
      { id: "a", name: "Ann", years: 1 },
      { id: expect.stringMatching(/^morph-/), name: "", years: 0 },
    ]);
    expect(button("Add")[0]!.disabled).toBe(true);
    fireEvent.click(button("Remove")[1]!);
    fireEvent.click(button("Remove")[1]!);
    expect(latest).toEqual([{ id: "b", name: "Bob" }]);
    expect(button("Remove")[0]!.disabled).toBe(true);
  });

  it("holds a save back for a row's number that is no number", () => {
    const onValidityChange = vi.fn();
    renderControl(
      <ContentFieldControl
        name="team"
        definition={{ type: "array", fields: { years: { type: "number" } } }}
        value={[{ id: "a", years: 1 }]}
        onChange={vi.fn()}
        onValidityChange={onValidityChange}
      />,
    );
    fireEvent.change(screen.getByLabelText("years"), {
      target: { value: "abc" },
    });
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
  });

  it("disables its control", () => {
    control({ type: "text" }, "A", vi.fn(), true);
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});

describe("the controls of a value with a form", () => {
  it("edits a formatted text, and reports nothing for only looking", async () => {
    const onChange = control(
      { type: "richtext", label: "Body" },
      "<p>Hi <strong>you</strong></p>",
    );
    const editor = await screen.findByRole("textbox", { name: "Body" });
    expect(editor.querySelector("strong")!.textContent).toBe("you");
    fireEvent.focus(editor);
    fireEvent.blur(editor);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Bulleted list" }));
    expect(onChange).toHaveBeenLastCalledWith(
      "<ul><li><p>Hi <strong>you</strong></p></li></ul>",
    );
  });

  it("offers words alone, no list or heading, inside a line", async () => {
    control(
      { type: "richtext", label: "Body", inline: true },
      "Hi <em>you</em>",
    );
    await screen.findByRole("textbox", { name: "Body" });
    expect(screen.getByRole("button", { name: "Bold" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Heading" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bulleted list" })).toBeNull();
  });

  it("draws a date, a date with its time, a slider and buttons", () => {
    const onDate = control({ type: "date", label: "Day" }, "2027-01-31");
    const day = screen.getByLabelText<HTMLInputElement>("Day");
    expect(day.type).toBe("date");
    fireEvent.change(day, { target: { value: "2027-02-01" } });
    expect(onDate).toHaveBeenCalledWith("2027-02-01");
    control({ type: "date", label: "At", time: true }, "2027-01-31T09:30");
    expect(screen.getByLabelText<HTMLInputElement>("At").type).toBe(
      "datetime-local",
    );
    const onSlide = control(
      { type: "number", label: "Size", display: "slider", min: 0, max: 10 },
      4,
    );
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    expect(onSlide).toHaveBeenCalledWith(5);
    const onChoose = control(
      {
        type: "select",
        label: "Side",
        display: "buttons",
        options: [
          { value: "left", label: "Left" },
          { value: "right", label: "Right" },
        ],
      },
      "left",
    );
    fireEvent.click(screen.getByText("Right"));
    expect(onChoose).toHaveBeenCalledWith("right");
  });

  it.each([
    ["Email", "email address", "a@b.co", "mailto:a@b.co"],
    ["Phone", "phone number", "+886 2 1234", "tel:+88621234"],
    ["Section", "section id", "contact", "#contact"],
  ])(
    "writes a link to an address of its kind: %s",
    (kind, name, typed, href) => {
      const onChange = control({ type: "link", label: "Go" }, { href: "/a" });
      const type = screen.getByRole("combobox", { name: "Go type" });
      fireEvent.keyDown(type, { key: "Enter" });
      fireEvent.click(screen.getByRole("option", { name: kind }));
      const input = screen.getByLabelText<HTMLInputElement>(`Go ${name}`);
      expect(input.value).toBe("");
      // Looked at, and left as it was.
      fireEvent.blur(input);
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.blur(input, { target: { value: typed } });
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ href }));
    },
  );
});
