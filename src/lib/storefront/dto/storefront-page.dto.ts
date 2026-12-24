import type { ThemeContentFieldDefinition } from "../theme-content-capabilities";
import type {
  StorefrontPageDocument,
  StorefrontPageStatus,
} from "@/db/storefront.schema";
import type { JsonValue, Metadata } from "@/db/json";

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
  /** The pages a dynamic page stands for, when they can be told. */
  children?: StorefrontThemePageChildrenDTO;
}

/**
 * - `collection`: the items of a Morph collection the Theme declares at this
 *   address, listed, made and edited as that collection's;
 * - `file`: the entries of a JSON file of the Theme, edited in its source.
 */
export type StorefrontThemePageChildrenDTO =
  | { source: "collection"; collection: string; label: string }
  | {
      source: "file";
      file: string;
      pages: { path: string; title: string }[];
    };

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

/** One declared content field of a page's section, as the page form draws it. */
export interface StorefrontPageContentFieldDTO {
  key: string;
  definition: ThemeContentFieldDefinition;
  /** Whether the source proves a stored value for it reaches the page. */
  editable: boolean;
  /** The stored value; without one, what the component's source says, if it does. */
  value: JsonValue | undefined;
  /** Whether the draft holds a value of its own. */
  stored: boolean;
}

export interface StorefrontPageContentSectionDTO {
  id: string;
  label: string;
  hidden: boolean;
  fields: StorefrontPageContentFieldDTO[];
  /** Astro only: what a write of the section names (`updateSectionProps`). */
  identity?: string;
  componentDigest?: string;
}

/** The content form of one page of the active Theme. */
export interface StorefrontPageContentDTO {
  storefrontId: string;
  themeId: string;
  path: string;
  sourceGeneration: number;
  /** Null until the page's first content write creates its Document. */
  template: { id: string; draftGeneration: number } | null;
  sections: StorefrontPageContentSectionDTO[];
  /** Why there is nothing to fill in, when that has a reason to tell. */
  notice: string | null;
}
