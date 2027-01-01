// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", async (original) => ({ ...(await original<object>()), toast }));
vi.mock("@/server/storefront/storefront-comments.serverFn", () => ({
  createStorefrontCommentReply: vi.fn(),
  deleteStorefrontCommentThread: vi.fn(),
  resolveStorefrontCommentThread: vi.fn(async () => ({
    success: true,
    message: "ok",
    data: null,
  })),
}));

import { CommentThreadCard } from "./comment-thread-card";

type Props = Parameters<typeof CommentThreadCard>[0];

it("says a thread was resolved, though the list already shows it so", async () => {
  const author = { id: "u1", name: "Ada", image: null };
  const thread = {
    id: "thread-1",
    status: "open",
    author,
    comments: [],
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  const card = (status: string) => (
    <QueryClientProvider client={client}>
      <CommentThreadCard
        {...({
          storefrontId: "sf",
          themeId: "theme",
          thread: { ...thread, status },
          onClose: () => {},
        } as unknown as Props)}
      />
    </QueryClientProvider>
  );
  const client = new QueryClient();
  const { rerender } = render(card("open"));
  fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
  rerender(card("resolved"));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(toast.success).toHaveBeenCalledWith("Thread resolved");
});
