// @vitest-environment node
import { parse } from "@babel/parser";
import { describe, expect, it, vi } from "vitest";
import {
  themePreviewBridgeEntrySource,
  THEME_PREVIEW_BRIDGE_PATH,
} from "./theme-preview-bridge-entry";
import { GENERATED_PREVIEW_BRIDGE_SOURCES } from "./preview-bridge-sources.generated";
import { THEME_PREVIEW_HMR_FAILED_EVENT } from "./theme-preview-dev-server";
import { themePreviewContentModuleSource } from "./theme-preview-content";
import { selectionFieldRefusal } from "@/lib/storefront/editor/preview-dom";
import { parsePreviewToEditorEnvelope } from "@/lib/storefront/editor/preview-protocol";

// Node has no `CSS.escape`, which the section selector the refusal rule
// builds reads; the ids here need no escaping.
if (typeof globalThis.CSS?.escape !== "function") {
  (globalThis as { CSS?: unknown }).CSS = { escape: (value: string) => value };
}

const BRIDGE = themePreviewBridgeEntrySource();

describe("the script a Live Preview page runs for the editor", () => {
  it("answers liveness probes from the editor", () => {
    expect(BRIDGE).toContain('"morph:storefront-preview-ping"');
    expect(BRIDGE).toContain('"morph:storefront-preview-pong"');
    expect(BRIDGE).toContain("previewPong(message.heartbeatId)");
  });

  it("counts selection moves so its answer is not read as the oldest one", () => {
    // Enabling the tool is itself a request, so an answer carrying no count is
    // older than it and discarded. Together with the style revision this is
    // why clicking the canvas selected nothing in the real preview.
    expect(BRIDGE).toContain("selectionRevision += 1");
    expect(BRIDGE).toContain("selectionRevision,");
    expect(BRIDGE).toContain("Math.max(\n          selectionRevision,");
  });

  it("stamps the revision every answer it sends is measured against", () => {
    // The editor discards any answer that is not for the revision it last
    // asked about. Without this the page reported revision zero forever, so
    // every selection made on the canvas was dropped as stale and clicking
    // selected nothing at all.
    expect(BRIDGE).toContain(
      "document.documentElement.dataset.storefrontStyleRevision",
    );
    expect(BRIDGE).toContain(
      "String(\n        message.styleRevision,\n      )",
    );
  });

  it("reports structure after React commits the real preview DOM", () => {
    // The bridge is a sibling module script, so load/ready can run before
    // React's first commit and truthfully report an empty tree. DOM commits
    // must schedule a fresh, coalesced snapshot for deep canvas selection.
    expect(BRIDGE).toContain("const structureObserver = new MutationObserver");
    expect(BRIDGE).toContain("scheduleStructureReport();");
    expect(BRIDGE).toContain("childList: true");
    expect(BRIDGE).toContain("structureReportFrame !== null");
    expect(BRIDGE).not.toContain(
      'attributeFilter: [\n      "data-storefront-editor-selected"',
    );
  });

  it("marks the mounted route so a page row can select the page root", () => {
    expect(BRIDGE).toContain('"data-morph-route-path"');
    expect(BRIDGE).toContain('message.routePath ?? "/"');
  });

  it("says on the document which tool the pointer is", () => {
    // The editor's cursors are CSS reacting to these, and the browser tests
    // wait on the first one to know the tool actually reached the preview.
    // Both were implemented only in the renderer the editor no longer loads.
    expect(BRIDGE).toContain('"data-storefront-editor-selection-enabled"');
    expect(BRIDGE).toContain('"data-storefront-editor-pan-enabled"');
  });

  it("carries the editor's own cursors and empty-line layout", () => {
    // Without the stylesheet nothing shows a section is selectable, and an
    // empty text line collapses to no height, which is a line the author can
    // see and cannot click into.
    expect(BRIDGE).toContain("cursor: pointer !important");
    expect(BRIDGE).toContain("cursor: grab !important");
    expect(BRIDGE).toContain("data-storefront-editor-empty-text-line");
  });

  it("forwards the wheel, because the editor cannot see it", () => {
    // The preview fills the canvas. Once the pointer is over it the editor
    // receives no wheel events of its own, so scrolling the storefront and
    // Ctrl-zooming the canvas both depend on this being here — and it was
    // implemented only in the renderer the editor no longer uses, which is
    // how it went missing without a single test failing.
    expect(BRIDGE).toContain('"morph:storefront-preview-wheel"');
    expect(BRIDGE).toContain("ctrlKey: event.ctrlKey");
  });

  it("takes the wheel event rather than letting the browser zoom the page", () => {
    // A wheel listener on window is passive by default and a passive listener
    // cannot preventDefault, which would leave the browser zooming the preview
    // document underneath a canvas that is trying to scale it.
    const listener = BRIDGE.slice(BRIDGE.indexOf('"wheel"'));
    expect(listener).toContain("event.preventDefault()");
    expect(listener).toContain("{ passive: false }");
  });

  it("is something a Theme workspace can actually load", () => {
    expect(() =>
      parse(BRIDGE, { sourceType: "module", plugins: ["typescript"] }),
    ).not.toThrow();
    expect(THEME_PREVIEW_BRIDGE_PATH).toMatch(/^src\/morph\/.+\.ts$/);
  });

  it("says nothing when no editor is behind the page", () => {
    // Someone following a preview URL directly gets a working storefront, not
    // messages fired at whatever happens to be hosting them.
    // Read from the URL the document was loaded with (see
    // documentPreviewRuntimeChannel), which has no channel in that case.
    expect(BRIDGE).toContain(
      "const channel = documentPreviewRuntimeChannel();",
    );
    expect(BRIDGE.match(/if \(!channel\) return;/g)?.length).toBeGreaterThan(1);
  });

  it("leaves clicks to the Theme until the editor asks for them", () => {
    // Interact mode is the default, so a preview being watched behaves like
    // the real storefront: links follow, menus open, carousels advance.
    expect(BRIDGE).toContain("let selectionEnabled = false;");
    expect(BRIDGE).toContain("if (!selectionEnabled) return;");
  });

  it("takes the click away from the Theme once it does", () => {
    // Capture and stop, so a Theme's own link or handler cannot make an
    // element unselectable.
    expect(BRIDGE).toContain("event.preventDefault();");
    expect(BRIDGE).toContain("event.stopPropagation();");
    expect(BRIDGE).toContain("{ capture: true }");
  });

  it("decides nothing about trust for itself", () => {
    // Origin, source, session and schema all stay with the protocol module
    // the editor was tested against.
    expect(BRIDGE).toContain("parseEditorToPreviewWindowEvent(event)");
    expect(BRIDGE).toContain("postPreviewToEditorMessage(");
    expect(BRIDGE).not.toContain("event.origin");
    expect(BRIDGE).not.toContain("window.parent.postMessage");
  });
});

describe("the protocol copied in beside it", () => {
  it("carries every module the bridge imports", () => {
    const copied = new Set(
      GENERATED_PREVIEW_BRIDGE_SOURCES.map((module) =>
        module.path.replace("src/morph/preview/", "").replace(/\.ts$/, ""),
      ),
    );
    for (const source of [...BRIDGE.matchAll(/from "\.\/preview\/([^"]+)"/g)]) {
      expect(copied).toContain(source[1]);
    }
    expect(copied.size).toBe(1);
    expect(copied).toContain("preview-runtime");
  });

  it("has nothing left pointing back at Morph", () => {
    // The container holds no Morph code, so an import that survived the copy
    // would only fail once a customer opened their preview.
    for (const module of GENERATED_PREVIEW_BRIDGE_SOURCES) {
      const specifiers = [...module.content.matchAll(/from "([^"]+)"/g)].map(
        (match) => match[1],
      );
      for (const specifier of specifiers) {
        expect(
          specifier.startsWith("@/"),
          `${module.path} -> ${specifier}`,
        ).toBe(false);
        if (specifier.startsWith("./")) {
          expect(
            GENERATED_PREVIEW_BRIDGE_SOURCES.some(
              (other) =>
                other.path === `src/morph/preview/${specifier.slice(2)}.ts`,
            ),
            `${module.path} -> ${specifier}`,
          ).toBe(true);
        }
      }
    }
  });
});

describe("reporting how tall the preview is", () => {
  it("measures the Theme's own mount, because there is no Morph wrapper", () => {
    expect(BRIDGE).toContain("startPreviewHeightReporter({");
    expect(BRIDGE).toContain(
      'document.getElementById("root") ?? document.body',
    );
  });

  it("uses the same reporter the compatibility renderer does", () => {
    // Waiting for the height to hold still, waiting for fonts and images,
    // resolving the root per measurement: none of it is obvious, and a second
    // implementation would get a different one of them wrong.
    expect(BRIDGE).toContain('from "./preview/preview-runtime"');
    expect(BRIDGE).toContain("startPreviewHeightReporter");
  });
});

describe("applying document changes to the real React preview", () => {
  it("updates the preview content cache and hides the rendered section", () => {
    expect(BRIDGE).toContain('from "./preview-content"');
    const update = BRIDGE.slice(
      BRIDGE.indexOf('"morph:storefront-preview-update-section-props"'),
    );
    expect(update).toContain("updatePreviewContent(");
    expect(update).toContain("refreshPreviewContent();");
    expect(update).toContain(
      'section.toggleAttribute("hidden", !message.enabled)',
    );
  });

  it("reloads content the preview's server confirmed, through the same refresh", () => {
    const start = BRIDGE.indexOf(
      'message?.type === "morph:storefront-preview-refresh-content"',
    );
    expect(start).toBeGreaterThan(-1);
    const handler = BRIDGE.slice(
      start,
      BRIDGE.indexOf(
        'message?.type === "morph:storefront-preview-update-section-props"',
      ),
    );
    expect(handler).toContain("refreshPreviewContent();");
    // It carries no content and changes none: the page reads what the
    // server now holds, never a value from the message.
    expect(handler).not.toContain("updatePreviewContent(");
  });

  it("hides a hidden section's display: contents wrapper without the Theme's help", () => {
    // The wrapper's inline display: contents beats the browser's [hidden]
    // rule; only Tailwind's preflight used to override it. The rule has to
    // be in the editor's own stylesheet. A browser checks the cascade in
    // e2e/layout-section-visibility.spec.ts.
    expect(BRIDGE).toMatch(
      /\[data-storefront-section-id\]\[hidden\] \{\s*display: none !important;\s*\}/,
    );
  });

  it("refreshes hydrated route content once per frame, then reports the new DOM", async () => {
    const source = BRIDGE.slice(
      BRIDGE.indexOf("let contentRefreshScheduled = false;"),
      BRIDGE.indexOf("// Off until the editor asks"),
    );
    const frames: (() => void)[] = [];
    let finish!: () => void;
    const invalidate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const restore = vi.fn();
    const restoreTarget = vi.fn();
    const report = vi.fn();
    const draw = vi.fn();
    const refresh = new Function(
      "window",
      "requestAnimationFrame",
      "restoreSelectedSection",
      "restoreSelectedTarget",
      "selectionEnabled",
      "lastRestoreTarget",
      "selectedSectionId",
      "reportStructure",
      "drawOverlays",
      source + "; return refreshPreviewContent;",
    )(
      { __morphPreviewRouter: { invalidate } },
      (callback: () => void) => frames.push(callback),
      restore,
      restoreTarget,
      false,
      null,
      null,
      report,
      draw,
    );
    refresh();
    refresh();
    expect(frames).toHaveLength(1);
    frames.shift()!();
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ sync: true });
    expect(report).not.toHaveBeenCalled();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(restore).toHaveBeenCalledOnce();
    expect(restoreTarget).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledOnce();
    expect(draw).toHaveBeenCalledOnce();
    refresh();
    expect(frames).toHaveLength(1);
  });

  it("holds the page's scroll across each content refresh, released before the new DOM is reported", async () => {
    // A router's scroll restoration may scroll to the top when the same
    // location re-renders. The viewport frame puts the position back.
    const source = BRIDGE.slice(
      BRIDGE.indexOf("let contentRefreshScheduled = false;"),
      BRIDGE.indexOf("// Off until the editor asks"),
    );
    const frames: (() => void)[] = [];
    const order: string[] = [];
    const finishes: (() => void)[] = [];
    const fails: (() => void)[] = [];
    const invalidate = vi.fn(() => {
      order.push("invalidate");
      return new Promise<void>((resolve, reject) => {
        finishes.push(resolve);
        fails.push(() => reject(new Error("render failed")));
      });
    });
    const viewportHoldScroll = vi.fn(() => {
      order.push("hold");
      return () => order.push("release");
    });
    const refresh = new Function(
      "window",
      "requestAnimationFrame",
      "restoreSelectedSection",
      "restoreSelectedTarget",
      "selectionEnabled",
      "lastRestoreTarget",
      "selectedSectionId",
      "reportStructure",
      "drawOverlays",
      "viewportHoldScroll",
      "console",
      source + "; return refreshPreviewContent;",
    )(
      { __morphPreviewRouter: { invalidate } },
      (callback: () => void) => frames.push(callback),
      () => {},
      () => {},
      false,
      null,
      null,
      () => order.push("report"),
      () => {},
      viewportHoldScroll,
      { warn: () => {} },
    );
    refresh();
    frames.shift()!();
    await Promise.resolve();
    expect(order).toEqual(["hold", "invalidate"]);
    finishes.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["hold", "invalidate", "release", "report"]);

    order.length = 0;
    refresh();
    frames.shift()!();
    await Promise.resolve();
    fails.at(-1)!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order, "a failed refresh still releases").toEqual([
      "hold",
      "invalidate",
      "release",
    ]);
  });

  it("moves only sibling sections when the document order changes", () => {
    const reorder = BRIDGE.slice(
      BRIDGE.indexOf('"morph:storefront-preview-set-section-order"'),
    );
    expect(reorder).toContain(
      "ordered.every((section) => section.parentElement === parent)",
    );
    expect(reorder).toContain("parent.appendChild(section)");
  });
});

