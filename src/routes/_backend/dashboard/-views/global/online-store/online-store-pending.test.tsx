import {
  ThemePreviewPlaceholderDesktop,
  ThemePreviewPlaceholderMobile,
} from "@/components/storefront/theme-preview-placeholder";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import OnlineStorePendingView from "./online-store-pending";

it("already shows the page and its phone version while the site is looked up", () => {
  const html = renderToStaticMarkup(<OnlineStorePendingView />);
  for (const drawing of [
    <ThemePreviewPlaceholderDesktop className="size-full" />,
    <ThemePreviewPlaceholderMobile className="size-full" />,
  ]) {
    expect(html).toContain(renderToStaticMarkup(drawing));
  }
});
