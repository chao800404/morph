import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeFileDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { buildFileTree } from "@/lib/storefront/theme-file-tree";
import { EditorCodeWorkspace } from "./editor-code-workspace";

const dndMocks = vi.hoisted(() => ({
  dragRefById: new Map<string, ReturnType<typeof vi.fn>>(),
  dropRefById: new Map<string, ReturnType<typeof vi.fn>>(),
}));

vi.mock("@dnd-kit/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/react")>();
  return {
    ...actual,
    useDraggable: (opts: { id: string }) => {
      let ref = dndMocks.dragRefById.get(opts.id);
      if (!ref) {
        ref = vi.fn();
        dndMocks.dragRefById.set(opts.id, ref);
      }
      return { ref, isDragging: false };
    },
    useDroppable: (opts: { id: string }) => {
      let ref = dndMocks.dropRefById.get(opts.id);
      if (!ref) {
        ref = vi.fn();
        dndMocks.dropRefById.set(opts.id, ref);
      }
      return { ref, isDropTarget: false };
    },
  };
});

vi.mock("./editor-code-language-support", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./editor-code-language-support")>()),
  configureThemeTypeScript: vi.fn(),
  disposeThemeWorkspaceModels: vi.fn(),
  ensureThemeWorkspaceModels: vi.fn(),
  registerTailwindCompletionProvider: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("@monaco-editor/react", () => ({
  default: () => <textarea aria-label="Code editor" />,
}));

const heroFile: StorefrontThemeFileDTO = {
  id: "file-hero",
  storefrontId: "store-1",
  themeId: "theme-1",
  path: "src/components/Hero.tsx",
  content: "export const a = 1;",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

beforeEach(() => {
  dndMocks.dragRefById.clear();
  dndMocks.dropRefById.clear();
});

describe("EditorCodeWorkspace FolderRow ref stability", () => {
  it("does not detach or re-attach folder drag/drop refs when the workspace re-renders", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = buildFileTree([heroFile]);
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EditorCodeWorkspace
          storefrontId="store-1"
          themeId="theme-1"
          files={[heroFile]}
          tree={tree}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("src")).toBeTruthy();
    const dragRef = dndMocks.dragRefById.get("path:src")!;
    const dropRef = dndMocks.dropRefById.get("folder:src")!;
    expect(dragRef).toHaveBeenCalledTimes(1);
    expect(dropRef).toHaveBeenCalledTimes(1);

    // Re-render with updated file DTO reference (simulating a save or query update).
    const updatedFile = { ...heroFile, version: 2 };
    rerender(
      <QueryClientProvider client={queryClient}>
        <EditorCodeWorkspace
          storefrontId="store-1"
          themeId="theme-1"
          files={[updatedFile]}
          tree={tree}
        />
      </QueryClientProvider>,
    );

    expect(dragRef).toHaveBeenCalledTimes(1);
    expect(dropRef).toHaveBeenCalledTimes(1);
    expect(dragRef).not.toHaveBeenCalledWith(null);
    expect(dropRef).not.toHaveBeenCalledWith(null);
  });
});