/**
 * R4 for the attributes a selection-field post writes straight onto the page
 * (image src / alt, link href). They never pass through the content object,
 * so the bridge's own `update-selection-field` block is cut out and run here
 * against stand-in elements, with the content module's real
 * `previewSlotHidden` reading a stand-in content object.
 */
describe("a selection-field post for a hidden section", () => {
  type Node = { type?: string; start?: number; end?: number } & Record<
    string,
    unknown
  >;

  function selectionFieldBlock(): string {
    const ast = parse(BRIDGE, {
      sourceType: "module",
      plugins: ["typescript"],
    });
    let block: string | null = null;
    const visit = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        value.forEach(visit);
        return;
      }
      const node = value as Node;
      const test = node.test as Node | undefined;
      if (
        node.type === "IfStatement" &&
        test &&
        BRIDGE.slice(test.start, test.end).includes(
          '"morph:storefront-preview-update-selection-field"',
        )
      ) {
        const consequent = node.consequent as Node;
        block = BRIDGE.slice(consequent.start, consequent.end);
      }
      for (const [key, child] of Object.entries(node)) {
        if (key !== "loc" && key !== "extra") visit(child);
      }
    };
    visit(ast.program);
    expect(block, "the bridge's update-selection-field block").not.toBeNull();
    return block!;
  }

  function contentHiddenCheck(): string {
    const source = themePreviewContentModuleSource();
    const start = source.indexOf("export function previewSlotHidden");
    const end = source.indexOf("\n}\n", start);
    expect(start, "the content module's previewSlotHidden").toBeGreaterThan(-1);
    return source
      .slice(start, end + 2)
      .replace(
        "export function previewSlotHidden",
        "function previewSlotHidden",
      );
  }

  type FakeElement = {
    attributes: Record<string, string>;
    setAttribute: (name: string, value: string) => void;
    matches: (selector: string) => boolean;
    querySelector: (selector: string) => FakeElement | null;
    // Read by the shared refusal rule (`selectionFieldRefusal`): the section
    // is on the page, and is not inside a hidden one.
    isConnected: boolean;
    closest: (selector: string) => FakeElement | null;
  };

  function element(
    tag: string,
    attributes: Record<string, string>,
  ): FakeElement {
    const self: FakeElement = {
      attributes: { ...attributes },
      setAttribute: (name, value) => {
        self.attributes[name] = value;
      },
      matches: (selector) => selector.split(",").includes(tag),
      querySelector: () => null,
      isConnected: true,
      closest: () => null,
    };
    return self;
  }

  function run(hiddenSlots: string[]) {
    const image = element("img", { src: "/stored.jpg", alt: "Stored alt" });
    const link = element("a", { href: "/stored" });
    const byPath: Record<string, FakeElement> = { image, link };
    const section = element("section", {});
    section.querySelector = (selector) => {
      const match = /data-storefront-field-path="([^"]+)"/.exec(selector);
      return match ? (byPath[match[1]!] ?? null) : null;
    };
    // The page, whose section id "hero" finds this section.
    const page = {
      querySelector: (selector: string) =>
        selector.includes('[data-storefront-section-id="hero"]')
          ? section
          : section.querySelector(selector),
    };
    const content = { slots: {}, hiddenSlots };
    const drawOverlays = vi.fn();
    const updatePreviewContent = vi.fn();
    const handle = new Function(
      "selectedItem",
      "content",
      "document",
      "CSS",
      "drawOverlays",
      "updatePreviewContent",
      "previewSlotContent",
      "setFieldPathValue",
      "refreshPreviewContent",
      "selectionFieldRefusal",
      "logSelectionFieldRefusal",
      `${contentHiddenCheck()}
      function currentPreviewContent() { return content; }
      return (message) => ${selectionFieldBlock()};`,
    )(
      { sectionId: "hero", section, fieldKey: "image", element: image },
      content,
      page,
      { escape: (value: string) => value },
      drawOverlays,
      updatePreviewContent,
      () => ({}),
      (slot: Record<string, unknown>) => slot,
      vi.fn(),
      selectionFieldRefusal,
      vi.fn(),
    ) as (message: Record<string, unknown>) => void;
    // Each post names the section, as the protocol now requires.
    const post = (fieldKey: string, fieldPath: string, value: string) =>
      handle({
        type: "morph:storefront-preview-update-selection-field",
        sectionId: "hero",
        fieldKey,
        fieldPath,
        value,
      });
    post("image", "image", "/posted.jpg");
    post("image", "image.alt", "Posted grouped alt");
    post("imageSrc", "image", "/posted-src.jpg");
    post("imageAlt", "image", "Posted alt");
    post("actionHref", "link", "/posted");
    return { image, link, drawOverlays, updatePreviewContent };
  }

  it("leaves its image src / alt and link href as the page rendered them", () => {
    const { image, link, drawOverlays, updatePreviewContent } = run(["hero"]);
    expect(image.attributes).toEqual({ src: "/stored.jpg", alt: "Stored alt" });
    expect(link.attributes).toEqual({ href: "/stored" });
    expect(drawOverlays).not.toHaveBeenCalled();
    expect(updatePreviewContent).not.toHaveBeenCalled();
  });

  it("still applies the same posts to a section the page shows", () => {
    const { image, link, drawOverlays } = run([]);
    expect(image.attributes).toEqual({
      src: "/posted-src.jpg",
      alt: "Posted alt",
    });
    expect(link.attributes).toEqual({ href: "/posted" });
    expect(drawOverlays).toHaveBeenCalledTimes(5);
  });
});

describe("reversing a style change in the real React preview", () => {
  it("clears the inline carry-over before the source is rendered again", () => {
    const reset = BRIDGE.slice(
      BRIDGE.indexOf(
        '"morph:storefront-preview-reset-selection-style-preview"',
      ),
    );
    expect(reset).toContain("selectionStylePreview.clear();");
    expect(reset).not.toContain("holdCurrentStyles");
  });
});

describe("showing what is selected and what is under the pointer", () => {
  it("draws with the same controller the compatibility renderer uses", () => {
    expect(BRIDGE).toContain("createPreviewSelectionOverlays({ actions: true })");
    expect(BRIDGE).toContain('from "./preview/preview-runtime"');
  });

  it("redraws only when the pointer reaches a different element", () => {
    // pointermove fires on every pixel, and the geometry it would otherwise
    // recompute is the expensive part.
    expect(BRIDGE).toContain(
      "if (item?.element === hoveredItem?.element) return;",
    );
  });

  it("follows the page, because the rings are in viewport coordinates", () => {
    expect(BRIDGE).toContain('for (const moved of ["scroll", "resize"])');
  });

  it("drops the highlight when select mode ends", () => {
    // A ring left behind would point at something no longer clickable.
    const clearing = BRIDGE.slice(BRIDGE.indexOf("if (!selectionEnabled) {"));
    expect(clearing).toContain("hoveredItem = null;");
    expect(clearing).toContain("selectedItem = null;");
  });
});

describe("editing text in the page it is rendered on", () => {
  it("uses the same editor the compatibility renderer does", () => {
    expect(BRIDGE).toContain("createInlineTextEditor({");
    expect(BRIDGE).toContain('from "./preview/preview-runtime"');
  });

  it("opens on a double click, before the click handler takes the event", () => {
    // Editing needs the caret the browser is about to place, which a
    // preventDefault on the click would have thrown away.
    const dbl = BRIDGE.indexOf('"dblclick"');
    // The selection's click handler. The one before it, on a page that
    // navigates as documents, only notes that a link was followed and takes
    // nothing from the event.
    const click = BRIDGE.indexOf(
      '"click"',
      BRIDGE.indexOf("function currentRoutePattern"),
    );
    expect(dbl).toBeGreaterThan(-1);
    expect(dbl).toBeLessThan(click);
  });

  it("leaves a click inside the text being edited alone", () => {
    // Taking it would end the edit on the first click into it.
    expect(BRIDGE).toContain("const editing = inlineEditor.editingElement();");
    expect(BRIDGE).toContain("editing.contains(event.target)");
  });

  it("begins only on text that is the value the page rendered it from", () => {
    // content() may change a value on its way to the component; typing over
    // the changed text would save it changed.
    expect(BRIDGE).toContain("storedValue: (target) =>");
    expect(BRIDGE).toContain(
      "getFieldPathValue(previewSlotContent(target.sectionId), target.fieldPath)",
    );
  });

  it("tells the editor when it refuses text bound to a field", () => {
    expect(BRIDGE).toContain("onRefused: (target) => {");
    expect(BRIDGE).toContain(
      'type: "morph:storefront-preview-inline-text-refused"',
    );
  });

  it("ends an edit whose element a render replaced, unsaved", () => {
    const observer = BRIDGE.slice(
      BRIDGE.indexOf("const structureObserver = new MutationObserver"),
    );
    expect(observer).toContain(
      "if (inlineEditor.editingElement()?.isConnected === false) {",
    );
    expect(observer).toContain("inlineEditor.finish(false);");
  });

  /**
   * The commit as it is actually posted, run from the bridge's own code.
   *
   * This used to pin the source text of the post. That proves nothing about
   * what is sent, and broke on a rewrite that sent the same thing. The real
   * `onCommit` handler and the real `finish-inline-text` block are cut out of
   * the bridge here and run against a stand-in editor, so what is checked is
   * the payload: the author's typed value, and the finish request's id only
   * on the commit that answers it.
   */
  describe("sends what was typed through the commit message", () => {
    type Node = { type?: string; start?: number; end?: number } & Record<
      string,
      unknown
    >;

    function bridgeCommitCode() {
      const ast = parse(BRIDGE, {
        sourceType: "module",
        plugins: ["typescript"],
      });
      let onCommit: string | null = null;
      let finishBlock: string | null = null;
      const source = (node: Node) => BRIDGE.slice(node.start, node.end);
      const visit = (value: unknown) => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        const node = value as Node;
        const callee = node.callee as Node | undefined;
        if (
          node.type === "CallExpression" &&
          callee?.type === "Identifier" &&
          callee.name === "createInlineTextEditor"
        ) {
          const options = (node.arguments as Node[])[0];
          const property = (options?.properties as Node[] | undefined)?.find(
            (entry) => (entry.key as Node | undefined)?.name === "onCommit",
          );
          if (property) onCommit = source(property.value as Node);
        }
        const test = node.test as Node | undefined;
        if (
          node.type === "IfStatement" &&
          (test?.right as Node | undefined)?.value ===
            "morph:storefront-preview-finish-inline-text"
        ) {
          finishBlock = source(node.consequent as Node);
        }
        for (const [key, child] of Object.entries(node)) {
          if (key !== "loc" && key !== "extra") visit(child);
        }
      };
      visit(ast.program);
      expect(onCommit, "the bridge's onCommit handler").not.toBeNull();
      expect(
        finishBlock,
        "the bridge's finish-inline-text block",
      ).not.toBeNull();
      return { onCommit: onCommit!, finishBlock: finishBlock! };
    }

    const typed = {
      sectionId: "hero",
      fieldKey: "heading",
      fieldPath: "heading",
      value: "Typed",
      originalValue: "Stored",
    };

    /**
     * The two pieces, run together: an editor stand-in whose `finish(true)`
     * commits `typed` through the real handler, as the inline editor does.
     */
    function runBridge(finishThrows = false) {
      const { onCommit, finishBlock } = bridgeCommitCode();
      const posted: Array<{
        message: Record<string, unknown>;
        channel: unknown;
      }> = [];
      const channel = { previewSession: "session" };
      const build = new Function(
        "postPreviewToEditorMessage",
        "channel",
        "typed",
        "finishThrows",
        `let answeringFinishRequest = null;
        const onCommit = ${onCommit};
        const inlineEditor = {
          finish: (commit) => {
            if (commit) onCommit(typed);
            if (finishThrows) throw new Error("finish failed");
          },
        };
        const handle = (message) => ${finishBlock};
        return { onCommit, handle };`,
      ) as (
        post: (message: Record<string, unknown>, channel: unknown) => void,
        channel: unknown,
        typed: unknown,
        finishThrows: boolean,
      ) => {
        onCommit: (commit: unknown) => void;
        handle: (message: Record<string, unknown>) => void;
      };
      const bridge = build(
        (message, to) => posted.push({ message, channel: to }),
        channel,
        typed,
        finishThrows,
      );
      return { ...bridge, posted, channel };
    }

    const finish = (commit: boolean, requestId: number) => ({
      type: "morph:storefront-preview-finish-inline-text",
      commit,
      requestId,
    });

    it("posts an ordinary commit with what was typed, naming no request", () => {
      const bridge = runBridge();
      bridge.onCommit(typed);

      expect(bridge.posted).toEqual([
        {
          message: {
            type: "morph:storefront-preview-commit-inline-text",
            ...typed,
          },
          channel: bridge.channel,
        },
      ]);
      expect(bridge.posted[0]!.message).not.toHaveProperty("finishRequestId");
    });

    it("names the finish request on the commit that answers it, and only that one", () => {
      const bridge = runBridge();
      bridge.handle(finish(true, 7));
      bridge.onCommit(typed);

      expect(bridge.posted.map(({ message }) => message)).toEqual([
        {
          type: "morph:storefront-preview-commit-inline-text",
          ...typed,
          finishRequestId: 7,
        },
        { type: "morph:storefront-preview-commit-inline-text", ...typed },
      ]);
    });

    it("posts nothing for a finish that puts the text back", () => {
      const bridge = runBridge();
      bridge.handle(finish(false, 8));

      expect(bridge.posted).toEqual([]);
    });

    it("stops naming the request even when finishing throws", () => {
      const bridge = runBridge(true);
      expect(() => bridge.handle(finish(true, 9))).toThrow("finish failed");
      bridge.onCommit(typed);

      expect(
        bridge.posted.map(({ message }) => message.finishRequestId),
      ).toEqual([9, undefined]);
    });
  });
});

