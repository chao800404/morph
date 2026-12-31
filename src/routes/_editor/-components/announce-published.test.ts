import { beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const { announcePublished } = await import("./announce-published");

beforeEach(() => vi.clearAllMocks());

it("says a site with a domain is published", () => {
  announcePublished("Theme published", "example.com");
  expect(toast.success).toHaveBeenCalledWith("Theme published");
  expect(toast.warning).not.toHaveBeenCalled();
});

it("says nobody can open a site without a domain, and where to connect one", () => {
  announcePublished("Theme published", null);
  expect(toast.success).not.toHaveBeenCalled();
  const [title, options] = toast.warning.mock.calls[0]!;
  expect(title).toContain("cannot open");
  expect(options.action.label).toBe("Connect a domain");
});
