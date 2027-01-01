import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type {
  PreviewEditableNode,
  PreviewSelectionRestoreTarget,
} from "@/lib/storefront/editor/preview-protocol";
import {
  createEditorSelectionDescriptor,
  EditorCodeModeSurface,
  useIdleCodePreload,
  EditorControls,
  EditorModeSurface,
} from "./visual-editor-shell";

describe("EditorModeSurface", () => {
  it("keeps both surfaces mounted while hiding and isolating the inactive one", () => {
    const { rerender } = render(
      <div className="grid">
        <EditorModeSurface active className="design-surface">
          <iframe data-testid="preview-frame" title="Preview" />
        </EditorModeSurface>
        <EditorModeSurface active={false} className="code-surface">
          <div data-testid="code-content" />
        </EditorModeSurface>
      </div>,
    );

    const frame = screen.getByTestId("preview-frame");
    const surfaces = document.querySelectorAll("[data-editor-mode-surface]");
    expect(surfaces).toHaveLength(2);
    expect(surfaces[0].classList.contains("hidden")).toBe(false);
    expect(surfaces[0].classList.contains("opacity-100")).toBe(true);
    expect(surfaces[0].classList.contains("z-10")).toBe(true);
    expect(surfaces[1].classList.contains("invisible")).toBe(true);
    expect(surfaces[1].classList.contains("opacity-0")).toBe(true);
    expect(surfaces[1].classList.contains("z-0")).toBe(true);
    expect(surfaces[1].hasAttribute("hidden")).toBe(false);
    expect(surfaces[0].getAttribute("aria-hidden")).toBe("false");
    expect(surfaces[1].getAttribute("aria-hidden")).toBe("true");
    expect(surfaces[1].hasAttribute("inert")).toBe(true);
    expect(surfaces[1].classList.contains("pointer-events-none")).toBe(true);

    rerender(
      <div className="grid">
        <EditorModeSurface active={false} className="design-surface">
          <iframe data-testid="preview-frame" title="Preview" />
        </EditorModeSurface>
        <EditorModeSurface active className="code-surface">
          <div data-testid="code-content" />
        </EditorModeSurface>
      </div>,
    );

    expect(screen.getByTestId("preview-frame")).toBe(frame);
    expect(surfaces[0].classList.contains("invisible")).toBe(true);
    expect(surfaces[0].classList.contains("opacity-0")).toBe(true);
    expect(surfaces[0].classList.contains("z-0")).toBe(true);
    expect(surfaces[0].hasAttribute("hidden")).toBe(false);
    expect(surfaces[1].classList.contains("invisible")).toBe(false);
    expect(surfaces[1].classList.contains("opacity-100")).toBe(true);
    expect(surfaces[1].classList.contains("z-10")).toBe(true);
    expect(surfaces[1].hasAttribute("hidden")).toBe(false);
    expect(surfaces[0].hasAttribute("inert")).toBe(true);
    expect(surfaces[1].hasAttribute("inert")).toBe(false);
    expect(surfaces[0].getAttribute("aria-hidden")).toBe("true");
    expect(surfaces[1].getAttribute("aria-hidden")).toBe("false");
  });
});