describe("dragging something into a new position", () => {
  it("decides what a drop means with the rule the editor shares", () => {
    expect(BRIDGE).toContain('from "./preview/preview-runtime"');
    expect(BRIDGE).toContain("reorderCommitFor(held, target.identity)");
  });

  it("starts only from the handle on the selection ring", () => {
    // A Theme's own draggable content keeps behaving as it does on the real
    // storefront.
    expect(BRIDGE).toContain(
      "event.target.closest('[data-storefront-editor-drag-handle=\"true\"]')",
    );
  });

  it("shows the handle only on something that can actually move", () => {
    // Its absence answers "why can I not drag this", rather than a drag that
    // starts and then quietly does nothing.
    expect(BRIDGE).toContain("function syncDragHandle()");
    expect(BRIDGE).toContain("reorderIdentity(selectedItem.element)");
  });

  it("accepts a drop only over a compatible sibling", () => {
    // The browser cancels a drop unless the default is prevented over it, so
    // refusing to prevent is how an incompatible target says no.
    expect(BRIDGE).toContain("if (!dropTargetUnder(event.target)) return;");
  });

  it("shows the new order at once, and tells the editor separately", () => {
    expect(BRIDGE).toContain('document.createComment("morph-reorder")');
    expect(BRIDGE).toContain("postPreviewToEditorMessage(commit, channel)");
  });

  it("ends the gesture even when the drop never happens", () => {
    expect(BRIDGE).toContain('document.addEventListener("dragend"');
  });
});

describe("changing which page the editor is showing", () => {
  it("navigates the Theme's own router rather than reloading the page", () => {
    expect(BRIDGE).toContain("window.__morphPreviewRouter");
    expect(BRIDGE).toContain(
      'router.navigate({ to: message.routePath ?? "/", replace: true })',
    );
  });

  it("does nothing when no router was handed over", () => {
    // Staying put beats reloading the page out from under an edit.
    expect(BRIDGE).toContain("if (router) {");
  });

  it("names the route each structure report describes", () => {
    // The editor sets aside a report from the route the preview booted on.
    const report = BRIDGE.slice(BRIDGE.indexOf("function reportStructure"));
    expect(report).toContain("const routePath = currentRoutePattern();");
    expect(report).toContain("...(routePath ? { routePath } : {})");
    expect(BRIDGE).toContain("window.__morphPreviewRouter?.state?.matches");
  });

  it("reports again once the router has arrived", () => {
    expect(BRIDGE).toContain(".then(() => reportStructure())");
  });

  it("drops selection and re-reads the page it lands on", () => {
    // A different route is a different set of elements entirely.
    const routing = BRIDGE.slice(BRIDGE.indexOf("__morphPreviewRouter"));
    expect(routing).toContain("selectedItem = null;");
    expect(routing).toContain("reportStructure");
  });
});

