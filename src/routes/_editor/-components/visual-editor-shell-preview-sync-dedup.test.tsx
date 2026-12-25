import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { forwardRef } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { postEditorToPreviewMessage } from "@/lib/storefront/editor/preview-protocol";
import { useEditorWriteGateStore } from "@/lib/storefront/store/editor-write-gate-store";
import { useThemeWorkspaceStore } from "@/lib/storefront/store/theme-workspace-store";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { saveStorefrontThemeFile } from "@/server/storefront/storefront-theme-files.serverFn";
import { applyThemePreviewFiles } from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeFileQueries } from "../-queries/storefront-theme-files.queries";
import { themePreviewServerQueries } from "../-queries/theme-preview-server.queries";
import type { EditorCodeWorkspaceHandle } from "./editor-code-workspace";
import { VisualEditorShell } from "./visual-editor-shell";

vi.mock("@/server/storefront/storefront-theme-files.serverFn", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveStorefrontThemeFile: vi.fn(),
}));

vi.mock(
  "@/server/storefront/storefront-theme-preview-server.serverFn",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    applyThemePreviewFiles: vi.fn(),
    touchThemePreviewServer: vi.fn(async () => ({
      success: false,
      message: "not used",
    })),
    probeThemePreviewAddress: vi.fn(async () => ({
      success: true,
      message: "ok",
      data: { state: "unknown" },
    })),
  }),
);