describe("EditorControls", () => {
  it("wraps and avoids clipping controls when the canvas is narrow", () => {
    const client = new QueryClient();
    const context = {
      storefront: {
        id: "store-1",
        name: "Store",
        domain: null,
        status: "published",
        activeReleaseId: null,
      },
      theme: {
        id: "theme-1",
        name: "Default",
        status: "draft",
        releaseGeneration: 1,
        framework: null,
        previewRuntime: null,
        activeRelease: null,
      },
      templates: [{ id: "index-1", type: "index", name: "Home" }],
    } as unknown as StorefrontThemeEditorDTO;
    render(
      <QueryClientProvider client={client}>
        <EditorControls
          context={context}
          isSelectionMode={false}
          onSelectionModeChange={vi.fn()}
          spacingOverlayMode="off"
          onSpacingOverlayModeChange={vi.fn()}
          onPreviewRuntimeChanged={vi.fn()}
          onOpenPreviewTab={vi.fn()}
          isCommentMode={false}
          onCommentModeChange={vi.fn()}
          zoom={<input aria-label="Canvas zoom percentage" />}
        />
      </QueryClientProvider>,
    );

    const toolbar = screen.getByRole("toolbar", {
      name: "Storefront canvas controls",
    });
    expect(toolbar.className).toContain("flex-wrap");
    expect(toolbar.className).toContain("justify-center");
    expect(toolbar.className).toContain("h-auto");
    expect(toolbar.className).toContain("min-h-10");
    expect(toolbar.className).toContain("overflow-visible");
    expect(
      screen.getByRole("button", { name: /Live Preview runtime/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open preview in new tab" }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Canvas zoom percentage")).toBeTruthy();
  });
});

describe("EditorCodeModeSurface", () => {
  it("can mount inertly before its first activation", () => {
    render(
      <EditorCodeModeSurface active={false} preload>
        <textarea data-testid="preloaded-code-buffer" defaultValue="draft" />
      </EditorCodeModeSurface>,
    );

    const buffer = screen.getByTestId("preloaded-code-buffer");
    const surface = buffer.closest("[data-editor-mode-surface]");
    expect(surface?.getAttribute("aria-hidden")).toBe("true");
    expect(surface?.hasAttribute("inert")).toBe(true);
  });

  it("mounts on first activation and preserves the same subtree afterwards", () => {
    const { rerender } = render(
      <EditorCodeModeSurface active={false}>
        <textarea data-testid="code-buffer" defaultValue="draft" />
      </EditorCodeModeSurface>,
    );

    expect(screen.queryByTestId("code-buffer")).toBeNull();

    rerender(
      <EditorCodeModeSurface active>
        <textarea data-testid="code-buffer" defaultValue="draft" />
      </EditorCodeModeSurface>,
    );
    const buffer = screen.getByTestId("code-buffer") as HTMLTextAreaElement;
    buffer.value = "dirty draft";

    rerender(
      <EditorCodeModeSurface active={false}>
        <textarea data-testid="code-buffer" defaultValue="draft" />
      </EditorCodeModeSurface>,
    );

    expect(screen.getByTestId("code-buffer")).toBe(buffer);
    expect(buffer.value).toBe("dirty draft");
  });
});

describe("createEditorSelectionDescriptor", () => {
  it("builds the immediate inspector selection from the tree target", () => {
    const target = {
      sectionId: "hero",
      nodeId: "hero-heading",
      fieldPath: "heading",
      fieldKey: "heading",
      isSection: false,
    } satisfies PreviewSelectionRestoreTarget;
    const node = {
      id: "hero:node:heading",
      parentId: null,
      sectionId: "hero",
      label: "Heading",
      kind: "heading",
      tagName: "h1",
      target,
    } satisfies PreviewEditableNode;

    expect(createEditorSelectionDescriptor(target, node, "hero")).toMatchObject(
      {
        sectionId: "hero",
        kind: "heading",
        componentType: "hero",
        tagName: "h1",
        fieldKey: "heading",
        fieldPath: "heading",
        isSection: false,
      },
    );
  });
});

it("fetches Code mode's files once the preview is shown and nothing else runs", () => {
  const idle: (() => void)[] = [];
  const cancel = vi.fn();
  vi.stubGlobal("requestIdleCallback", (run: () => void) => idle.push(run));
  vi.stubGlobal("cancelIdleCallback", cancel);
  const preload = vi.fn();
  function Host({ isReady }: { isReady: boolean }) {
    useIdleCodePreload(isReady, preload);
    return null;
  }
  const { rerender, unmount } = render(<Host isReady={false} />);
  expect(idle).toHaveLength(0);
  rerender(<Host isReady />);
  rerender(<Host isReady />);
  expect(idle).toHaveLength(1);
  expect(preload).not.toHaveBeenCalled();
  idle[0]!();
  expect(preload).toHaveBeenCalledTimes(1);
  unmount();
  expect(cancel).toHaveBeenCalledWith(1);
  vi.unstubAllGlobals();
});