describe("confirming the Theme source the editor is waiting on", () => {
  it("does not acknowledge a CSS payload before the component payload finishes", async () => {
    const source = BRIDGE.slice(
      BRIDGE.indexOf("let pendingStyleRevision = null;"),
      BRIDGE.indexOf("function acknowledgePendingStyleRevision("),
    );
    const hotSource = BRIDGE.slice(
      BRIDGE.indexOf("if (import.meta.hot) {"),
      BRIDGE.indexOf("/** The sibling of the dragged element"),
    ).replaceAll("import.meta.hot", "hot");
    const callbacks = new Map<string, () => void>();
    const acknowledge = vi.fn();
    let finishComponent!: () => void;
    const component = new Promise<void>((resolve) => {
      finishComponent = resolve;
    });
    const apply = vi.fn(async (payload: { kind: string }) => {
      if (payload.kind === "component") await component;
      callbacks.get("vite:afterUpdate")?.();
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ sequence: 0 })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sequence: 2,
            entries: [
              { sequence: 1, payload: { kind: "css" } },
              { sequence: 2, payload: { kind: "component" } },
            ],
          }),
        ),
      );
    const run = new Function(
      "fetch",
      "globalThis",
      "acknowledgePendingStyleRevision",
      "hot",
      `${source}\n${hotSource}\npendingStyleRevision = 1;\napplyWrittenThemeRevision(1);\nreturn previewHmrApplyQueue;`,
    );
    const done = run(
      fetch,
      { __morphApplyViteHmrPayload: apply },
      acknowledge,
      {
        on: (name: string, callback: () => void) =>
          callbacks.set(name, callback),
      },
    );
    try {
      await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      expect(acknowledge).not.toHaveBeenCalled();
    } finally {
      finishComponent();
      await done;
    }
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  it("refuses in-place routing when the batch includes another file", () => {
    const source = BRIDGE.slice(
      BRIDGE.indexOf("function fixedPageHmrPayload("),
      BRIDGE.indexOf("async function applyFixedPageRouteTree("),
    );
    const accepts = new Function(source + "\nreturn fixedPageHmrPayload;")();
    const page = "/src/routes/added.tsx";
    const update = (path: string) => ({
      type: "update",
      updates: [{ type: "js-update", path, acceptedPath: path }],
    });
    expect(accepts(update(page), page)).toBe(true);
    expect(accepts(update(page + "?tsr-split=component"), page)).toBe(true);
    expect(accepts(update(page + "?other"), page)).toBe(false);
    expect(accepts(update("/src/routeTree.gen.ts"), page)).toBe(true);
    expect(accepts(update("/src/routes/index.tsx"), page)).toBe(false);
    expect(accepts({ type: "error" }, page)).toBe(false);
  });

  it.each([false, true])(
    "coalesces global CSS and content updates into one batch and overlaps route tree import (unknown update: %s)",
    async (unknown) => {
      const before = BRIDGE.indexOf("let pendingStyleRevision = null;");
      const routeTree = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
      const queue = BRIDGE.indexOf("function fixedPageHmrRefusal(");
      const end = BRIDGE.indexOf("function acknowledgePendingStyleRevision(");
      const css = "/src/styles/global.css";
      const content = "/src/morph/preview-content.ts";
      const snapshot = "/src/morph/preview-content-snapshot.ts";
      const update = (path: string, acceptedPath: string, timestamp: number) => ({
        type: "js-update",
        path,
        acceptedPath,
        timestamp,
      });
      const page = update("/src/routes/added.tsx", "/src/routes/added.tsx", 5);
      const payloads = [
        { type: "update", updates: [update(css, css, 1)] },
        { type: "update", updates: [update(content, snapshot, 2)] },
        { type: "update", updates: [update(content, snapshot, 3)] },
        { type: "update", updates: [update(css, css, 4), page] },
        ...(unknown ? [{ type: "update", updates: [update("/src/root.tsx", "/src/root.tsx", 5)] }] : []),
        { type: "full-reload", path: "*" },
      ];
      const entries = payloads.map((payload, i) => ({ payload, sequence: i + 1 }));
      const fetch = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ sequence: 0 })))
        .mockResolvedValueOnce(new Response(JSON.stringify({ entries })));
      const apply = vi.fn();
      const applyTree = vi.fn();
      const acknowledge = vi.fn();
      const info = vi.fn();
      const run = new Function(
        "fetch",
        "globalThis",
        "applyFixedPageRouteTree",
        "acknowledgePendingStyleRevision",
        "console",
        "const documentNavigation = false;\n" +
        BRIDGE.slice(before, routeTree) +
          BRIDGE.slice(queue, end) +
          '\npendingStyleRevision = 1; applyWrittenThemeRevision(1, { routePath: "/added", added: true }); return previewHmrApplyQueue;',
      );
      await run(fetch, { __morphApplyViteHmrPayload: apply }, applyTree, acknowledge, { info });
      if (unknown) {
        expect(apply.mock.calls.map(([payload]) => payload)).toEqual(payloads);
        expect(applyTree).not.toHaveBeenCalled();
        expect(acknowledge).toHaveBeenCalledWith();
        expect(info).toHaveBeenCalledWith(expect.stringContaining("reason=unrecognised-payload"));
      } else {
        expect(apply.mock.calls.map(([payload]) => payload.updates)).toEqual([
          [update(content, snapshot, 3), update(css, css, 4)],
        ]);
        expect(applyTree).toHaveBeenCalledOnce();
        expect(acknowledge).toHaveBeenCalledWith(true);
        expect(info).toHaveBeenCalledWith(expect.stringContaining("outcome=applied"));
      }
    },
  );

  it("preserves update order when global CSS uses explicitImportRequired", () => {
    const source = BRIDGE.slice(
      BRIDGE.indexOf("function fixedPageModuleUpdates("),
      BRIDGE.indexOf("function applyWrittenThemeRevision("),
    );
    const collect = new Function(source + "\nreturn fixedPageModuleUpdates;")();
    const css = "/src/styles/global.css";
    const content = "/src/morph/preview-content.ts";
    const snapshot = "/src/morph/preview-content-snapshot.ts";
    const entries = [
      {
        sequence: 1,
        payload: {
          type: "update",
          updates: [{ type: "js-update", path: css, acceptedPath: css, explicitImportRequired: true }],
        },
      },
      {
        sequence: 2,
        payload: {
          type: "update",
          updates: [{ type: "js-update", path: content, acceptedPath: snapshot, timestamp: 2 }],
        },
      },
      {
        sequence: 3,
        payload: {
          type: "update",
          updates: [{ type: "js-update", path: content, acceptedPath: snapshot, timestamp: 3 }],
        },
      },
      {
        sequence: 4,
        payload: {
          type: "update",
          updates: [{ type: "js-update", path: css, acceptedPath: css, timestamp: 4 }],
        },
      },
    ];
    const { prunePayloads, updatePayloads } = collect(entries);
    expect(prunePayloads).toEqual([]);
    expect(updatePayloads).toEqual([
      {
        type: "update",
        updates: [{ type: "js-update", path: css, acceptedPath: css, explicitImportRequired: true }],
      },
      {
        type: "update",
        updates: [{ type: "js-update", path: content, acceptedPath: snapshot, timestamp: 3 }],
      },
      {
        type: "update",
        updates: [{ type: "js-update", path: css, acceptedPath: css, timestamp: 4 }],
      },
    ]);
  });

  it("allows and runs the deferred prune of a just-deleted page on the next fixed-page change", async () => {
    const before = BRIDGE.indexOf("let pendingStyleRevision = null;");
    const routeTree = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
    const queue = BRIDGE.indexOf("function fixedPageHmrRefusal(");
    const end = BRIDGE.indexOf("function acknowledgePendingStyleRevision(");
    const css = "/src/styles/global.css";
    const cssUpdate = (t: number) => ({
      type: "js-update",
      path: css,
      acceptedPath: css,
      timestamp: t,
    });
    const fetch = vi.fn()
      // Initial cursor read
      .mockResolvedValueOnce(new Response(JSON.stringify({ sequence: 0 })))
      // Revision 1: delete /p1
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            entries: [
              { sequence: 1, payload: { type: "update", updates: [cssUpdate(1)] } },
              { sequence: 2, payload: { type: "full-reload", path: "*" } },
            ],
          }),
        ),
      )
      // Revision 2: add /p2; receives deferred prune from importing routeTree on rev 1
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            entries: [
              { sequence: 3, payload: { type: "prune", paths: ["/src/routes/p1.tsx"] } },
              { sequence: 4, payload: { type: "update", updates: [cssUpdate(2)] } },
              { sequence: 5, payload: { type: "full-reload", path: "*" } },
            ],
          }),
        ),
      )
      // Revision 3: add /p3; a second prune for /src/routes/p1.tsx is unexpected and refused
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            entries: [
              { sequence: 6, payload: { type: "prune", paths: ["/src/routes/p1.tsx"] } },
              { sequence: 7, payload: { type: "full-reload", path: "*" } },
            ],
          }),
        ),
      )
      // Revision 4: add /p4; unverified prune (/src/routes/index.tsx) is always refused
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            entries: [
              { sequence: 8, payload: { type: "prune", paths: ["/src/routes/index.tsx"] } },
              { sequence: 9, payload: { type: "full-reload", path: "*" } },
            ],
          }),
        ),
      );
    const calls: string[] = [];
    const apply = vi.fn(async (payload: { type: string }) => {
      calls.push(`apply:${payload.type}`);
    });
    const applyTree = vi.fn(async () => {
      calls.push("applyTree");
    });
    const acknowledge = vi.fn();
    const info = vi.fn();
    const run = new Function(
      "fetch",
      "globalThis",
      "applyFixedPageRouteTree",
      "acknowledgePendingStyleRevision",
      "console",
      "const documentNavigation = false;\n" +
        BRIDGE.slice(before, routeTree) +
        BRIDGE.slice(queue, end) +
        "\nreturn async () => {" +
        '  pendingStyleRevision = 1; applyWrittenThemeRevision(1, { routePath: "/p1", added: false }); await previewHmrApplyQueue;' +
        '  pendingStyleRevision = 2; applyWrittenThemeRevision(2, { routePath: "/p2", added: true }); await previewHmrApplyQueue;' +
        '  pendingStyleRevision = 3; applyWrittenThemeRevision(3, { routePath: "/p3", added: true }); await previewHmrApplyQueue;' +
        '  pendingStyleRevision = 4; applyWrittenThemeRevision(4, { routePath: "/p4", added: true }); await previewHmrApplyQueue;' +
        "};",
    );
    const execute = run(fetch, { __morphApplyViteHmrPayload: apply }, applyTree, acknowledge, { info });
    await execute();

    expect(applyTree).toHaveBeenCalledTimes(2);
    expect(acknowledge).toHaveBeenNthCalledWith(1, true);
    expect(acknowledge).toHaveBeenNthCalledWith(2, true);
    expect(acknowledge).toHaveBeenNthCalledWith(3);
    expect(acknowledge).toHaveBeenNthCalledWith(4);
    expect(apply.mock.calls.map(([p]) => p)).toEqual([
      { type: "update", updates: [cssUpdate(1)] },
      { type: "prune", paths: ["/src/routes/p1.tsx"] },
      { type: "update", updates: [cssUpdate(2)] },
      { type: "prune", paths: ["/src/routes/p1.tsx"] },
      { type: "full-reload", path: "*" },
      { type: "prune", paths: ["/src/routes/index.tsx"] },
      { type: "full-reload", path: "*" },
    ]);
    // Prune ran before applyFixedPageRouteTree in revision 2.
    const rev2PruneIdx = calls.indexOf("apply:prune");
    const rev2TreeIdx = calls.lastIndexOf("applyTree");
    expect(rev2PruneIdx).toBeGreaterThan(-1);
    expect(rev2PruneIdx).toBeLessThan(rev2TreeIdx);
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[preview-fixed-route\] outcome=applied revision=1 hmrFetchMs=\d+ routeTreeMs=\d+ moduleUpdatesMs=\d+ totalApplyMs=\d+ appliedAt=\d{13}$/,
      ),
    );
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[preview-fixed-route\] outcome=applied revision=2 hmrFetchMs=\d+ routeTreeMs=\d+ moduleUpdatesMs=\d+ totalApplyMs=\d+ appliedAt=\d{13}$/,
      ),
    );
    expect(info).toHaveBeenCalledWith(expect.stringContaining("revision=3 reason=unrecognised-payload"));
    expect(info).toHaveBeenCalledWith(expect.stringContaining("revision=4 reason=unrecognised-payload"));
  });

  describe("a fixed-page change that fails says why", () => {
    const css = "/src/styles/global.css";
    const batch = [
      {
        type: "update",
        updates: [{ type: "js-update", path: css, acceptedPath: css, timestamp: 1 }],
      },
      { type: "full-reload", path: "*" },
    ];

    /**
     * One fixed-page apply, for revision 1, whose journal read, route-tree
     * step and Vite handler are the test's own. Answers the lines it logged
     * and what it told the editor.
     */
    async function failedApply(steps: {
      journal?: () => Response;
      applyTree?: () => Promise<void>;
      applyPayload?: () => Promise<void>;
    }) {
      const before = BRIDGE.indexOf("let pendingStyleRevision = null;");
      const routeTree = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
      const queue = BRIDGE.indexOf("function fixedPageHmrRefusal(");
      const end = BRIDGE.indexOf("function acknowledgePendingStyleRevision(");
      const entries = batch.map((payload, i) => ({ payload, sequence: i + 1 }));
      const fetch = vi
        .fn(async () =>
          steps.journal ? steps.journal() : new Response(JSON.stringify({ entries })),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ sequence: 0 })));
      const acknowledge = vi.fn();
      const info = vi.fn();
      const posted: Array<Record<string, unknown>> = [];
      const run = new Function(
        "fetch",
        "globalThis",
        "applyFixedPageRouteTree",
        "acknowledgePendingStyleRevision",
        "console",
        "channel",
        "postPreviewToEditorMessage",
        "const documentNavigation = false;\n" +
        BRIDGE.slice(before, routeTree) +
          BRIDGE.slice(queue, end) +
          '\npendingStyleRevision = 1; applyWrittenThemeRevision(1, { routePath: "/added", added: true }); return previewHmrApplyQueue;',
      );
      await run(
        fetch,
        { __morphApplyViteHmrPayload: steps.applyPayload ?? (async () => {}) },
        steps.applyTree ?? (async () => {}),
        acknowledge,
        { info },
        { previewSession: "s1" },
        (message: Record<string, unknown>) => posted.push(message),
      );
      expect(acknowledge).not.toHaveBeenCalled();
      return { lines: info.mock.calls.map(([line]) => String(line)), posted };
    }

    it("names the stage and the route-tree step's own error, and still tells the editor it failed", async () => {
      const { lines, posted } = await failedApply({
        applyTree: async () => {
          throw new Error("PREVIEW_ROUTE_TREE_UNAVAILABLE");
        },
      });
      expect(lines).toEqual([
        "[preview-fixed-route] outcome=failed revision=1 stage=apply-route-tree" +
          " error=Error: PREVIEW_ROUTE_TREE_UNAVAILABLE",
      ]);
      // What happens next is unchanged: the editor is told, and recovers.
      expect(posted).toEqual([
        { type: "morph:storefront-preview-theme-files-failed", styleRevision: 1 },
      ]);
    });

    it("says what the journal answered when it could not be read", async () => {
      const { lines } = await failedApply({
        journal: () => new Response("busy", { status: 503 }),
      });
      expect(lines).toEqual([
        "[preview-fixed-route] outcome=failed revision=1 stage=read-hmr" +
          " error=Error: PREVIEW_HMR_FETCH_FAILED status=503",
      ]);
    });

    it("says the journal had nothing for the revision", async () => {
      const { lines } = await failedApply({
        journal: () => new Response(JSON.stringify({ entries: [] })),
      });
      expect(lines).toEqual([
        "[preview-fixed-route] outcome=failed revision=1 stage=read-hmr" +
          " error=Error: PREVIEW_HMR_PAYLOAD_MISSING entries=0 handler=function",
      ]);
    });

    it("keeps a module error's address, session and length out of the line", async () => {
      const { lines } = await failedApply({
        applyPayload: async () => {
          throw new TypeError(
            "Failed to fetch dynamically imported module:\n" +
              "https://preview.morph.test/preview-build/build-1/token-1/src/routes/added.tsx?morph-preview-session=s1 " +
              "x".repeat(600),
          );
        },
      });
      expect(lines).toHaveLength(1);
      const line = lines[0]!;
      expect(line).toContain(
        "[preview-fixed-route] outcome=failed revision=1 stage=apply-modules" +
          " error=TypeError: Failed to fetch dynamically imported module: <url>/src/routes/added.tsx ",
      );
      expect(line).not.toContain("token-1");
      expect(line).not.toContain("preview.morph.test");
      expect(line).not.toContain("morph-preview-session");
      expect(line).not.toContain("\n");
      expect(line.length).toBeLessThanOrEqual(
        "[preview-fixed-route] outcome=failed revision=1 stage=apply-modules error=".length + 203,
      );
    });
  });

  describe("a written file the page does not use", () => {
    /** One plain revision over a relay that has no update for the page. */
    async function plainApply(
      answers: ReadonlyArray<Record<string, unknown>>,
      fixedPage?: { routePath: string; added: boolean },
      /** Every revision asked for before the first is answered. */
      together = false,
    ) {
      const before = BRIDGE.indexOf("let pendingStyleRevision = null;");
      const routeTree = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
      const queue = BRIDGE.indexOf("function fixedPageHmrRefusal(");
      const end = BRIDGE.indexOf("function acknowledgePendingStyleRevision(");
      const fetch = vi.fn();
      for (const answer of answers) {
        fetch.mockResolvedValueOnce(new Response(JSON.stringify(answer)));
      }
      const acknowledge = vi.fn();
      const applyPayload = vi.fn(async () => {});
      const posted: Array<Record<string, unknown>> = [];
      const run = new Function(
        "fetch",
        "globalThis",
        "acknowledgePendingStyleRevision",
        "console",
        "channel",
        "postPreviewToEditorMessage",
        "fixedPage",
        "revisions",
        "together",
        "const documentNavigation = false;\n" +
        BRIDGE.slice(before, routeTree) +
          BRIDGE.slice(queue, end) +
          `
return (async () => {
  for (let revision = 1; revision <= revisions; revision += 1) {
    pendingStyleRevision = revision;
    applyWrittenThemeRevision(revision, fixedPage);
    if (!together) await previewHmrApplyQueue;
  }
  await previewHmrApplyQueue;
})();`,
      );
      await run(
        fetch,
        { __morphApplyViteHmrPayload: applyPayload },
        acknowledge,
        { info: vi.fn() },
        { previewSession: "s1" },
        (message: Record<string, unknown>) => posted.push(message),
        fixedPage,
        answers.length - 1,
        together,
      );
      return { acknowledge, applyPayload, posted };
    }

    it("does not answer for a file a page may show, written with it", async () => {
      const { acknowledge, posted } = await plainApply([
        { sequence: 0, unaffected: 0, affecting: 0 },
        { sequence: 0, unaffected: 1, affecting: 1, entries: [] },
        // Still not shown when only an unused file is saved next.
        { sequence: 0, unaffected: 2, affecting: 1, entries: [] },
      ]);
      expect(acknowledge).not.toHaveBeenCalled();
      expect(posted.map((message) => message.styleRevision)).toEqual([1, 2]);
    });

    it("is left to the newer revision when saved again before the answer", async () => {
      const { acknowledge, posted } = await plainApply(
        [
          { sequence: 0, unaffected: 0, affecting: 0 },
          { sequence: 0, unaffected: 2, affecting: 0, entries: [] },
          { sequence: 0, unaffected: 2, affecting: 0, entries: [] },
        ],
        undefined,
        true,
      );
      expect(acknowledge).toHaveBeenCalledOnce();
      expect(posted).toEqual([]);
    });

    it("is applied once Vite has handled it and had nothing to update", async () => {
      const { acknowledge, applyPayload, posted } = await plainApply([
        { sequence: 3, unaffected: 1, entries: [] },
        { sequence: 3, unaffected: 2, entries: [] },
      ]);
      expect(acknowledge).toHaveBeenCalledOnce();
      expect(applyPayload).not.toHaveBeenCalled();
      expect(posted).toEqual([]);
    });

    it("stays failed when Vite handled nothing since the last revision", async () => {
      const update = { type: "update", updates: [] };
      const { acknowledge, posted } = await plainApply([
        { sequence: 0, unaffected: 0 },
        // The unused file of this revision came with an update of a used one.
        { sequence: 1, unaffected: 1, affecting: 1, entries: [{ sequence: 1, payload: update }] },
        { sequence: 1, unaffected: 1, affecting: 1, entries: [] },
      ]);
      expect(acknowledge).toHaveBeenCalledOnce();
      expect(posted).toEqual([
        { type: "morph:storefront-preview-theme-files-failed", styleRevision: 2 },
      ]);
    });

    it("is answered when an earlier revision's read had already brought its update", async () => {
      // Two files saved one after the other (a style's rule, then its class):
      // both are written by the time the first is read, and the second read
      // finds nothing left to take.
      const both = [
        { sequence: 1, payload: { type: "update", updates: [] } },
        { sequence: 2, payload: { type: "update", updates: [] } },
      ];
      const { acknowledge, applyPayload, posted } = await plainApply(
        [
          { sequence: 0, unaffected: 0, affecting: 0 },
          { sequence: 2, unaffected: 0, affecting: 2, entries: both },
          { sequence: 2, unaffected: 0, affecting: 2, entries: [] },
        ],
        undefined,
        true,
      );
      expect(applyPayload).toHaveBeenCalledTimes(2);
      expect(acknowledge).toHaveBeenCalledOnce();
      expect(posted).toEqual([]);
    });

    it("stays failed when only the earlier revision's file was seen", async () => {
      const one = [{ sequence: 1, payload: { type: "update", updates: [] } }];
      const { acknowledge, posted } = await plainApply(
        [
          { sequence: 0, unaffected: 0, affecting: 0 },
          { sequence: 1, unaffected: 0, affecting: 1, entries: one },
          { sequence: 1, unaffected: 0, affecting: 1, entries: [] },
        ],
        undefined,
        true,
      );
      expect(acknowledge).not.toHaveBeenCalled();
      expect(posted).toEqual([
        { type: "morph:storefront-preview-theme-files-failed", styleRevision: 2 },
      ]);
    });

    it("stays failed when a file a page may show came after what was taken", async () => {
      const one = [{ sequence: 1, payload: { type: "update", updates: [] } }];
      const { acknowledge, posted } = await plainApply(
        [
          { sequence: 0, unaffected: 0, affecting: 0 },
          { sequence: 1, unaffected: 0, affecting: 1, entries: one },
          { sequence: 1, unaffected: 0, affecting: 2, entries: [] },
        ],
        undefined,
        true,
      );
      expect(acknowledge).not.toHaveBeenCalled();
      expect(posted).toHaveLength(1);
    });

    it("never stands in for a fixed page's route tree", async () => {
      const { acknowledge, posted } = await plainApply(
        [
          { sequence: 0, unaffected: 0 },
          { sequence: 0, unaffected: 1, entries: [] },
        ],
        { routePath: "/added", added: true },
      );
      expect(acknowledge).not.toHaveBeenCalled();
      expect(posted).toHaveLength(1);
    });
  });

  describe("a fixed-page change answered for its own revision only", () => {
    const RELOAD = { type: "full-reload", path: "*" };
    const css = "/src/styles/global.css";
    const cssUpdate = {
      type: "update",
      updates: [{ type: "js-update", path: css, acceptedPath: css, timestamp: 1 }],
    };

    /**
     * The fixed-page apply over a journal that answers one batch per
     * revision, with the route-tree step and Vite's handler the test's own.
     */
    function fixedPageApply(
      batches: Array<Array<Record<string, unknown>>>,
      apply: (payload: { type: string }) => unknown,
    ) {
      const before = BRIDGE.indexOf("let pendingStyleRevision = null;");
      const routeTree = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
      const queue = BRIDGE.indexOf("function fixedPageHmrRefusal(");
      const end = BRIDGE.indexOf("function acknowledgePendingStyleRevision(");
      let sequence = 0;
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ sequence: 0 })));
      for (const batch of batches) {
        const entries = batch.map((payload) => ({
          payload,
          sequence: (sequence += 1),
        }));
        fetch.mockResolvedValueOnce(new Response(JSON.stringify({ entries })));
      }
      const applyPayload = vi.fn(apply);
      const applyTree = vi.fn(async () => {});
      // What the page's own acknowledgement does: answers for, and clears,
      // whichever revision is pending when it is called.
      const acknowledged: unknown[] = [];
      const info = vi.fn();
      const run = new Function(
        "fetch",
        "globalThis",
        "applyFixedPageRouteTree",
        "acknowledged",
        "channel",
        "console",
        "const documentNavigation = false;\n" +
        BRIDGE.slice(before, routeTree) +
          BRIDGE.slice(queue, end) +
          "\nfunction acknowledgePendingStyleRevision() {" +
          "  acknowledged.push(pendingStyleRevision); pendingStyleRevision = null;" +
          "}" +
          "\nreturn {" +
          "  written(revision, fixedPage) { pendingStyleRevision = revision; applyWrittenThemeRevision(revision, fixedPage); return previewHmrApplyQueue; }," +
          "  editorAsksFor(revision) { pendingStyleRevision = revision; }," +
          "  pending() { return pendingStyleRevision; }," +
          "};",
      );
      const page = run(
        fetch,
        { __morphApplyViteHmrPayload: applyPayload },
        applyTree,
        acknowledged,
        // No editor is listening: a failed apply ends at its log line.
        null,
        { info },
      ) as {
        written: (
          revision: number,
          fixedPage: { routePath: string; added: boolean },
        ) => Promise<void>;
        editorAsksFor: (revision: number) => void;
        pending: () => number | null;
      };
      return { page, applyPayload, applyTree, acknowledged, info };
    }

    it("does not answer for a newer revision that arrived while its module updates were pending", async () => {
      let finishCss!: () => void;
      const cssApplied = new Promise<void>((resolve) => {
        finishCss = resolve;
      });
      const preview = fixedPageApply([[cssUpdate, RELOAD]], (payload) =>
        payload.type === "update" ? cssApplied : undefined,
      );
      const done = preview.page.written(1, { routePath: "/added", added: true });
      // The route tree is in; the CSS update is still on its way.
      await vi.waitFor(() => {
        expect(preview.applyTree).toHaveBeenCalledOnce();
        expect(preview.applyPayload).toHaveBeenCalledOnce();
      });
      preview.page.editorAsksFor(2);
      finishCss();
      await done;

      // Revision 2 is still owed its own answer.
      expect(preview.acknowledged).toEqual([]);
      expect(preview.page.pending()).toBe(2);
    });

    it("does not start the route tree for a revision replaced while its prunes were applied", async () => {
      let finishPrune!: () => void;
      const pruned = new Promise<void>((resolve) => {
        finishPrune = resolve;
      });
      const prune = { type: "prune", paths: ["/src/routes/added.tsx"] };
      const preview = fixedPageApply([[prune, RELOAD]], (payload) =>
        payload.type === "prune" ? pruned : undefined,
      );
      const done = preview.page.written(1, { routePath: "/added", added: true });
      await vi.waitFor(() =>
        expect(preview.applyPayload).toHaveBeenCalledOnce(),
      );
      preview.page.editorAsksFor(2);
      finishPrune();
      await done;

      expect(preview.applyTree).not.toHaveBeenCalled();
      expect(preview.acknowledged).toEqual([]);
      expect(preview.page.pending()).toBe(2);
    });

    it("does not keep a prune allowance the same batch already used", async () => {
      // Vite prunes a deleted page's module when it builds the tree without
      // it, which can be before this batch is read as well as after.
      const prune = { type: "prune", paths: ["/src/routes/p1.tsx"] };
      const preview = fixedPageApply(
        [
          [prune, RELOAD],
          [prune, RELOAD],
        ],
        () => undefined,
      );
      await preview.page.written(1, { routePath: "/p1", added: false });
      expect(preview.acknowledged).toEqual([1]);
      expect(preview.applyTree).toHaveBeenCalledTimes(1);

      await preview.page.written(2, { routePath: "/p2", added: true });

      // That page's prune was taken with its delete; a second one is no
      // part of adding another page.
      expect(preview.applyTree).toHaveBeenCalledTimes(1);
      expect(preview.info).toHaveBeenCalledWith(
        expect.stringContaining("revision=2 reason=unrecognised-payload"),
      );
    });
  });

  describe("files written while a document is on its way", () => {
    const source = BRIDGE.slice(
      BRIDGE.indexOf("async function applyWritesSinceServed"),
      BRIDGE.indexOf("function fixedPageHmrPayload("),
    );
    const RELOADED = { type: "full-reload", path: "*" };
    const open = async (
      served: { sequence: number; affecting: number } | null,
      now: { sequence: number; affecting: number; entries: unknown[] },
    ) => {
      const applied: unknown[] = [];
      const asked: string[] = [];
      const run = new Function(
        "fetch",
        "globalThis",
        "console",
        "writes",
        `let previewHmrCursor = ${now.sequence};
        let previewHmrWrites = writes;
        const previewHmrCursorReady = Promise.resolve();
        const previewHmrWritesOf = (value) => ({ unaffected: 0, affecting: value.affecting });
        ${source}
        return applyWritesSinceServed;`,
      )(
        async (url: string) => {
          asked.push(url);
          return { ok: true, json: async () => now };
        },
        {
          __morphApplyViteHmrPayload: async (payload: unknown) => {
            applied.push(payload);
          },
        },
        { info: () => undefined },
        { unaffected: 0, affecting: now.affecting },
      );
      await run(served);
      return { applied, asked };
    };

    it("are taken once the document runs", async () => {
      const page = await open(
        { sequence: 3, affecting: 1 },
        {
          sequence: 4,
          affecting: 2,
          entries: [{ sequence: 4, payload: RELOADED }],
        },
      );
      expect(page.applied).toEqual([RELOADED]);
      expect(page.asked).toEqual([
        "/__morph-theme-preview__/_morph/hmr?cursor=1&after=3",
      ]);
    });

    it("are not looked for when none was, or the page names no position", async () => {
      // A payload without a written file (Vite finding a new dependency) is
      // no change of source.
      const now = {
        sequence: 5,
        affecting: 1,
        entries: [{ sequence: 5, payload: RELOADED }],
      };
      for (const served of [{ sequence: 4, affecting: 1 }, null]) {
        const page = await open(served, now);
        expect(page.applied).toEqual([]);
        expect(page.asked).toEqual([]);
      }
    });
  });

  it("applies Vite's native HMR payload over the preview HTTP bridge", () => {
    expect(BRIDGE).toContain("/_morph/hmr?cursor=1");
    expect(BRIDGE).toContain("/_morph/hmr?after=");
    expect(BRIDGE).toContain("globalThis.__morphApplyViteHmrPayload");
    expect(BRIDGE).toContain("await applyPayload(entry.payload)");
    expect(BRIDGE).not.toContain("window.location.reload()");
  });

  it("confirms only once the page has taken the update", () => {
    // Morph writes the files into the container and the page updates itself.
    // Saying "applied" on receiving the message would report someone else's
    // work as done, and the editor would trust a preview showing the old one.
    expect(BRIDGE).not.toContain('import.meta.hot.on("vite:afterUpdate"');
    expect(BRIDGE).toContain("if (pendingStyleRevision === styleRevision)");
    const onMessage = BRIDGE.slice(
      BRIDGE.indexOf("morph:storefront-preview-update-theme-files"),
    );
    expect(onMessage).toContain(
      "pendingStyleRevision = message.styleRevision;",
    );
    expect(onMessage).not.toContain("theme-files-applied");
  });

  it("says so when the update failed instead of leaving the editor waiting", () => {
    expect(BRIDGE).toContain('import.meta.hot.on("vite:error"');
    expect(BRIDGE).toContain("morph:storefront-preview-theme-files-failed");
  });

  it("re-reads the page, because the update changed what is on it", () => {
    const application = BRIDGE.slice(
      BRIDGE.lastIndexOf("await applyPayload(entry.payload)"),
    );
    expect(application.slice(0, 600)).toContain(
      "acknowledgePendingStyleRevision();",
    );
    expect(
      BRIDGE.slice(BRIDGE.indexOf("function acknowledgePendingStyleRevision")),
    ).toContain("reportStructure();");
  });

  it("refreshes the Inspector after React commits class or text changes", () => {
    const refresh = BRIDGE.slice(
      BRIDGE.indexOf("function scheduleSelectedTargetReport"),
    );
    expect(refresh).toContain("window.requestAnimationFrame");
    expect(refresh).toContain("restoreSelectedTarget(lastRestoreTarget)");
    expect(refresh).toContain("sendSelectionReport(selectedItem)");

    const observerStart = BRIDGE.indexOf("structureObserver.observe");
    const observer = BRIDGE.slice(
      observerStart,
      BRIDGE.indexOf("scheduleStructureReport();", observerStart),
    );
    expect(observer).toContain('"class"');
    expect(observer).toContain("characterData: true");
    expect(observer).not.toContain('"style"');
  });

  it("confirms each revision once", () => {
    const acknowledgment = BRIDGE.slice(
      BRIDGE.indexOf("function acknowledgePendingStyleRevision("),
    );
    expect(acknowledgment).toContain("pendingStyleRevision = null;");
  });
});

