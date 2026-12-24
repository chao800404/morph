import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IsolatedPreviewFrame } from "./isolated-preview-frame";

const frame = (build: string) => (
  <IsolatedPreviewFrame
    key={build}
    src={`about:blank#${build}`}
    title="Site build preview"
    sandbox="allow-scripts"
    kind="isolated"
  />
);

describe("IsolatedPreviewFrame", () => {
  it("says the preview is starting until its page is there", () => {
    const { rerender } = render(frame("one"));
    expect(screen.getByText(/Starting the preview/)).toBeTruthy();
    fireEvent.load(screen.getByTitle("Site build preview"));
    expect(screen.queryByText(/Starting the preview/)).toBeNull();
    rerender(frame("two"));
    expect(screen.getByText(/Starting the preview/)).toBeTruthy();
  });

  it("keeps the frame's own restrictions", () => {
    render(frame("one"));
    const element = screen.getByTitle("Site build preview");
    expect(element.getAttribute("sandbox")).toBe("allow-scripts");
    expect(element.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(element.getAttribute("data-build-preview")).toBe("isolated");
  });
});
