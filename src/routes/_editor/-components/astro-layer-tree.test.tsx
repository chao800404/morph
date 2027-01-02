import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { expect, it, vi, afterEach } from "vitest";
import { astroLayers } from "@/lib/storefront/editor/astro-layers";
import { AstroLayerTree } from "./astro-layer-tree";
afterEach(cleanup);
it("switches copies and expands to reveal a canvas selection", () => {
  const root = document.createElement("main");
  root.innerHTML =
    '<section data-morph-loc="src/Home.astro:1:1"><h1 data-morph-loc="src/Home.astro:2:1"></h1></section>'.repeat(
      2,
    );
  const select = vi.fn();
  const view = render(
    <AstroLayerTree nodes={astroLayers(root)} select={select} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Next Section" }));
  expect(select).toHaveBeenCalledWith({
    sectionId: "source:astro-tree",
    nodeId: "astro.0:1",
  });
  fireEvent.click(screen.getByRole("button", { name: "Collapse Section" }));
  expect(screen.queryByText("H1")).toBeNull();
  view.rerender(
    <AstroLayerTree
      nodes={astroLayers(root, root.querySelectorAll("h1")[1])}
      select={select}
    />,
  );
  expect(
    screen.getByRole("button", { name: "H1" }).getAttribute("aria-pressed"),
  ).toBe("true");
});