describe("a hot update whose module import failed", () => {
  // Vite runs dispose, swallows the rejected import and completes the update;
  // its patched client fires the HMR-failed event and the page's first script
  // reloads the document. Until that navigation commits, the bridge must not
  // tell the editor the revision it was waiting on was applied.
  const fixedPage = { routePath: "/added", added: true };
  const ordinaryEntries = [
    {
      sequence: 1,
      payload: {
        type: "update",
        updates: [{ type: "js-update", path: "/src/root.tsx", acceptedPath: "/src/root.tsx" }],
      },
    },
  ];
  const fixedPageEntries = [
    {
      sequence: 1,
      payload: {
        type: "update",
        updates: [
          { type: "js-update", path: "/src/routes/added.tsx", acceptedPath: "/src/routes/added.tsx" },
        ],
      },
    },
  ];

  /** One preview document: the bridge's apply queue and its hot listeners. */
  function openDocument(entries: unknown[], importFails: boolean) {
    const before = BRIDGE.indexOf("let pendingStyleRevision = null;");
    const routeTree = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
    const queue = BRIDGE.indexOf("function fixedPageHmrRefusal(");
    const end = BRIDGE.indexOf("/** Coalesces a React commit");
    const hotSource = BRIDGE.slice(
      BRIDGE.indexOf("let selectionRevision = 0;"),
      BRIDGE.indexOf("/** The sibling of the dragged element"),
    ).replaceAll("import.meta.hot", "hot");
    const listeners = new Map<string, Array<(event: Event) => void>>();
    const page = {
      addEventListener: (name: string, listener: (event: Event) => void) => {
        listeners.set(name, [...(listeners.get(name) ?? []), listener]);
      },
      dispatchEvent: (event: Event) => {
        for (const listener of listeners.get(event.type) ?? []) listener(event);
        return true;
      },
    };
    const apply = vi.fn(async () => {
      // What the patched client's warnFailedUpdate does, before Vite resolves
      // the update it has given up on.
      if (importFails) page.dispatchEvent(new Event(THEME_PREVIEW_HMR_FAILED_EVENT));
    });
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ sequence: 0, entries })),
    );
    const posted: Array<{ type: string; styleRevision?: number }> = [];
    const logs: string[] = [];
    const run = new Function(
      "fetch",
      "globalThis",
      "window",
      "hot",
      "channel",
      "postPreviewToEditorMessage",
      "reportStructure",
      "applyFixedPageRouteTree",
      "lastRestoreTarget",
      "console",
      "const documentNavigation = false;\n" +
        BRIDGE.slice(before, routeTree) +
        BRIDGE.slice(queue, end) +
        "\n" +
        hotSource +
        "\nreturn { write: (revision, fixedPage) => {" +
        " pendingStyleRevision = revision;" +
        " applyWrittenThemeRevision(revision, fixedPage);" +
        " return previewHmrApplyQueue; }," +
        " pong: (heartbeatId) => previewPong(heartbeatId) };",
    );
    const document = run(
      fetch,
      { __morphApplyViteHmrPayload: apply },
      page,
      { on: () => {} },
      {},
      (message: { type: string; styleRevision?: number }) => posted.push(message),
      () => {},
      // The fixed-page path imports the new route tree itself; a failed import
      // there fires the same event.
      vi.fn(async () => {
        if (importFails) page.dispatchEvent(new Event(THEME_PREVIEW_HMR_FAILED_EVENT));
        return true;
      }),
      null,
      { info: (line: string) => logs.push(line) },
    ) as {
      write: (revision: number, fixedPage?: unknown) => Promise<void>;
      pong: (heartbeatId: number) => unknown;
    };
    return { write: document.write, pong: document.pong, posted, apply, logs };
  }

  const cases = [
    ["an ordinary file update", ordinaryEntries, undefined],
    ["a fixed-page update", fixedPageEntries, fixedPage],
  ] as const;

  it.each(cases)(
    "sends no applied acknowledgement for that revision (%s)",
    async (_name, entries, page) => {
      const document = openDocument([...entries], true);
      await document.write(7, page);
      expect(document.apply).toHaveBeenCalled();
      expect(document.posted.map((message) => message.type)).not.toContain(
        "morph:storefront-preview-theme-files-applied",
      );
    },
  );

  it("logs a failed fixed-page import as failed, never as applied", async () => {
    // With its reload marker the batch takes the fixed-page path, not the
    // native fallback.
    const document = openDocument(
      [...fixedPageEntries, { sequence: 2, payload: { type: "full-reload", path: "*" } }],
      true,
    );
    await document.write(7, fixedPage);
    expect(document.logs).toContain("[preview-hmr] outcome=failed-hot-import revision=7");
    expect(document.logs.some((line) => line.includes("outcome=applied"))).toBe(false);
  });

  it.each(cases)(
    "still acknowledges an update that succeeded (%s)",
    async (_name, entries, page) => {
      const document = openDocument([...entries], false);
      await document.write(7, page);
      expect(document.posted).toEqual([
        expect.objectContaining({
          type: "morph:storefront-preview-theme-files-applied",
          styleRevision: 7,
        }),
      ]);
    },
  );

  it.each(cases)(
    "answers every later ping saying the document is reloading (%s)",
    async (_name, entries, page) => {
      // The reload may never commit; the editor learns of it only from the
      // answers this document keeps sending.
      const document = openDocument([...entries], true);
      await document.write(7, page);
      expect(document.pong(3)).toEqual({
        type: "morph:storefront-preview-pong",
        heartbeatId: 3,
        reloading: true,
      });
      expect(document.pong(4)).toEqual({
        type: "morph:storefront-preview-pong",
        heartbeatId: 4,
        reloading: true,
      });
    },
  );

  it("answers a ping as before while no import has failed", async () => {
    const document = openDocument([...ordinaryEntries], false);
    expect(document.pong(1)).toEqual({
      type: "morph:storefront-preview-pong",
      heartbeatId: 1,
    });
    await document.write(7);
    expect(document.pong(2)).toEqual({
      type: "morph:storefront-preview-pong",
      heartbeatId: 2,
    });
  });

  it("acknowledges a later revision in the document that loads next", async () => {
    const failed = openDocument([...ordinaryEntries], true);
    await failed.write(7);
    expect(failed.posted).toEqual([]);

    const next = openDocument([...ordinaryEntries], false);
    await next.write(8);
    expect(next.posted).toEqual([
      expect.objectContaining({
        type: "morph:storefront-preview-theme-files-applied",
        styleRevision: 8,
      }),
    ]);
  });
});

