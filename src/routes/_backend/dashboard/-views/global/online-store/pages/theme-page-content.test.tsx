import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fns = vi.hoisted(() => ({
  get: vi.fn(),
  ensure: vi.fn(),
  update: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/server/storefront/storefront-pages.serverFn", () => ({
  getStorefrontThemePageContent: fns.get,
  getStorefrontPage: vi.fn(),
  listStorefrontPages: vi.fn(),
  listStorefrontPageRevisions: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-themes.serverFn", () => ({
  ensureStorefrontThemeRouteTemplate: fns.ensure,
  updateStorefrontThemeSectionProps: fns.update,
}));

import { ThemePageContent } from "./theme-page-content";

const page = (heading: string, draftGeneration: number) => ({
  success: true,
  message: "",
  data: {
    storefrontId: "s",
    themeId: "t",
    path: "/about",
    sourceGeneration: 4,
    template: { id: "tpl", draftGeneration },
    notice: null,
    sections: [
      {
        id: "team-intro",
        label: "Team intro",
        hidden: false,
        identity: "id",
        componentDigest: "digest",
        fields: [
          {
            key: "heading",
            definition: { type: "text", label: "Heading" },
            editable: true,
            value: heading,
            stored: true,
          },
          {
            key: "intro",
            definition: { type: "textarea", label: "Introduction" },
            editable: false,
            value: "From code",
            stored: false,
          },
        ],
      },
    ],
  },
});

const onClose = vi.fn();
const onOpenInEditor = vi.fn();
const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThemePageContent
        path="/about"
        title="About"
        onClose={onClose}
        onOpenInEditor={onOpenInEditor}
      />
    </QueryClientProvider>,
  );
const heading = () => screen.findByLabelText<HTMLInputElement>("Heading");
const save = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Save" });

beforeEach(() => {
  vi.clearAllMocks();
  fns.get.mockResolvedValue(page("Our team", 2));
  fns.update.mockResolvedValue({
    success: true,
    message: "",
    data: { draftGeneration: 3 },
  });
});

describe("the content form of a Theme page", () => {
  it("draws the declared fields and sends only what changed", async () => {
    mount();
    const input = await heading();
    expect(input.value).toBe("Our team");
    expect(
      screen.getByLabelText<HTMLTextAreaElement>("Introduction").disabled,
    ).toBe(true);
    expect(screen.getByText("Set in the page's code.")).toBeTruthy();
    expect(save().disabled).toBe(true);

    fireEvent.change(input, { target: { value: "Who we are" } });
    fireEvent.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fns.ensure).not.toHaveBeenCalled();
    expect(fns.update.mock.calls).toEqual([
      [
        {
          data: {
            storefrontId: "s",
            themeId: "t",
            templateId: "tpl",
            sectionId: "team-intro",
            props: { heading: "Who we are" },
            expectedDraftGeneration: 2,
            expectedSourceGeneration: 4,
            routePath: "/about",
            identity: "id",
            componentDigest: "digest",
          },
        },
      ],
    ]);
  });

  it("keeps what was typed when the page changed elsewhere, on top of the latest", async () => {
    fns.update.mockResolvedValueOnce({
      success: false,
      message: "moved",
      error: "TEMPLATE_DRAFT_CONFLICT",
    });
    mount();
    fireEvent.change(await heading(), { target: { value: "Mine" } });
    fns.get.mockResolvedValue(page("Theirs", 9));
    fireEvent.click(save());
    expect(await screen.findByText(/changed elsewhere/)).toBeTruthy();
    expect((await heading()).value).toBe("Mine");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fns.update.mock.calls[1]![0].data.expectedDraftGeneration).toBe(9);
  });

  it("says that nothing is declared, and still leads to the editor", async () => {
    const empty = page("", 1);
    empty.data.sections = [];
    fns.get.mockResolvedValue(empty);
    mount();
    expect(await screen.findByText("No content fields")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in editor" }));
    expect(onOpenInEditor).toHaveBeenCalledWith(empty.data);
  });
});
