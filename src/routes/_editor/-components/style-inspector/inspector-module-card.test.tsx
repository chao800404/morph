import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BorderRadiusInspectorModule } from "./border-radius-inspector-module";
import {
  AppearanceInspectorModule,
  EffectsInspectorModule,
  InteractionInspectorModule,
  PositionInspectorModule,
} from "./box-style-modules";
import {
  InspectorModuleCard,
  InspectorModuleStaticSections,
} from "./inspector-module-card";

afterEach(cleanup);

function card(unused: boolean, selectionKey = "a") {
  return (
    <InspectorModuleStaticSections selectionKey={selectionKey}>
      <InspectorModuleCard
        title="Effects"
        icon={null}
        expanded
        onToggle={() => {}}
        unused={unused}
      >
        <input aria-label="Shadow" />
      </InspectorModuleCard>
    </InspectorModuleStaticSections>
  );
}
const toggle = () => screen.queryByRole("button", { name: "Effects" });
const field = () => screen.queryByLabelText("Shadow");

describe("a style section where nothing is set", () => {
  it("is one line until the author opens it, and can be closed again", () => {
    render(card(true));
    expect(field()).toBeNull();
    fireEvent.click(toggle()!);
    expect(field()).not.toBeNull();
    expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle()!);
    expect(field()).toBeNull();
  });

  it("keeps the same field while a value is set and cleared in it", () => {
    const { rerender } = render(card(true));
    fireEvent.click(toggle()!);
    const input = field();
    rerender(card(false));
    expect(toggle()).toBeNull();
    expect(field()).toBe(input);
    rerender(card(true));
    expect(field()).toBe(input);
  });

  it("opens when a value arrives, and folds for the next selection", () => {
    const { rerender } = render(card(true));
    rerender(card(false));
    expect(field()).not.toBeNull();
    rerender(card(true, "b"));
    expect(field()).toBeNull();
    rerender(card(false, "c"));
    expect(field()).not.toBeNull();
  });
});

describe("which sections count as not set", () => {
  const shared = {
    expanded: true,
    onToggle: vi.fn(),
    disabled: false,
    onPreview: vi.fn(),
    onCommit: vi.fn(),
  };
  const px = (value: number) => ({ unit: "px" as const, value });
  const border = (top: number, corner: number) => (
    <BorderRadiusInspectorModule
      {...shared}
      borderWidth={{
        all: px(0),
        top: px(top),
        bottom: px(0),
        left: px(0),
        right: px(0),
      }}
      radius={{
        all: px(0),
        topLeft: px(0),
        topRight: px(0),
        bottomLeft: px(0),
        bottomRight: px(corner),
      }}
      borderStyle="solid"
      borderColor=""
      palette={[]}
      onBorderWidthPreview={vi.fn()}
      onBorderWidthCommit={vi.fn()}
      onBorderStyleChange={vi.fn()}
      onBorderColorPreview={vi.fn()}
      onBorderColorCommit={vi.fn()}
      onBorderColorClear={vi.fn()}
      onRadiusPreview={vi.fn()}
      onRadiusCommit={vi.fn()}
    />
  );
  it.each([
    [
      "Position",
      "static",
      true,
      <PositionInspectorModule {...shared} computed={{ position: "static" }} />,
    ],
    [
      "Position",
      "sticky",
      false,
      <PositionInspectorModule {...shared} computed={{ position: "sticky" }} />,
    ],
    [
      "Effects",
      "no shadow",
      true,
      <EffectsInspectorModule {...shared} computed={{}} className="p-2" />,
    ],
    [
      "Effects",
      "a shadow",
      false,
      <EffectsInspectorModule
        {...shared}
        computed={{}}
        className="shadow-md"
      />,
    ],
    [
      "Interaction",
      "nothing",
      true,
      <InteractionInspectorModule {...shared} computed={{}} className="" />,
    ],
    [
      "Interaction",
      "a transition",
      false,
      <InteractionInspectorModule
        {...shared}
        computed={{}}
        className="transition-colors"
      />,
    ],
    [
      "Interaction",
      "a cursor",
      false,
      <InteractionInspectorModule
        {...shared}
        computed={{}}
        className="cursor-pointer"
      />,
    ],
    [
      "Appearance",
      "defaults",
      true,
      <AppearanceInspectorModule
        {...shared}
        computed={{ opacity: "1", overflow: "visible" }}
      />,
    ],
    [
      "Appearance",
      "opacity",
      false,
      <AppearanceInspectorModule {...shared} computed={{ opacity: "0.5" }} />,
    ],
    [
      "Appearance",
      "overflow",
      false,
      <AppearanceInspectorModule
        {...shared}
        computed={{ overflow: "hidden" }}
      />,
    ],
    ["Border & Radius", "none", true, border(0, 0)],
    ["Border & Radius", "one side", false, border(1, 0)],
    ["Border & Radius", "one corner", false, border(0, 4)],
  ])("%s with %s: %s", (title, _what, folded, module) => {
    render(
      <InspectorModuleStaticSections selectionKey="a">
        {module}
      </InspectorModuleStaticSections>,
    );
    expect(screen.queryByRole("button", { name: title }) !== null).toBe(folded);
  });
});