describe("a field typed into in the Inspector", () => {
  const fieldUpdate = BRIDGE.slice(
    BRIDGE.indexOf('"morph:storefront-preview-update-selection-field"'),
  );

  it("renders text through the Theme's content(), not into the element", () => {
    // Writing it into the element shows it unchanged, and takes the node from
    // React, which then keeps updating one that is no longer on the page.
    expect(fieldUpdate).not.toContain("target.textContent = message.value");
    expect(fieldUpdate).toContain("updatePreviewContent(");
    expect(fieldUpdate).toContain("refreshPreviewContent();");
  });

  it("keeps the selection on the field across the refresh", () => {
    const refresh = BRIDGE.slice(
      BRIDGE.indexOf("function refreshPreviewContent()"),
      BRIDGE.indexOf("let selectionEnabled"),
    );
    expect(refresh).toContain("restoreSelectedTarget(lastRestoreTarget);");
  });
});

describe("answering the editor's request for a route", () => {
  type Router = { navigate: (to: unknown) => Promise<void> } | undefined;
  /** The bridge's route handler, run with stand-ins for the page around it. */
  function routeHandler(options: {
    router: Router;
    matched: () => string | undefined;
    /** The last report listed nothing, and no route was applied yet. */
    structureOwed?: boolean;
  }) {
    const source = BRIDGE.slice(
      BRIDGE.indexOf("function answerRouteRequest"),
      BRIDGE.indexOf("function clearSelectionAttributes"),
    );
    const steps: string[] = [];
    const posted: unknown[] = [];
    const attributes: Record<string, string> = {};
    const timers: Array<() => void> = [];
    const apply = new Function(
      "window",
      "document",
      "channel",
      "postPreviewToEditorMessage",
      "inlineEditor",
      "selectedItem",
      "hoveredItem",
      "syncDragHandle",
      "drawOverlays",
      "restoreSelectedSection",
      "reportStructure",
      "currentRoutePattern",
      // A Start page: no document navigation declared
      // (theme-preview-bridge-document-navigation.test.ts has the other).
      "documentNavigation",
      "syncFrameNavigationEpoch",
      "scheduleStructureReport",
      `let appliedRoutePath = null; let pageStructureOwed = ${options.structureOwed === true};\n` +
        source +
        "; return applyEditorRoute;",
    )(
      {
        __morphPreviewRouter: options.router,
        setTimeout: (callback: () => void) => timers.push(callback),
      },
      {
        getElementById: () => ({
          setAttribute: (name: string, value: string) => {
            attributes[name] = value;
          },
        }),
      },
      { targetOrigin: "http://localhost:3000", previewSession: "session" },
      (message: unknown) => {
        steps.push("answer");
        posted.push(message);
      },
      { finish: () => steps.push("finish-inline") },
      null,
      null,
      () => {},
      () => {},
      () => {},
      () => steps.push("structure"),
      options.matched,
      false,
      () => 0,
      () => steps.push("structure-again"),
    ) as (message: Record<string, unknown>) => void;
    return { apply, steps, posted, attributes, timers };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("reports a page that listed nothing once more, after its answer", async () => {
    const page = routeHandler({
      router: { navigate: async () => {} },
      matched: () => "/levels",
      structureOwed: true,
    });
    page.apply({ routePath: "/levels", routeRequestId: 1 });
    await settle();
    expect(page.steps.slice(-2)).toEqual(["answer", "structure-again"]);
  });

  it("answers once the router has arrived, with the route it matched", async () => {
    let arrive!: () => void;
    const navigate = vi.fn(
      (_to: unknown) =>
        new Promise<void>((resolve) => {
          arrive = resolve;
        }),
    );
    let matched: string | undefined = "/";
    const page = routeHandler({ router: { navigate }, matched: () => matched });
    page.apply({ routePath: "/inline-reload-defer", routeRequestId: 3 });
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/inline-reload-defer",
      replace: true,
    });
    expect(page.attributes["data-morph-route-path"]).toBe(
      "/inline-reload-defer",
    );
    await settle();
    // Still on the way: nothing is said about where it is.
    expect(page.posted).toEqual([]);
    matched = "/inline-reload-defer";
    arrive();
    await settle();
    expect(page.posted).toEqual([
      {
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 3,
        routePath: "/inline-reload-defer",
        status: "applied",
      },
    ]);
    expect(page.steps).toEqual(["finish-inline", "structure", "answer"]);
  });

  it("says where it is when the navigation failed, never null", async () => {
    const navigate = vi.fn(() => Promise.reject(new Error("no route")));
    const page = routeHandler({ router: { navigate }, matched: () => "/" });
    page.apply({ routePath: "/inline-reload-defer", routeRequestId: 4 });
    await settle();
    expect(page.posted).toEqual([
      {
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 4,
        routePath: "/",
        status: "applied",
      },
    ]);
  });

  it("does not answer with a router that matched no route", async () => {
    const navigate = vi.fn(() => Promise.resolve());
    const page = routeHandler({
      router: { navigate },
      matched: () => undefined,
    });
    page.apply({ routePath: "/missing", routeRequestId: 5 });
    await settle();
    expect(page.posted).toEqual([]);
  });

  it("answers null at once without a router: it stays on its one page", async () => {
    const page = routeHandler({ router: undefined, matched: () => undefined });
    page.apply({ routePath: "/inline-reload-defer", routeRequestId: 6 });
    expect(page.posted).toEqual([
      {
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 6,
        routePath: null,
        status: "applied",
      },
    ]);
    expect(page.steps).toEqual(["answer"]);
    expect(page.timers).toEqual([]);
  });

  it("answers nothing to a request that carries no id", async () => {
    const navigate = vi.fn(() => Promise.resolve());
    const routed = routeHandler({
      router: { navigate },
      matched: () => "/about",
    });
    routed.apply({ routePath: "/about" });
    const plain = routeHandler({ router: undefined, matched: () => undefined });
    plain.apply({ routePath: "/about" });
    await settle();
    expect(routed.posted).toEqual([]);
    expect(plain.posted).toEqual([]);
  });

  it("is what the page's message listener runs for set-route", () => {
    const listener = BRIDGE.slice(
      BRIDGE.indexOf('window.addEventListener("message"'),
    );
    expect(listener).toContain(
      'if (message?.type === "morph:storefront-preview-set-route") {\n      applyEditorRoute(message);',
    );
  });
});