vi.mock("@/lib/storefront/editor/preview-protocol", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  postEditorToPreviewMessage: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const HERO = "src/components/Hero.tsx";
const PREVIEW_ORIGIN = "https://preview.morph.test";
const heroWith = (className: string) =>
  `export function Hero() { return <section data-morph-node="section" className="${className}">x</section>; }`;
const ORIGINAL = heroWith("p-4");
const A = heroWith("p-4 text-a");
const scope = { storefrontId: "storefront-1", themeId: "theme-1" };

vi.mock("./editor-code-workspace", () => ({
  EditorCodeWorkspace: forwardRef<
    EditorCodeWorkspaceHandle,
    {
      onPreviewFilesChange?: (
        files: Array<{ path: string; content: string }>,
        options?: { resend?: string[] },
      ) => void;
      onSaveFile?: (
        path: string,
        content: string,
        options?: { codeEdit?: boolean },
      ) => Promise<unknown>;
    }
  >(function MockEditorCodeWorkspace(props, _ref) {
    return (
      <div>
        <button
          type="button"
          onClick={() => props.onPreviewFilesChange?.([{ path: HERO, content: A }])}
        >
          Preview draft A
        </button>
        <button
          type="button"
          onClick={() => void props.onSaveFile?.(HERO, A, { codeEdit: true })}
        >
          Save draft A
        </button>
        <button
          type="button"
          onClick={() =>
            props.onPreviewFilesChange?.([{ path: HERO, content: A }], {
              resend: [HERO],
            })
          }
        >
          Explicit resend A
        </button>
      </div>
    );
  }),
}));

const context = {
  previewChannel: {
    editorOrigin: "http://localhost:3000",
    sessionId: "5f0f0f6e-6c2e-4f1c-9a3e-0f9a2b7c1d4e",
  },
  storefront: { id: "storefront-1", name: "Store", domain: null, status: "active" },
  theme: { id: "theme-1", name: "Theme", sourceGeneration: 1 },
  templates: [
    {
      id: "template-1",
      type: "index",
      name: "Home",
      document: { version: 1, sections: [] },
      draftGeneration: 1,
      version: 1,
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let saved: { content: string; version: number; generation: number };
let saves: Array<{ content: string; answer: () => Promise<void> }>;
let applies: Array<{
  content: string | undefined;
  answer: (changed?: string[]) => Promise<void>;
}>;

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });

function postedMessages(type: string) {
  return vi
    .mocked(postEditorToPreviewMessage)
    .mock.calls.map(([, msg]) => msg)
    .filter((msg) => msg.type === type) as Array<{
    type: string;
    styleRevision: number;
    files?: Array<{ path: string; content: string }>;
  }>;
}

beforeEach(() => {
  saved = { content: ORIGINAL, version: 1, generation: 1 };
  saves = [];
  applies = [];
  vi.mocked(postEditorToPreviewMessage).mockClear();
  useThemeWorkspaceStore.setState({
    acceptedGenerations: {},
    observedGenerations: {},
    generations: {},
    workspaces: {},
    files: {},
    activeWorkspaceKey: null,
  });
  useThemeWorkspaceStore.getState().setBaseSourceGeneration(1, scope);
  useEditorWriteGateStore.setState({ gates: {} });
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(toast, "warning").mockImplementation(() => "");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.mocked(saveStorefrontThemeFile).mockImplementation(((request: {
    data: { content: string };
  }) => {
    const reply = deferred<unknown>();
    const content = request.data.content;
    saves.push({
      content,
      answer: async () => {
        saved = {
          content,
          version: saved.version + 1,
          generation: saved.generation + 1,
        };
        await act(async () => {
          reply.resolve({
            success: true,
            message: "Theme file saved",
            data: {
              id: "file-hero",
              storefrontId: "storefront-1",
              themeId: "theme-1",
              path: HERO,
              content,
              mimeType: "text/typescript",
              isEntry: false,
              version: saved.version,
              sourceGeneration: saved.generation,
              createdAt: "2026-10-17T00:00:00.000Z",
              updatedAt: "2026-10-17T00:00:00.000Z",
            },
          });
          await Promise.resolve();
        });
        await flush();
      },
    });
    return reply.promise;
  }) as never);
  vi.mocked(applyThemePreviewFiles).mockImplementation(((request: {
    data: { files: { path: string; content: string }[] };
  }) => {
    const reply = deferred<unknown>();
    const file = request.data.files.find((entry) => entry.path === HERO);
    applies.push({
      content: file?.content,
      answer: async (changed = file ? [HERO] : []) => {
        await act(async () => {
          reply.resolve({
            success: true,
            message: "Live Preview files written",
            data: {
              previewId: "preview-1",
              changed,
              unchanged: [],
              skipped: [],
            },
          });
          await Promise.resolve();
        });
        await flush();
      },
    });
    return reply.promise;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderCodeModeShell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(
    themePreviewServerQueries.forTheme("storefront-1", "theme-1").queryKey,
    {
      success: true,
      message: "Live Preview server ready",
      data: { url: `${PREVIEW_ORIGIN}/store/1/themes/1/preview` },
    } as never,
  );
  client.setQueryData(storefrontThemeFileQueries.tree("storefront-1", "theme-1").queryKey, {
    files: [
      {
        id: "file-hero",
        storefrontId: "storefront-1",
        themeId: "theme-1",
        path: HERO,
        content: ORIGINAL,
        mimeType: "text/typescript",
        isEntry: false,
        version: 1,
        createdAt: "2026-10-17T00:00:00.000Z",
        updatedAt: "2026-10-17T00:00:00.000Z",
      },
    ],
    tree: [
      {
        name: "src",
        path: "src",
        isDirectory: true,
        children: [
          {
            name: "components",
            path: "src/components",
            isDirectory: true,
            children: [{ name: "Hero.tsx", path: HERO, isDirectory: false }],
          },
        ],
      },
    ],
    sourceGeneration: 1,
    latestPublishedRevision: null,
  } as never);
  render(
    <QueryClientProvider client={client}>
      <VisualEditorShell
        context={context}
        search={
          {
            template: "index",
            templateId: "template-1",
            viewport: "desktop",
          } as StorefrontThemeEditorSearch
        }
        onSearchChange={vi.fn()}
      />
    </QueryClientProvider>,
  );
  act(() => {
    screen.getByRole("button", { name: "Code" }).click();
  });
  return {
    previewDraftButton: await screen.findByRole("button", { name: "Preview draft A" }),
    saveDraftButton: screen.getByRole("button", { name: "Save draft A" }),
    explicitResendButton: screen.getByRole("button", { name: "Explicit resend A" }),
  };
}

describe("VisualEditorShell preview sync deduplication", () => {
  it("skips the duplicate pre-save sync while the draft write is still in flight and announces the higher styleRevision", async () => {
    const { previewDraftButton, saveDraftButton } = await renderCodeModeShell();

    act(() => {
      previewDraftButton.click();
    });
    await waitFor(() => expect(applies).toHaveLength(1));
    expect(applies[0]!.content).toBe(A);
    const firstUpdates = postedMessages("morph:storefront-preview-update-theme-files");
    expect(firstUpdates).toHaveLength(1);
    const rev1 = firstUpdates[0]!.styleRevision;

    act(() => {
      saveDraftButton.click();
    });
    await waitFor(() => expect(saves).toHaveLength(1), { timeout: 5_000 });
    expect(saves[0]!.content).toBe(A);
    expect(applies).toHaveLength(1);

    const updates = postedMessages("morph:storefront-preview-update-theme-files");
    expect(updates).toHaveLength(2);
    const rev2 = updates[1]!.styleRevision;
    expect(rev2).toBeGreaterThan(rev1);

    // Nothing has been announced written before the in-flight write resolves.
    expect(postedMessages("morph:storefront-preview-theme-files-written")).toHaveLength(0);

    await applies[0]!.answer();

    const written = postedMessages("morph:storefront-preview-theme-files-written");
    expect(written).toHaveLength(1);
    expect(written[0]!.styleRevision).toBe(rev2);

    await saves[0]!.answer();
  }, 30_000);

  it("skips the duplicate pre-save sync when the identical draft write was already confirmed written", async () => {
    const { previewDraftButton, saveDraftButton } = await renderCodeModeShell();

    act(() => {
      previewDraftButton.click();
    });
    await waitFor(() => expect(applies).toHaveLength(1));
    await applies[0]!.answer();

    act(() => {
      saveDraftButton.click();
    });
    await waitFor(() => expect(saves).toHaveLength(1), { timeout: 5_000 });
    expect(saves[0]!.content).toBe(A);
    expect(applies).toHaveLength(1);

    const updates = postedMessages("morph:storefront-preview-update-theme-files");
    expect(updates).toHaveLength(2);

    await saves[0]!.answer();
  }, 30_000);

  it("still sends on explicit resend even when the same content and baseVersion were already written", async () => {
    const { previewDraftButton, explicitResendButton } = await renderCodeModeShell();

    act(() => {
      previewDraftButton.click();
    });
    await waitFor(() => expect(applies).toHaveLength(1));
    await applies[0]!.answer();

    act(() => {
      explicitResendButton.click();
    });
    await waitFor(() => expect(applies).toHaveLength(2));
    expect(applies[1]!.content).toBe(A);
    await applies[1]!.answer();
  }, 30_000);
});
