import type {
  StorefrontPageDocument,
  StorefrontPageStatus,
} from "@/db/storefront.schema";
import type { Metadata } from "@/db/json";

export interface StorefrontPageSummaryDTO {
  id: string;
  title: string;
  handle: string;
  status: StorefrontPageStatus;
  updatedAt: string;
}

/**
 * A page written in the active Theme's source, as the Pages list shows it.
 * `path` is its address; for a `dynamic` page (`/works/[slug]`) it is the
 * pattern, which no single address stands for.
 */
export interface StorefrontThemePageRowDTO {
  kind: "theme";
  id: string;
  title: string;
  path: string;
  dynamic: boolean;
  storefrontId: string;
  themeId: string;
  /** Whether the live release was built with this page's file. */
  status: "draft" | "published";
  updatedAt: string;
}

/** One row of the dashboard's Pages list. */
export type StorefrontPageListRowDTO =
  | (StorefrontPageSummaryDTO & { kind: "cms" })
  | StorefrontThemePageRowDTO;

export interface StorefrontPageDTO extends StorefrontPageSummaryDTO {
  createdAt: string;
  version: number;
  document: StorefrontPageDocument;
  publishedRevisionId: string | null;
  metadata: Metadata;
}

export interface StorefrontPageRevisionDTO {
  id: string;
  version: number;
  createdAt: string;
  publishedAt: string | null;
  isDraft: boolean;
  isPublished: boolean;
}