describe("the document id a preview page's messages carry (C5, A1)", () => {
  type Node = {
    type: string;
    start: number;
    end: number;
    [key: string]: unknown;
  };
  const protocol = GENERATED_PREVIEW_BRIDGE_SOURCES.find(
    (module) => module.path === "src/morph/preview/preview-runtime.ts",
  )!.content;
  const ast = parse(protocol, { sourceType: "module", plugins: ["typescript"] })
    .program as unknown as Node & { body: Node[] };

  function walk(
    root: Node,
    visit: (node: Node, ancestors: readonly Node[]) => void,
  ) {
    const stack: Node[] = [];
    const go = (node: Node) => {
      visit(node, stack);
      stack.push(node);
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "extra") continue;
        for (const child of Array.isArray(value) ? value : [value]) {
          if (
            child &&
            typeof child === "object" &&
            typeof (child as Node).type === "string"
          ) {
            go(child as Node);
          }
        }
      }
      stack.pop();
    };
    go(root);
  }
  const functionName = (node: Node) =>
    node.type === "FunctionDeclaration"
      ? ((node.id as Node | null)?.name as string)
      : null;

  it("is minted in the copied protocol, held at module level and set only by its one minting function", () => {
    const held = ast.body.filter(
      (node) =>
        node.type === "VariableDeclaration" &&
        (node.declarations as Node[]).some(
          (declaration) => (declaration.id as Node).name === "documentIdentity",
        ),
    );
    expect(held).toHaveLength(1);
    const assignedIn: (string | null)[] = [];
    walk(ast, (node, ancestors) => {
      if (
        node.type === "AssignmentExpression" &&
        (node.left as Node).type === "Identifier" &&
        (node.left as Node).name === "documentIdentity"
      ) {
        assignedIn.push(
          ancestors
            .map(functionName)
            .filter((name) => name !== null)
            .at(-1) ?? null,
        );
      }
    });
    expect(assignedIn).toEqual(["documentPreviewIdentity"]);
    let mint: Node | null = null;
    walk(ast, (node) => {
      if (functionName(node) === "documentPreviewIdentity") mint = node;
    });
    expect(mint).not.toBeNull();
    const mintText = protocol.slice(mint!.start, mint!.end);
    // Not randomUUID: a preview served over plain HTTP is no secure context.
    expect(mintText).toContain("crypto.getRandomValues(");
    expect(mintText).not.toContain("randomUUID");
  });

  it("is stamped by the one frame→editor poster, so every message the bridge sends carries it", () => {
    let poster: Node | null = null;
    walk(ast, (node) => {
      if (functionName(node) === "postPreviewToEditorMessage") poster = node;
    });
    expect(poster).not.toBeNull();
    const text = protocol.slice(poster!.start, poster!.end);
    expect(text).toContain("previewDocument: documentPreviewIdentity()");
  });

  it("comes from one module instance per page: the bridge and the content module import the same copy", () => {
    expect(BRIDGE).toContain('from "./preview/preview-runtime"');
    expect(themePreviewContentModuleSource()).toContain(
      'from "./preview/preview-runtime"',
    );
    expect(BRIDGE).not.toContain("previewDocument");
  });
});

