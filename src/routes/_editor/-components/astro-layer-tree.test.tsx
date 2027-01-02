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
    nodeId: expect.stringMatching(/:1$/),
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
    screen
      .getByRole("button", { name: "Select layer H1" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});
it("scopes collapsed branches to a page and preserves them across insertions", () => {
  const root = document.createElement("main");
  root.innerHTML =
    '<section data-morph-loc="x"><p data-morph-loc="y"></p></section>';
  const tree = () => (
    <AstroLayerTree nodes={astroLayers(root)} select={vi.fn()} />
  );
  const view = render(tree());
  fireEvent.click(screen.getByLabelText("Collapse Section"));
  root.insertAdjacentHTML("afterbegin", '<i data-morph-loc="z"></i>');
  view.rerender(tree());
  expect(screen.queryByText("P")).toBeNull();
  history.pushState(null, "", "/other");
  view.rerender(tree());
  expect(screen.getByText("P")).toBeTruthy();
  history.back();
});
it("requests children only on demand, announces sibling overflow and labels controls", () => {
  const root = document.createElement("main");
  root.innerHTML = '<section data-morph-loc="s"></section>';
  const onBranch = vi.fn();
  const nodes = astroLayers(root).map((n) => ({
    ...n,
    branch: {
      revision: "r",
      open: false,
      children: true,
      more: 200,
      next: "next",
    },
  }));
  render(<AstroLayerTree nodes={nodes} select={vi.fn()} onBranch={onBranch} />);
  const toggle = screen.getByTitle("Expand Section");
  fireEvent.click(toggle);
  expect(onBranch).toHaveBeenCalledWith(nodes[0], "expand");
  fireEvent.click(screen.getByText("Show 200 more"));
  expect(onBranch).toHaveBeenCalledWith(nodes[0], "more");
});
it("does not shadow the Canvas toolbar control with a canvas layer", () => {
  const root = document.createElement("main");
  root.innerHTML = '<canvas data-morph-loc="src/Home.astro:1:1"></canvas>';
  render(
    <>
      <button type="button">Canvas</button>
      <AstroLayerTree nodes={astroLayers(root)} select={vi.fn()} />
    </>,
  );
  expect(screen.getAllByRole("button", { name: "Canvas" })).toHaveLength(1);
  expect(
    screen.getByRole("button", { name: "Select layer Canvas" }),
  ).toBeTruthy();
});
