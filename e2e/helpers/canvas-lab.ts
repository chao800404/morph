import { expect, test, type Page } from "@playwright/test";
import { previewFrame } from "../helpers";

// Identical plain CSS, including native viewport units, in both Theme formats.
const css = `
html, body { margin: 0; padding: 0; }
#lab { background: white; color: black; }
#lab * { box-sizing: border-box; }
#lab section { height:100vh; scroll-snap-align:start; padding:48px; }
#lab header { position:sticky; top:0; height:32px; background:#ccc; }
#lab canvas { position:fixed; inset:0; width:100%; height:100vh; pointer-events:none; }
#lab button { position:fixed; bottom:12px; right:12px; }
#lab aside { display:none; }
#lab output { display:inline-block; }
#lab main { min-width:0; }
#lab[data-layout=split] main { flex:0 0 50%; }
/* The Start fixture also has its own shell. Inner scenes cover it. */
html:has(#lab[data-layout]),body:has(#lab[data-layout]) { overflow:hidden; }
#lab[data-layout] { position:fixed; inset:0; display:flex; height:100vh; }
#lab[data-layout] main { flex:1; height:100vh; overflow-y:auto; }
#lab[data-layout=split] aside { display:block; width:50%; height:100vh; overflow-y:auto; }
#lab[data-layout=snap] main { scroll-snap-type:y mandatory; }
#lab[data-layout=classic] main { scrollbar-gutter:stable; }
`;
const content = `<div id="lab"><main>
<header>Sticky <output>0</output></header>
<section><h1>Scene one</h1><input aria-label="Lab draft" /></section>
<section id="second">Scene two</section>
<section id="third">Scene three</section>
<canvas width="32" height="32"></canvas><button type="button">Fixed</button>
</main><aside><section>Right one</section><section>Right two</section></aside></div>`;
export const astroLab = {
  path: "src/pages/canvas-lab.astro",
  content: `<!doctype html><html><head><style is:global>${css}</style></head><body>${content}</body></html>`,
};
export const startLab = {
  path: "src/routes/canvas-lab.tsx",
  content: `import {createFileRoute} from '@tanstack/react-router';
 export const Route=createFileRoute('/canvas-lab')({component:Lab});
 function Lab(){return <><style>{${JSON.stringify(css)}}</style>${content}</>}`,
};
export async function checkCanvasLab(page: Page) {
  const frame = previewFrame(page);
  const lab = frame.locator("#lab");
  const outer = page.locator("[data-viewport-mode]");
  await expect(lab).toBeVisible({ timeout: 90000 });
  await expect(outer).toBeVisible({ timeout: 45000 });
  const draft = lab.locator("input");
  const started = await draft.evaluate((input: HTMLInputElement) => {
    input.value = "keep across mode changes";
    return performance.timeOrigin;
  });
  // Observe the actual scroll surface, including inner scroll containers.
  // Animate a visible readout on the next paint and grow the page on demand.
  await lab.evaluate((el) => {
    const main = el.querySelector("main")!;
    const display = el.querySelector("output")!;
    const render = () =>
      requestAnimationFrame(() => {
        const y = el.hasAttribute("data-layout")
          ? main.scrollTop
          : window.scrollY;
        display.value = String(Math.round(y));
        display.style.transform = "translateX(" + y / 10 + "px)";
        if (y > 80 && !main.querySelector("[data-lazy]")) {
          const lazy = document.createElement("section");
          lazy.dataset.lazy = "loaded";
          lazy.textContent = "Lazy scene";
          main.appendChild(lazy);
        }
      });
    window.addEventListener("scroll", render, { passive: true });
    main.addEventListener("scroll", render, { passive: true });
    const gl = el.querySelector("canvas")!.getContext("webgl2");
    if (gl) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    el.setAttribute("data-webgl", gl ? "rendered" : "unavailable");
  });
  test.info().annotations.push({
    type: "Canvas WebGL context",
    description: (await lab.getAttribute("data-webgl")) ?? "unknown",
  });
  // Keep only geometry. The frame and measurements, not message payloads,
  // are the independent reference for the expected positions.
  const telemetry = await frame.owner().evaluateHandle((iframe) => {
    const state = { generation: -1, root: "", y: -1, pin: -1 };
    window.addEventListener("message", (event) => {
      if (event.source !== (iframe as HTMLIFrameElement).contentWindow) return;
      const m = event.data;
      if (m?.type === "morph:storefront-preview-scroll-metrics") {
        state.generation = m.rootGeneration;
        state.root = m.root;
        state.y = m.y;
      }
      if (m?.type === "morph:storefront-preview-pin-sample" && m.hit)
        state.pin = m.documentY;
    });
    return state;
  });
  const sample = () =>
    lab.evaluate((el) => {
      const pane = el.querySelector("main")!;
      const rect = (selector: string) =>
        el.querySelector(selector)!.getBoundingClientRect();
      const root = el.hasAttribute("data-layout")
        ? pane
        : document.scrollingElement!;
      const button = rect("button");
      const hit = document.elementFromPoint(
        button.left + button.width / 2,
        button.top + button.height / 2,
      );
      const canvas = el.querySelector("canvas")!;
      return {
        hit: hit === el.querySelector("button"),
        pixels: canvas.width * canvas.height,
        gutter:
          root.clientWidth - (root === pane ? pane.offsetWidth : innerWidth),
        y: root.scrollTop,
        animation: Number(el.querySelector("output")!.value),
        range: root.scrollHeight - innerHeight,
        height: innerHeight,
        hero: rect("section").height,
        sticky: rect("header").top,
        fixed: innerHeight - rect("button").bottom,
        canvas: rect("canvas").height,
        top: rect("canvas").top,
        width: innerWidth,
      };
    });
  for (const mode of ["Device", "Canvas"] as const) {
    await test.step(mode, async () => {
      if (
        (await outer.getAttribute("data-viewport-mode")) !== mode.toLowerCase()
      ) {
        const sizeMenu = page.getByRole("button", { name: /^Preview size/ });
        await sizeMenu.click();
        await page.getByRole("button", { name: mode, exact: true }).click();
        await sizeMenu.click();
      }
      await expect(outer).toHaveAttribute(
        "data-viewport-mode",
        mode.toLowerCase(),
      );
      await expect(draft).toHaveValue("keep across mode changes");
      expect(await draft.evaluate(() => performance.timeOrigin)).toBe(started);
      for (const layout of ["window", "inner", "classic", "snap", "split"]) {
        await test.step(layout, async () => {
          await lab.evaluate((el, layout) => {
            const pane = el.querySelector("main")!;
            pane.querySelector("[data-lazy]")?.remove();
            pane.removeAttribute("data-morph-scroll-root");
            if (layout === "window") el.removeAttribute("data-layout");
            else el.setAttribute("data-layout", layout);
            window.scrollTo(0, 0);
            pane.scrollTop = 0;
          }, layout);
          if (layout === "split") {
            if (mode === "Canvas")
              await expect(
                page.getByRole("button", { name: /Scroll cannot follow/ }),
              ).toBeVisible();
            await lab
              .locator("main")
              .evaluate((el) => el.setAttribute("data-morph-scroll-root", ""));
            await expect(
              page.getByRole("button", { name: /Scroll cannot follow/ }),
            ).toBeHidden();
          }
          const initial = await sample();
          expect(initial.pixels).toBeGreaterThan(0);
          expect(initial.hit).toBe(true);
          if (layout === "classic")
            test
              .info()
              .annotations.push({
                type: mode + " scrollbar width",
                description: String(-initial.gutter),
              });
          expect(initial.hero).toBe(initial.height);
          expect(initial.canvas).toBe(initial.height);
          expect(initial.range).toBeGreaterThan(initial.height);
          if (layout === "window" || layout === "inner") {
            const point = await frame.owner().evaluate((iframe) => {
              const r = iframe.getBoundingClientRect();
              const x = Math.round(
                (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2,
              );
              const y = Math.round(
                (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2,
              );
              if (document.elementFromPoint(x, y) !== iframe)
                throw new Error("Preview center is covered");
              return { x, y };
            });
            await page.mouse.move(point.x, point.y);
            // An outer intent and native input issued back-to-back. Only the
            // final measured position is asserted, not their delivery order.
            if (layout === "inner") {
              await outer.evaluate((node) =>
                node.dispatchEvent(
                  new WheelEvent("wheel", {
                    deltaY: 32,
                    bubbles: true,
                    cancelable: true,
                  }),
                ),
              );
            }
            await page.mouse.wheel(0, 240);
          } else {
            await lab.evaluate(
              (el, y) => el.querySelector("main")!.scrollTo(0, y),
              layout === "snap" ? initial.height + 65 : 240,
            );
          }
          await expect
            .poll(async () => (await sample()).y)
            .toBeGreaterThan(100);
          await expect(lab.locator("[data-lazy]")).toHaveCount(1);
          await expect
            .poll(async () => (await sample()).range - initial.range)
            .toBeGreaterThanOrEqual(initial.height - 1);
          await expect
            .poll(async () => telemetry.evaluate((state) => state.root))
            .toBe(layout === "window" ? "window" : "element");
          if (layout === "snap") {
            await expect
              .poll(async () =>
                Math.abs((await sample()).y - (initial.height + 32)),
              )
              .toBeLessThanOrEqual(2);
          }
          let last = "";
          await expect
            .poll(async () => {
              const measured = await sample();
              const bounds = await frame.owner().boundingBox();
              if (!bounds) return Infinity;
              const zoom = bounds.width / measured.width;
              const mirror = await outer.evaluate((el) => ({
                y: el.scrollTop,
                range: el.scrollHeight - el.clientHeight,
              }));
              const factor = mode === "Canvas" ? zoom : 0;
              last = JSON.stringify({ mode, layout, measured, mirror, zoom });
              return Math.max(
                Math.abs(measured.animation - measured.y),
                Math.abs(mirror.y - measured.y * factor),
                Math.abs(mirror.range - measured.range * factor),
                Math.abs(measured.sticky),
                Math.abs(measured.fixed - 12),
                Math.abs(measured.top),
                Math.abs(measured.canvas - measured.height),
              );
            })
            .toBeLessThanOrEqual(2)
            .catch((error: unknown) => {
              console.info("[canvas-lab]", last);
              throw error;
            });
          if (layout === "inner") {
            await test.step("comment coordinates are sampled inside the active root", async () => {
              await page
                .getByRole("button", {
                  name: "Enable comment mode",
                  exact: true,
                })
                .click();
              const pin = page.getByRole("button", {
                name: "Click to place comment pin",
              });
              await expect(pin).toBeVisible();
              const box = await pin.boundingBox();
              if (!box) throw new Error("Missing comment overlay");
              const y = Math.round(box.y + Math.min(box.height, 360) / 2);
              const expected = await lab.evaluate((el) => {
                const pane = el.querySelector("main")!;
                return {
                  height: innerHeight,
                  offset: pane.scrollTop - pane.getBoundingClientRect().top,
                };
              });
              await telemetry.evaluate((state) => {
                state.pin = -1;
              });
              await page.mouse.click(box.x + box.width / 2, y);
              await expect
                .poll(async () =>
                  Math.abs(
                    (await telemetry.evaluate((state) => state.pin)) -
                      (expected.offset +
                        ((y - box.y) * expected.height) / box.height),
                  ),
                )
                .toBeLessThanOrEqual(2);
              await page
                .getByRole("button", {
                  name: "Disable comment mode",
                  exact: true,
                })
                .click();
            });
          }
          if (layout === "split") {
            const before = await telemetry.evaluate(
              (state) => state.generation,
            );
            const left = (await sample()).y;
            await lab.evaluate((el) => {
              el.querySelector("main")!.removeAttribute(
                "data-morph-scroll-root",
              );
              const right = el.querySelector("aside")!;
              right.setAttribute("data-morph-scroll-root", "");
              right.scrollTop = 117;
            });
            await expect
              .poll(() => telemetry.evaluate((state) => state.generation))
              .toBeGreaterThan(before);
            await expect
              .poll(() => telemetry.evaluate((state) => state.y))
              .toBe(117);
            expect((await sample()).y).toBe(left);
            await lab
              .locator("aside")
              .evaluate((node) =>
                node.removeAttribute("data-morph-scroll-root"),
              );
            await expect
              .poll(() => telemetry.evaluate((state) => state.root))
              .toBe("unavailable");
          }
        });
      }
    });
  }
  await telemetry.dispose();
  await test.step("Code and Design return to the same preview", async () => {
    await page.getByRole("button", { name: "Code", exact: true }).click();
    await expect(frame.owner()).toBeHidden();
    await page.getByRole("button", { name: "Design", exact: true }).click();
    await expect(lab).toBeVisible();
    expect(await draft.evaluate(() => performance.timeOrigin)).toBe(started);
    await expect(draft).toHaveValue("keep across mode changes");
  });
}
