import { createContext, useContext } from "react";

import {
  isExternalThemeLink,
  type ThemeLinkValue,
} from "@/lib/storefront/theme-link";
import {
  resolvePublishedThemeMediaUrl,
  type ThemeMediaKind,
} from "@/lib/storefront/theme-media";
import {
  InspectorLinkField,
  type InternalLinkPage,
} from "./content-fields/content-field-controls";
import { EditorMediaField } from "./editor-media-field";

/**
 * A link or a picture written in the Theme's source, edited with the controls
 * a declared content field has. Only where the value is kept differs: these
 * report the address to write in the source.
 */

/** Where the editor can show a picture the source names; null as it is. */
export const SourcePictureUrlContext = createContext<
  (address: string) => string | null
>(() => null);

export function SourceLinkField({
  label,
  value,
  pages,
  inStoreOnly = false,
  showTarget = false,
  showAdvancedOptions = false,
  onChange,
}: {
  label: string;
  value: ThemeLinkValue;
  pages: readonly InternalLinkPage[];
  /** A router's link cannot leave the site. */
  inStoreOnly?: boolean;
  showTarget?: boolean;
  showAdvancedOptions?: boolean;
  /** Only what changed. */
  onChange: (changes: Partial<ThemeLinkValue>) => void;
}) {
  const { href } = value;
  // An address that is no page of the list (`#top`, `/shop?new`) is shown too.
  const offered =
    !href ||
    isExternalThemeLink(href) ||
    pages.some(({ path }) => path === href)
      ? pages
      : [{ path: href, label: href }, ...pages];
  return (
    <InspectorLinkField
      label={label}
      value={value}
      pages={offered}
      binding={inStoreOnly ? "router" : "unknown"}
      showTarget={showTarget}
      showAdvancedOptions={showAdvancedOptions}
      onChange={(next) => {
        const changes = Object.fromEntries(
          Object.entries(next).filter(
            ([key, now]) =>
              (now || "") !== (value[key as keyof ThemeLinkValue] || ""),
          ),
        ) as Partial<ThemeLinkValue>;
        // The field answers when it is left, changed or not.
        if (Object.keys(changes).length > 0) onChange(changes);
      }}
    />
  );
}

export function SourceMediaField({
  label,
  mediaType = "image",
  value,
  altText,
  onAltChange,
  onChange,
}: {
  label: string;
  mediaType?: ThemeMediaKind;
  value: string;
  altText?: string;
  onAltChange?: (value: string) => void;
  onChange: (address: string) => void;
}) {
  const pictureUrl = useContext(SourcePictureUrlContext);
  return (
    <EditorMediaField
      label={label}
      mediaType={mediaType}
      value={{ source: "external", mediaType, url: value }}
      previewUrl={pictureUrl(value) ?? undefined}
      altText={altText}
      onAltChange={
        onAltChange &&
        ((next) => {
          if (next !== (altText ?? "")) onAltChange(next);
        })
      }
      onChange={(next) => {
        const address =
          next.source === "asset"
            ? resolvePublishedThemeMediaUrl(next)
            : next.url;
        if (address !== value) onChange(address);
      }}
    />
  );
}
