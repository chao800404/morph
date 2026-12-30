/** A page that answers with a server error in the version being published. */
export type FailingPage = Readonly<{ path: string; status: number }>;

/** Carried by a refused publish, so the editor can offer to publish anyway. */
export type PublishFailingPagesDetails = Readonly<{
  kind: "publish-failing-pages";
  pages: readonly FailingPage[];
}>;

export const PUBLISH_PAGES_FAILING = "PUBLISH_PAGES_FAILING";

export function failingPagesMessage(pages: readonly FailingPage[]): string {
  const list = pages.map(({ path, status }) => `${path} (${status})`).join(", ");
  return pages.length === 1
    ? `Not published: the page ${list} answers with a server error in the new version.`
    : `Not published: these pages answer with a server error in the new version: ${list}.`;
}