describe("the ping a ready is confirmed with (C5 option A)", () => {
  type Node = {
    type: string;
    start: number;
    end: number;
    [key: string]: unknown;
  };
  const ast = parse(BRIDGE, { sourceType: "module", plugins: ["typescript"] })
    .program as unknown as Node & { body: Node[] };
  const text = (node: Node) => BRIDGE.slice(node.start, node.end);

  function scheduleReady(navigation: boolean, state: DocumentReadyState, hydrated = false) {
    const block = ast.body.find(
      (node) => node.type === "IfStatement" && text(node.test as Node) === "channel",
    ) as Node & { consequent: { body: Node[] } };
    const schedule = block.consequent.body.find(
      (node) => node.type === "IfStatement" && text(node).includes("queueMicrotask(reportReady)"),
    )!;
    const ready = vi.fn();
    const redraw = vi.fn();
    const win = Object.assign(new EventTarget(), {
      __morphPreviewRouter: hydrated,
      $_TSR: { hydrated },
      requestAnimationFrame: (callback: () => void) => queueMicrotask(callback),
    });
    const doc = Object.assign(new EventTarget(), { readyState: state });
    new Function(
      "window", "document", "documentNavigation", "reportReady", "drawOverlays",
      "selectedItem", "hoveredItem", text(schedule),
    )(win, doc, navigation, ready, redraw, {}, null);
    return { win, doc, ready, redraw };
  }

  it("enables the parsed Astro page before slow assets finish and redraws without a second ready", async () => {
    const { win, ready, redraw } = scheduleReady(true, "interactive");
    await Promise.resolve();
    expect(ready).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("load"));
    await Promise.resolve();
    expect(redraw).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("coalesces asset changes into one redraw and releases the listeners on load", async () => {
    const { win, doc, redraw } = scheduleReady(true, "interactive");
    doc.dispatchEvent(new Event("load"));
    doc.dispatchEvent(new Event("error"));
    await Promise.resolve();
    expect(redraw).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("load"));
    await Promise.resolve();
    doc.dispatchEvent(new Event("load"));
    await Promise.resolve();
    expect(redraw).toHaveBeenCalledTimes(2);
  });

  it("keeps the load gate for a still-parsing document and an unhydrated router", async () => {
    for (const page of [scheduleReady(true, "loading"), scheduleReady(false, "interactive")]) {
      await Promise.resolve();
      expect(page.ready).not.toHaveBeenCalled();
      page.win.dispatchEvent(new Event("load"));
      expect(page.ready).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps immediate readiness after load or Start hydration", async () => {
    for (const page of [scheduleReady(true, "complete"), scheduleReady(false, "interactive", true)]) {
      await Promise.resolve();
      expect(page.ready).toHaveBeenCalledTimes(1);
      page.win.dispatchEvent(new Event("load"));
      expect(page.ready).toHaveBeenCalledTimes(1);
    }
  });

  it("answers it from a listener added at module evaluation, before the ready is scheduled, through the protocol's poster", () => {
    // Both are statements of the one top-level `if (channel) { ... }`
    // block, run once when the module is evaluated: no function between.
    const block = ast.body.find(
      (node) =>
        node.type === "IfStatement" && text(node.test as Node) === "channel",
    ) as (Node & { consequent: { body: Node[] } }) | undefined;
    expect(block).toBeDefined();
    const body = block!.consequent.body;
    const pingListener = body.findIndex(
      (node) =>
        node.type === "ExpressionStatement" &&
        text(node).startsWith('window.addEventListener("message"') &&
        text(node).includes('"morph:storefront-preview-ping"'),
    );
    const readySchedule = body.findIndex(
      (node) =>
        node.type === "IfStatement" &&
        text(node).includes("queueMicrotask(reportReady)"),
    );
    expect(pingListener).toBeGreaterThanOrEqual(0);
    expect(readySchedule).toBeGreaterThan(pingListener);
    const listener = text(body[pingListener]!);
    const pong = listener.slice(
      listener.indexOf('"morph:storefront-preview-ping"'),
    );
    // The answer goes out through the one poster, which stamps this
    // document's id on it (`postPreviewToEditorMessage`). The answer itself
    // is `previewPong`'s, which says when the document is reloading.
    expect(pong).toMatch(
      /postPreviewToEditorMessage\(\s*previewPong\(message\.heartbeatId\),\s*channel,?\s*\)/,
    );
  });
});

describe("a field outside every section (the page stand-in)", () => {
  it("is resolved by the shared rule, for every pointer that selects", () => {
    // Click, double click and hover all ask the same question, so a field
    // the click selects is the one the pointer rings and the one a double
    // click refuses with the editor's message.
    expect(BRIDGE).toContain("function selectableAt(target)");
    expect(BRIDGE).toContain("resolvePageStandIn(target, {");
    expect(BRIDGE).toContain("owns: overlays?.owns,");
    expect(BRIDGE.match(/selectableAt\(event\.target\)/g)).toHaveLength(2);
    expect(BRIDGE).toContain("const item = selectableAt(target);");
  });

  it("is named only for the route this document applied and answered", () => {
    // Cleared the moment a new request arrives; set only together with the
    // answer the editor checks, to the route the editor asked for.
    expect(BRIDGE).toContain("appliedRoutePath = null;");
    expect(BRIDGE).toContain(
      'appliedRoutePath = message.routePath ?? "/";\n          answerRouteRequest(message.routeRequestId, routePath, "applied");',
    );
  });

  it("travels with the copied resolution, never a second one", () => {
    const dom = GENERATED_PREVIEW_BRIDGE_SOURCES.find(
      (module) => module.path === "src/morph/preview/preview-runtime.ts",
    );
    expect(dom?.content).toContain("function resolvePageStandIn(");
  });

  it("rebinds a replaced stand-in by identity after the route has no section root", () => {
    const restore = BRIDGE.slice(
      BRIDGE.indexOf("function restoreSelectedTarget"),
      BRIDGE.indexOf("function selectableAt"),
    );
    expect(restore).toContain(
      "findPreviewSelectionRestoreElement(\n      document.documentElement,",
    );
    expect(restore).toContain("resolvePageStandIn(restoredPageElement, {");
    expect(restore).toContain("target.sectionId === appliedRoutePath");

    const dom = GENERATED_PREVIEW_BRIDGE_SOURCES.find(
      (module) => module.path === "src/morph/preview/preview-runtime.ts",
    );
    expect(dom?.content).toContain(
      "function findPreviewSelectionRestoreElement(",
    );
  });
});

describe("Start and container bridge presentation ack", () => {
  it("advertises section-presentation-ack-v1 in BRIDGE_CAPABILITIES", () => {
    expect(BRIDGE).toContain('"section-presentation-ack-v1"');
  });

  it("defers section-presentation-ack until router.invalidate and DOM commit complete, and supersedes older tokens", () => {
    expect(BRIDGE).toContain(
      "morph:storefront-preview-section-presentation-ack",
    );
    expect(BRIDGE).toContain("pendingPresentationTokens");
    expect(BRIDGE).toContain('reason: "superseded"');
    expect(BRIDGE).toContain('reason: "section-missing"');
    expect(BRIDGE).toContain("flushEarlyPresentationTokens");
  });

  it("emits section-presentation-ack accepted by parsePreviewToEditorEnvelope and rejects legacy flattened payload", () => {
    const fnSource = BRIDGE.slice(
      BRIDGE.indexOf("function postPresentationAck("),
      BRIDGE.indexOf("function queuePresentationToken("),
    );
    const posted: Record<string, unknown>[] = [];
    const postPreviewToEditorMessage = (
      payload: Record<string, unknown>,
      channel: { sessionId: string },
    ) => {
      posted.push({
        ...payload,
        previewSession: channel.sessionId,
      });
    };
    const channel = {
      editorOrigin: "http://localhost:3000",
      sessionId: "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e",
    };
    const postPresentationAck = new Function(
      "channel",
      "postPreviewToEditorMessage",
      `${fnSource}\nreturn postPresentationAck;`,
    )(channel, postPreviewToEditorMessage) as (
      token: Record<string, unknown>,
      status: string,
      reason?: string,
    ) => void;

    const token = {
      workspaceKey: "storefront-1:theme-1",
      templateId: "template-1",
      routePath: "/",
      sectionId: "hero",
      documentBasis: { kind: "existing", draftGeneration: 1 },
      overlayRevision: 3,
      presentationRevision: 1,
      operationId: "op-1",
    };

    postPresentationAck(token, "applied");
    postPresentationAck(token, "not-applied", "superseded");
    postPresentationAck(token, "not-applied", "section-missing");

    const expectedOrigin = "https://preview.morph.test";
    const expectedSource = {} as MessageEventSource;
    const security = {
      expectedOrigin,
      expectedSource,
      previewSession: channel.sessionId,
    };
    const parse = (data: unknown) =>
      parsePreviewToEditorEnvelope(
        {
          data,
          origin: expectedOrigin,
          source: expectedSource,
        } as unknown as MessageEvent<unknown>,
        security,
      );

    expect(posted).toHaveLength(3);
    expect(parse(posted[0])?.message).toEqual({
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: "op-1",
      status: "applied",
      token,
    });
    expect(parse(posted[1])?.message).toEqual({
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: "op-1",
      status: "not-applied",
      reason: "superseded",
      token,
    });
    expect(parse(posted[2])?.message).toEqual({
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: "op-1",
      status: "not-applied",
      reason: "section-missing",
      token,
    });

    const legacyFlattened = {
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: token.operationId,
      sectionId: token.sectionId,
      routePath: token.routePath,
      revision: 3,
      status: "applied",
      previewSession: channel.sessionId,
    };
    expect(parse(legacyFlattened)).toBeNull();
  });

  it("skips router invalidation and hidden-attribute mutation when updatePreviewContent reports no change", () => {
    const updateHandler = BRIDGE.slice(
      BRIDGE.indexOf(
        'if (message?.type === "morph:storefront-preview-update-section-props")',
      ),
      BRIDGE.indexOf(
        'if (message?.type === "morph:storefront-preview-set-section-order")',
      ),
    );
    expect(updateHandler).toContain("const changed = updatePreviewContent(");
    expect(updateHandler).toContain("if (changed)");
    expect(updateHandler).toContain("!isContentRefreshPending()");
  });

  it("withdraws applied presentation acks only for the current route during client-side navigation", () => {
    const withdrawFn = BRIDGE.slice(
      BRIDGE.indexOf("function withdrawAppliedPresentationAcks("),
      BRIDGE.indexOf("function flushEarlyPresentationTokens("),
    );
    expect(withdrawFn).toContain("token.routePath !== currentRoute");
  });

  it("defers flushing pending presentation tokens when a newer refreshPreviewContent is queued while an older invalidate is in flight", async () => {
    const refreshSource = BRIDGE.slice(
      BRIDGE.indexOf("let contentRefreshScheduled = false;"),
      BRIDGE.indexOf("// Off until the editor asks for it,"),
    );
    const pendingPresentationTokens = new Map<
      string,
      { sectionId: string; enabled: boolean; token: { operationId: string } }
    >();
    const flushed: string[] = [];
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    let invalidateCall = 0;
    const windowObj = {
      __morphPreviewRouter: {
        invalidate: () => {
          invalidateCall += 1;
          if (invalidateCall === 1) {
            return new Promise<void>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return new Promise<void>((resolve) => {
            resolveSecond = resolve;
          });
        },
      },
    };
    const rafQueue: FrameRequestCallback[] = [];
    const requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    const flushRaf = async () => {
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!;
        next(0);
        await Promise.resolve();
      }
    };
    const flushPendingPresentationTokens = () => {
      for (const [sectionId, entry] of pendingPresentationTokens.entries()) {
        flushed.push(`${sectionId}:${entry.token.operationId}`);
        pendingPresentationTokens.delete(sectionId);
      }
    };
    const refreshPreviewContent = new Function(
      "window",
      "requestAnimationFrame",
      "pendingPresentationTokens",
      "flushPendingPresentationTokens",
      "postPresentationAck",
      "restoreSelectedTarget",
      "restoreSelectedSection",
      "reportStructure",
      "drawOverlays",
      "selectionEnabled",
      "lastRestoreTarget",
      "selectedSectionId",
      `${refreshSource}\nreturn refreshPreviewContent;`,
    )(
      windowObj,
      requestAnimationFrame,
      pendingPresentationTokens,
      flushPendingPresentationTokens,
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      false,
      null,
      null,
    ) as () => void;

    pendingPresentationTokens.set("hero", {
      sectionId: "hero",
      enabled: true,
      token: { operationId: "op-1" },
    });
    refreshPreviewContent();
    await flushRaf();
    expect(invalidateCall).toBe(1);

    // Newer token arrives while the first router.invalidate is still in flight.
    pendingPresentationTokens.set("hero", {
      sectionId: "hero",
      enabled: true,
      token: { operationId: "op-2" },
    });
    refreshPreviewContent();
    await flushRaf();
    expect(invalidateCall).toBe(2);

    // First invalidate finishes with stale DOM: must NOT flush op-2 yet.
    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();
    await flushRaf();
    expect(flushed).toEqual([]);
    expect(pendingPresentationTokens.has("hero")).toBe(true);

    // Second invalidate finishes with updated DOM: flushes op-2.
    resolveSecond();
    await Promise.resolve();
    await Promise.resolve();
    await flushRaf();
    expect(flushed).toEqual(["hero:op-2"]);
  });

  it("flushes op-2 without getting stuck when the second router.invalidate resolves before the first", async () => {
    const refreshSource = BRIDGE.slice(
      BRIDGE.indexOf("let contentRefreshScheduled = false;"),
      BRIDGE.indexOf("// Off until the editor asks for it,"),
    );

    const flushed: string[] = [];
    const acks: Array<{
      operationId: string;
      status: string;
      reason?: string;
    }> = [];
    const pendingPresentationTokens = new Map<
      string,
      { sectionId: string; enabled: boolean; token: { operationId: string } }
    >();
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    let invalidateCall = 0;
    const windowObj = {
      __morphPreviewRouter: {
        invalidate: () => {
          invalidateCall += 1;
          if (invalidateCall === 1) {
            return new Promise<void>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return new Promise<void>((resolve) => {
            resolveSecond = resolve;
          });
        },
      },
    };
    const rafQueue: FrameRequestCallback[] = [];
    const requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    const flushRaf = async () => {
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!;
        next(0);
        await Promise.resolve();
      }
    };
    const flushPendingPresentationTokens = () => {
      for (const [sectionId, entry] of pendingPresentationTokens.entries()) {
        flushed.push(`${sectionId}:${entry.token.operationId}`);
        pendingPresentationTokens.delete(sectionId);
      }
    };
    const refreshPreviewContent = new Function(
      "window",
      "requestAnimationFrame",
      "pendingPresentationTokens",
      "flushPendingPresentationTokens",
      "postPresentationAck",
      "restoreSelectedTarget",
      "restoreSelectedSection",
      "reportStructure",
      "drawOverlays",
      "selectionEnabled",
      "lastRestoreTarget",
      "selectedSectionId",
      `${refreshSource}\nreturn refreshPreviewContent;`,
    )(
      windowObj,
      requestAnimationFrame,
      pendingPresentationTokens,
      flushPendingPresentationTokens,
      (token: { operationId: string }, status: string, reason?: string) => {
        acks.push({ operationId: token.operationId, status, reason });
      },
      () => {},
      () => {},
      () => {},
      () => {},
      false,
      null,
      null,
    ) as () => void;

    pendingPresentationTokens.set("hero", {
      sectionId: "hero",
      enabled: true,
      token: { operationId: "op-1" },
    });
    refreshPreviewContent();
    await flushRaf();
    expect(invalidateCall).toBe(1);

    pendingPresentationTokens.set("hero", {
      sectionId: "hero",
      enabled: true,
      token: { operationId: "op-2" },
    });
    refreshPreviewContent();
    await flushRaf();
    expect(invalidateCall).toBe(2);

    // Second invalidate finishes BEFORE first: must wait for first to drain (not flush early).
    resolveSecond();
    await Promise.resolve();
    await Promise.resolve();
    await flushRaf();
    expect(flushed).toEqual([]);
    expect(pendingPresentationTokens.has("hero")).toBe(true);

    // First invalidate now finishes: op-2 must flush and NOT be left stuck forever.
    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();
    await flushRaf();
    expect(flushed).toEqual(["hero:op-2"]);
    expect(acks).toEqual([]);
  });

  it("does not clear op-2 or fail when an older router.invalidate rejects after the newer one resolves", async () => {
    const refreshSource = BRIDGE.slice(
      BRIDGE.indexOf("let contentRefreshScheduled = false;"),
      BRIDGE.indexOf("// Off until the editor asks for it,"),
    );

    const flushed: string[] = [];
    const acks: Array<{
      operationId: string;
      status: string;
      reason?: string;
    }> = [];
    const pendingPresentationTokens = new Map<
      string,
      { sectionId: string; enabled: boolean; token: { operationId: string } }
    >();
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: () => void;
    let invalidateCall = 0;
    const windowObj = {
      __morphPreviewRouter: {
        invalidate: () => {
          invalidateCall += 1;
          if (invalidateCall === 1) {
            return new Promise<void>((_, reject) => {
              rejectFirst = reject;
            });
          }
          return new Promise<void>((resolve) => {
            resolveSecond = resolve;
          });
        },
      },
    };
    const rafQueue: FrameRequestCallback[] = [];
    const requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    const flushRaf = async () => {
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!;
        next(0);
        await Promise.resolve();
      }
    };
    const flushPendingPresentationTokens = () => {
      for (const [sectionId, entry] of pendingPresentationTokens.entries()) {
        flushed.push(`${sectionId}:${entry.token.operationId}`);
        pendingPresentationTokens.delete(sectionId);
      }
    };
    const refreshPreviewContent = new Function(
      "window",
      "requestAnimationFrame",
      "pendingPresentationTokens",
      "flushPendingPresentationTokens",
      "postPresentationAck",
      "restoreSelectedTarget",
      "restoreSelectedSection",
      "reportStructure",
      "drawOverlays",
      "selectionEnabled",
      "lastRestoreTarget",
      "selectedSectionId",
      `${refreshSource}\nreturn refreshPreviewContent;`,
    )(
      windowObj,
      requestAnimationFrame,
      pendingPresentationTokens,
      flushPendingPresentationTokens,
      (token: { operationId: string }, status: string, reason?: string) => {
        acks.push({ operationId: token.operationId, status, reason });
      },
      () => {},
      () => {},
      () => {},
      () => {},
      false,
      null,
      null,
    ) as () => void;

    pendingPresentationTokens.set("hero", {
      sectionId: "hero",
      enabled: true,
      token: { operationId: "op-1" },
    });
    refreshPreviewContent();
    await flushRaf();

    pendingPresentationTokens.set("hero", {
      sectionId: "hero",
      enabled: true,
      token: { operationId: "op-2" },
    });
    refreshPreviewContent();
    await flushRaf();

    // Newer invalidate succeeds first.
    resolveSecond();
    await Promise.resolve();
    await Promise.resolve();
    await flushRaf();
    expect(flushed).toEqual([]);

    // Older invalidate rejects afterwards: must NOT post not-applied for op-2; op-2 still flushes.
    rejectFirst(new Error("stale failure"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await flushRaf();
    expect(acks).toEqual([]);
    expect(flushed).toEqual(["hero:op-2"]);
  });
});

describe("the bridge's ready says when its document began loading", () => {
  function cutFunction(name: string) {
    const start = BRIDGE.indexOf(`function ${name}(`);
    expect(start, name).toBeGreaterThan(-1);
    const end = BRIDGE.indexOf("\n}\n", start);
    return BRIDGE.slice(start, end + 2);
  }
  function readyPosted(performance: unknown) {
    const posted: Array<Record<string, unknown>> = [];
    new Function(
      "channel",
      "servedInstanceReport",
      "postPreviewToEditorMessage",
      "reportStructure",
      "window",
      "BRIDGE_CAPABILITIES",
      "performance",
      `let bootstrapNonce = null; ${cutFunction("readyDocumentStartedAt")}\n${cutFunction("reportReady")}\nreportReady();`,
    )(
      { targetOrigin: "http://localhost:3000", previewSession: "s" },
      () => null,
      (message: Record<string, unknown>) => posted.push(message),
      () => {},
      { dispatchEvent: () => true },
      [],
      performance,
    );
    return posted[0]!;
  }

  it("carries the document's navigation start, as the browser's clock gives it", () => {
    expect(readyPosted({ timeOrigin: 1_796_800_000_123.4 })).toMatchObject({
      type: "morph:storefront-preview-ready",
      documentStartedAt: 1_796_800_000_123.4,
    });
  });

  it.each([
    ["no clock", undefined],
    ["no navigation start", {}],
    ["one that is not a time", { timeOrigin: Number.NaN }],
    ["one that is not positive", { timeOrigin: 0 }],
  ])("names none where the page has %s", (_label, performance) => {
    expect(readyPosted(performance)).not.toHaveProperty("documentStartedAt");
  });
});
