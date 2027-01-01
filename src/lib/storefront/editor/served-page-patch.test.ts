// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { planServedPagePatch } from "./served-page-patch";

const page = (body: string, root = "") =>
  new DOMParser().parseFromString(
    `<!doctype html><html${root}><head><title>T</title></head><body>${body}</body></html>`,
    "text/html",
  );

/** The live page after the write; null when it has to be loaded again. */
function patched(
  before: string,
  after: string,
  change: (live: Document) => void = () => {},
) {
  const live = page(before);
  change(live);
  const plan = planServedPagePatch(page(before), page(after), live);
  plan?.();
  return plan && live;
}

describe("planServedPagePatch", () => {
  it("changes a text in place, in the node the page already has", () => {
    const live = page("<h1>Old</h1><p>Same</p>");
    const text = live.querySelector("h1")!.firstChild!;
    planServedPagePatch(
      page("<h1>Old</h1><p>Same</p>"),
      page("<h1>New</h1><p>Same</p>"),
      live,
    )!();
    expect(text.nodeValue).toBe("New");
    expect(text.isConnected).toBe(true);
  });

  it("keeps what the site's scripts did to the page", () => {
    const live = patched(
      '<div class="box a">Old</div><p>Same</p>',
      '<div class="box b">New</div><p>Same</p>',
      (page) => {
        page.documentElement.className = "dark";
        page.querySelector("div")!.classList.add("open");
        page.body.insertBefore(
          page.createElement("aside"),
          page.body.firstChild,
        );
        page.querySelector("p")!.textContent = "Typed by a script";
      },
    )!;
    expect(live.documentElement.className).toBe("dark");
    expect(live.querySelector("div")!.className).toBe("box open b");
    expect(live.querySelector("div")!.textContent).toBe("New");
    expect(live.querySelector("aside")).not.toBeNull();
    expect(live.querySelector("p")!.textContent).toBe("Typed by a script");
  });

  it("changes a picture and a link", () => {
    const live = patched(
      '<img src="/a.png" alt="A"><a href="/x" target="_blank">Go</a>',
      '<img src="/b.png" alt="A"><a href="/y">Go</a>',
    )!;
    expect(live.querySelector("img")!.getAttribute("src")).toBe("/b.png");
    expect(live.querySelector("a")!.outerHTML).toBe('<a href="/y">Go</a>');
  });

  it("adds and removes an element, leaving its neighbours as they were", () => {
    const item = (text: string, line: number) =>
      `<!--morph:s2 ${line}--><li data-morph-loc="a:${line}">${text}</li><!--/morph:s2 ${line}-->`;
    const before = `<ul>${item("one", 1)}${item("two", 2)}</ul>`;
    const after = `<ul>${item("one", 1)}${item("new", 2)}${item("two", 3)}</ul>`;
    const live = page(before);
    const two = live.querySelectorAll("li")[1]!;
    planServedPagePatch(page(before), page(after), live)!();
    expect(live.querySelector("ul")!.outerHTML).toBe(after);
    expect(live.querySelectorAll("li")[2]).toBe(two);
    planServedPagePatch(page(after), page(before), live)!();
    expect(live.querySelector("ul")!.outerHTML).toBe(before);
  });

  it("loads the page again for a script that differs or is new", () => {
    expect(
      patched("<script>one()</script>", "<script>two()</script>"),
    ).toBeNull();
    expect(
      patched("<p>A</p>", "<p>A</p><script src='/x.js'></script>"),
    ).toBeNull();
  });

  it("loads the page again when a script rebuilt the changed part", () => {
    expect(
      patched(
        "<section><h2>Old</h2></section>",
        "<section><h2>New</h2></section>",
        (page) => {
          page.querySelector("section")!.innerHTML = "<div>Rebuilt</div>";
        },
      ),
    ).toBeNull();
  });

  it("gives a running component its new props and nothing else", () => {
    const island = (props: string, shown: string, slot = "S") =>
      `<astro-island uid="${shown}" component-url="/c.tsx" client="load" ssr props='${props}'><b>${shown}</b><astro-slot><i>${slot}</i></astro-slot></astro-island>`;
    const live = patched(
      island('{"a":1}', "one"),
      island('{"a":2}', "two", "T"),
      (page) => {
        const running = page.querySelector("astro-island")!;
        running.removeAttribute("ssr");
        running.querySelector("b")!.textContent = "clicked";
      },
    )!;
    const running = live.querySelector("astro-island")!;
    expect(running.getAttribute("props")).toBe('{"a":2}');
    expect(running.hasAttribute("ssr")).toBe(false);
    expect(running.querySelector("b")!.textContent).toBe("clicked");
    expect(running.querySelector("i")!.textContent).toBe("T");
  });

  it("loads the page again for an island of another component", () => {
    const island = (url: string) =>
      `<astro-island component-url="${url}" client="load" props="{}"></astro-island>`;
    expect(patched(island("/a.tsx"), island("/b.tsx"))).toBeNull();
  });
});
