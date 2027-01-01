// @vitest-environment jsdom
import * as React from "react";
import * as ReactDomClient from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  iconChoices,
  iconMarkup,
  isIconDrawing,
  isPlainIcon,
  matchingIconNames,
  packageAddress,
} from "./page-icons";

afterEach(() => document.body.replaceChildren());

const svg = (html: string) => {
  document.body.innerHTML = html;
  return document.querySelector("svg.it")!;
};

describe("iconMarkup", () => {
  it("is the icon as the page paints it, and nothing of the page", () => {
    const markup = iconMarkup(
      svg(
        `<style>.it path { fill: rgb(255, 0, 0) }</style><svg class="it" viewBox="0 0 8 8" data-morph-loc="a" onload="x()"><path d="M0 0h8"/></svg>`,
      ),
    );
    expect(markup).toContain('viewBox="0 0 8 8"');
    expect(markup).toContain('fill="rgb(255, 0, 0)"');
    expect(markup).not.toMatch(/class=|data-morph|onload/);
  });

  it("holds a drawing that stands elsewhere on the page", () => {
    const markup = iconMarkup(
      svg(
        `<svg><symbol id="star" viewBox="0 0 9 9"><path d="M1 1"/></symbol></svg><svg class="it"><use href="#star"/></svg>`,
      ),
    );
    expect(markup).toContain('d="M1 1"');
    expect(markup).toContain('viewBox="0 0 9 9"');
    expect(
      iconMarkup(svg(`<svg class="it"><use href="/a.svg#b"/></svg>`)),
    ).toBe("");
  });
});

/** As the browser lays it out, which jsdom does not. */
const sized = (html: string, width: number, height: number) => {
  const it = svg(html);
  it.getBoundingClientRect = () => ({ width, height }) as DOMRect;
  return it;
};

describe("isIconDrawing", () => {
  const PATH = '<path d="M1 1"/>';
  const box = (size: string, inside = PATH) =>
    `<svg class="it" viewBox="0 0 ${size}">${inside}</svg>`;

  it.each([
    ["small", box("512 512"), 20, 20],
    ["drawn on an icon's grid and shown large", box("24 24"), 200, 200],
    ["not shown now, on an icon's grid", box("24 24"), 0, 0],
    [
      "not shown now, with a small size of its own",
      `<svg class="it" viewBox="0 0 512 512" style="width:16px;height:16px">${PATH}</svg>`,
      0,
      0,
    ],
    ["small, from a file of many", box("512 512", '<use href="/a.svg#b"/>'), 20, 20],
  ])("takes one that is %s for an icon", (_, html, width, height) => {
    expect(isIconDrawing(sized(html, width, height))).toBe(true);
  });

  it.each([
    ["large", box("800 600"), 640, 480],
    ["wide as a logo", box("120 30"), 60, 15],
    ["moving", box("24 24", `<g>${PATH}<animate/></g>`), 24, 24],
    ["moving along a path", box("24 24", "<animateMotion/>"), 24, 24],
    [
      "moving in what it uses",
      `<svg><symbol id="d">${PATH}<animate/></symbol></svg>${box("24 24", '<use href="#d"/>')}`,
      24,
      24,
    ],
    [
      "moving in what it uses by way of another, the old way",
      `<svg><symbol id="d"><use xlink:href="#e"/></symbol><symbol id="e">${PATH}<animate/></symbol></svg>${box("24 24", '<use xlink:href="#d"/>')}`,
      24,
      24,
    ],
    ["holding a photo", box("24 24", '<image href="a.png"/>'), 24, 24],
    ["holding a page", box("24 24", "<foreignObject/>"), 24, 24],
    ["large and not shown now", box("800 800"), 0, 0],
  ])("takes one that is %s for a graphic", (_, html, width, height) => {
    expect(isIconDrawing(sized(html, width, height))).toBe(false);
  });

  it("sees what the styles move in it, not that the whole of it turns", () => {
    const it = sized(box("24 24"), 24, 24);
    const real = window.getComputedStyle.bind(window);
    let moved: Element = it;
    const spy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element) => {
        const style = real(element);
        const read = style.getPropertyValue.bind(style);
        style.getPropertyValue = (name) =>
          name === "animation-name"
            ? element === moved
              ? "spin"
              : "none"
            : read(name);
        return style;
      });
    expect(isIconDrawing(it)).toBe(true);
    moved = it.querySelector("path")!;
    expect(isIconDrawing(it)).toBe(false);
    spy.mockRestore();
  });
});

