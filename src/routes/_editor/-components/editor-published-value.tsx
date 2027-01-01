import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo } from "react";
import { toast } from "sonner";

import {
  comparePublished,
  type PublishedSource,
} from "@/lib/storefront/ast/published-literal";
import { UsePublishedButton } from "./content-fields/content-field-controls";
import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";

/** The live release, and how a file of the Theme is read and written. */
export type PublishedContent = Readonly<{
  storefrontId: string;
  themeId: string;
  releaseId: string;
  /** The file as the fields were read from it. */
  shownSource: (path: string) => string | undefined;
  /** The newest one, ahead of a render. */
  readSource: (path: string) => string | undefined;
  commit: (edit: {
    path: string;
    before: string;
    after: string;
    label: string;
    shown: boolean;
  }) => unknown;
}>;

/** Null where nothing was published, or nothing can be written. */
export const PublishedContentContext = createContext<PublishedContent | null>(
  null,
);

const MAX_COMPARED = 12;
/** One file's fields share a comparison. */
const compared = new Map<
  string,
  Readonly<{ published: string; current: string; result: PublishedSource }>
>();

function compareOnce(path: string, published: string, current: string) {
  const held = compared.get(path);
  if (held?.published === published && held.current === current) {
    return held.result;
  }
  const result = comparePublished(published, current);
  compared.delete(path);
  compared.set(path, { published, current, result });
  if (compared.size > MAX_COMPARED) {
    compared.delete(compared.keys().next().value!);
  }
  return result;
}

/**
 * Brings one value of the source back to what the live site says. Shown only
 * for one that was changed since, and whose published value is known.
 */
export function UsePublishedValue({
  path,
  start,
  end,
  label,
  holds,
}: {
  path: string;
  start: number;
  end: number;
  label: string;
  /** Whether what stands there is still the value the field shows. */
  holds: (written: string) => boolean;
}) {
  const content = useContext(PublishedContentContext);
  return content ? (
    <PublishedValue {...{ content, path, start, end, label }} holds={holds} />
  ) : null;
}

function PublishedValue({
  content,
  path,
  start,
  end,
  label,
  holds,
}: Parameters<typeof UsePublishedValue>[0] & { content: PublishedContent }) {
  const { storefrontId, themeId, releaseId } = content;
  const { data: published } = useQuery(
    storefrontThemeQueries.publishedFile(
      storefrontId,
      themeId,
      releaseId,
      path,
    ),
  );
  const current = content.shownSource(path);
  const before = useMemo(
    () =>
      typeof published === "string" && current !== undefined
        ? compareOnce(path, published, current).at(start, end)
        : null,
    [current, end, path, published, start],
  );
  if (
    before === null ||
    current === undefined ||
    !holds(current.slice(start, end))
  ) {
    return null;
  }
  return (
    <UsePublishedButton
      label={label}
      value={before}
      onClick={() => {
        if (content.readSource(path) !== current) {
          toast.info("This file is being saved. Try again in a moment.");
          return;
        }
        content.commit({
          path,
          before: current,
          after: current.slice(0, start) + before + current.slice(end),
          label: `Published value · ${label}`,
          shown: false,
        });
      }}
    />
  );
}