it("shows a shared piece that is one shape, where it stands", () => {
  const markup = iconMarkup(
    svg(
      `<svg><defs><path id="p" class="a" onclick="x()" d="M1 1"/></defs></svg><svg class="it" viewBox="0 0 8 8"><use href="#p" x="2"/></svg>`,
    ),
  );
  expect(markup).toContain('d="M1 1"');
  expect(markup).toContain("translate(2 0)");
  expect(markup).not.toMatch(/class=|onclick/);
});

it.each([
  "<svg><script>1</script></svg>",
  '<svg><use href="#a"/></svg>',
  '<svg onload="x()"></svg>',
  "<svg><filter/></svg>",
  "<!DOCTYPE svg><svg/>",
  "<img src=x>",
])("takes no more than a drawing: %s", (markup) => {
  expect(isPlainIcon(markup)).toBe(false);
});

it("finds names by their words, the nearest first", () => {
  const names = ["IconHeartbeat", "IconHeart", "IconX", "createIcon"];
  expect(matchingIconNames(names, "heart")).toEqual([
    "IconHeart",
    "IconHeartbeat",
  ]);
  expect(matchingIconNames(names, "")).toHaveLength(3);
});

it("finds where the page has a package from", () => {
  const module = `import { IconX } from "/base/node_modules/.vite/deps/@tabler_icons-react.js?v=1";
import x from "/src/a.ts";`;
  expect(packageAddress(module, "@tabler/icons-react")).toBe(
    "/base/node_modules/.vite/deps/@tabler_icons-react.js?v=1",
  );
  expect(packageAddress(module, "lucide-react")).toBeNull();
});

describe("iconChoices", () => {
  const heart = () => (
    <svg>
      <path d="M1" />
    </svg>
  );
  const opened = vi.fn();
  const pack = {
    IconHeart: React.forwardRef(heart),
    HeartIcon: heart,
    IconHeartOff: () => {
      const label = React.useMemo(() => "M2", []);
      return (
        <svg>
          <path d={label} />
        </svg>
      );
    },
    HeartBreaks: () => {
      throw new Error("needs something around it");
    },
    HeartDialog: () => {
      opened();
      return <svg />;
    },
    HeartButton: () => <button>heart</button>,
    heartOf: () => "x",
  };
  const page = {
    read: async (address: string) =>
      /^(?:\/docs)?\/src\/a\.tsx$/.test(address)
        ? `import { IconHeart } from "/node_modules/.vite/deps/some-icons.js?v=3"`
        : "",
    load: async (address: string) =>
      address.includes("some-icons")
        ? pack
        : address.includes("react-dom_client")
          ? { default: ReactDomClient }
          : { default: React },
  };

  it("are the package's drawings, each once", async () => {
    const found = await iconChoices(
      {
        file: "src/a.tsx",
        module: "some-icons",
        name: "IconHeart",
        query: "heart",
        base: "/docs/",
      },
      page,
    );
    // One drawing has two names, and the others are not made as this one is.
    expect(found?.map(({ name }) => name)).toEqual(["HeartIcon"]);
    expect(opened).not.toHaveBeenCalled();
    expect(found![0]!.markup).toContain('d="M1"');
  });

  it("are not known for a package the file has not from there", async () => {
    expect(
      await iconChoices(
        { file: "src/a.tsx", module: "other", name: "IconHeart", query: "" },
        page,
      ),
    ).toBeNull();
  });
});
