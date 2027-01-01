import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Trash2,
} from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type {
  AstroElement,
  AstroElementAttributeName,
  AstroElementEdit,
} from "@/lib/storefront/ast/astro-element-source";
import {
  asEventName,
  CLICK_EVENT_ATTRIBUTE,
} from "@/lib/google-insights/google-tag-settings";
import {
  readAstroEntities,
} from "@/lib/storefront/ast/astro-element-source";
import {
  isOriginText,
  type ComputedText,
} from "@/lib/storefront/ast/text-origin";
import type { AffectedPages } from "@/lib/storefront/editor/affected-pages";
import type { AppliedStyleSource } from "@/lib/storefront/ast/applied-style-source";
import type { AppliedStyleRule } from "@/lib/storefront/editor/preview-style-rules";
import type { ParsedComponentMeta } from "@/lib/storefront/ast/theme-ast-transformer";
import {
  outlineContents,
  type OutlineGroup,
  type OutlineItem,
  type OutlineNode,
} from "@/lib/storefront/editor/content-outline";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import {
  isDateTimeValue,
  isDateValue,
} from "@/lib/storefront/theme-content-values";
import type { ThemeLinkValue } from "@/lib/storefront/theme-link";
import { cn } from "@/lib/utils";
import {
  SourceTextPlacesContext,
  useSourceTextField,
  type TextPlaces,
} from "./use-source-text-drafts";
import {
  componentFieldsHold,
  EditorComponentFields,
} from "./editor-component-fields";
import type { EditorComponentFieldsValue } from "./use-component-field-editing";
import { DateControl, RichTextControl } from "./content-fields/value-fields";
import {
  InspectorCodeDefaultBadge,
  InspectorCodeDefaultSaidContext,
  type InternalLinkPage,
} from "./content-fields/content-field-controls";
import { editableNodeIcon } from "./editor-node-icon";
import { UsePublishedValue } from "./editor-published-value";
import { SourceIconField, type SourceIcon } from "./editor-source-icon-field";
import { EditorSourceItemList } from "./editor-source-items";
import type { EditorSourceItems } from "./use-source-items";
import {
  SourceLinkField,
  SourceMediaField,
} from "./editor-source-value-fields";
import {
  InspectorCodeDefaultContext,
  InspectorField,
} from "./editor-style-inspector";

/** One element's content among what the selection shows. */
export type EditorContentEntry = Readonly<{
  id: string;
  selected: boolean;
  /** Which card, link or button it is in. */
  group: number | null;
  /** It says nothing now, and a text may be given to it again. */
  empty?: true;
  /** A picture the page does not show at the moment. */
  hidden?: true;
  icon?: SourceIcon;
  filePath: string;
  element: AstroElement;
  computed: readonly ComputedText[];
  /** Every one of the contents that shows its own texts, itself among them. */
  places?: TextPlaces;
  /** The same for a text written elsewhere. */
  placesOf?: (
    origin: Readonly<{ path: string; start: number }>,
  ) => TextPlaces | undefined;
  onEdit: (edit: AstroElementEdit) => void;
  onEditComputed: (text: ComputedText, value: string) => void;
  onOpenComputed: (text: ComputedText) => void;
}>;

/**
 * An element of an Astro Theme's own source, selected on the canvas. Its
 * text, links, pictures and styles are the author's literals in `filePath`,
 * and each change replaces that literal alone (`astro-element-source.ts`).
 */
export type EditorAstroElement = Readonly<{
  /** Changes when another element is selected; inputs start again. */
  resetKey: string;
  filePath: string;
  selection: EditorSelectionDescriptor;
  computedStyleRevision: number;
  /** The element as the current source has it; null while that is read. */
  element: AstroElement | null;
  /** Why the source could not be read, when it could not. */
  unavailable: string | null;
  /** The file's elements as the Style panel looks one up. */
  meta: ParsedComponentMeta | null;
  /** Whether a style is a Tailwind class, or a rule in the file's CSS. */
  styleTarget: "class" | "rule";
  /** The CSS rules that style it now, the strongest first. */
  appliedStyles: readonly AppliedStyleSource[];
  onRemoveStyle: (rule: AppliedStyleRule, property: string) => void;
  onEdit: (edit: AstroElementEdit) => void;
  /** Its texts that code says, each with the place it was written. */
  computed: readonly ComputedText[];
  onEditComputed: (text: ComputedText, value: string) => void;
  onOpenComputed: (text: ComputedText) => void;
  /** What the components around it are given; null when nothing is. */
  components: EditorComponentFieldsValue | null;
  /** What is inside it, or around it in its component, itself among them. */
  contents?: readonly EditorContentEntry[];
  /** The list it is an item of; null when it is in none. */
  items?: EditorSourceItems | null;
  /**
   * The page sets what the element shows as it runs: all there is in it, or
   * a text of its own. `around` holds all of what it is one of, the nearest
   * first.
   */
  runtime?: Readonly<{ isFilled: boolean; around: readonly string[] }> | null;
  /** Whether a copy of it can stand beside it. */
  canDuplicate?: boolean;
  onPreviewStyle: (
    styles: Record<string, string>,
    targetElement: string,
  ) => void;
  onUpdateStyle: (
    filePath: string,
    targetElement: string,
    updater: (previousClasses: string) => string,
  ) => number | void;
  onOpenInCode: () => void;
}>;

/** What the fields need of an element, whichever framework's page it is on. */
export type EditorElementFieldsValue = Pick<
  EditorAstroElement,
  | "resetKey"
  | "filePath"
  | "selection"
  | "element"
  | "unavailable"
  | "onEdit"
  | "computed"
  | "onEditComputed"
  | "onOpenComputed"
  | "components"
  | "contents"
  | "items"
  | "runtime"
  | "canDuplicate"
  | "onOpenInCode"
>;

/** The Sections tree, whose names and order the contents are shown under. */
export type EditorContentTree = Readonly<{
  nodes: readonly OutlineNode[];
  onSelect: (node: OutlineNode) => void;
}>;

const ATTRIBUTE_FIELDS: Readonly<
  Record<string, readonly (readonly [AstroElementAttributeName, string])[]>
> = {
  a: [["href", "Link"]],
  img: [
    ["src", "Image"],
    ["alt", "Alt text"],
  ],
  video: [["src", "Video"]],
  source: [["src", "Source"]],
  iframe: [["src", "Address"]],
  time: [["datetime", "Date"]],
};

const CLICK_EVENT: readonly [AstroElementAttributeName, string] = [
  CLICK_EVENT_ATTRIBUTE,
  "Track click as",
];

export function EditorAstroElementFields({
  value,
  pagePath = null,
  linkPages,
  showComponents = true,
  tracksClicks = false,
  tree = null,
  pagesOf,
  className,
}: {
  value: EditorElementFieldsValue;
  /** The page's own file. An element of any other one is a shared part. */
  pagePath?: string | null;
  /** The Theme's pages, offered for a link. */
  linkPages?: readonly InternalLinkPage[];
  /** False beside a section whose fields already say the same. */
  showComponents?: boolean;
  /** Whether the site has the Google tag, which counts named clicks. */
  tracksClicks?: boolean;
  tree?: EditorContentTree | null;
  /** Which pages show what these files say. */
  pagesOf?: (paths: readonly string[]) => AffectedPages;
  className?: string;
}) {
  const { element } = value;
  const shared = pagePath !== null && value.filePath !== pagePath;
  const tag = element ? (element.renders ?? element.tag) : "";
  const attributes = [
    ...(ATTRIBUTE_FIELDS[tag] ?? []),
    ...(tracksClicks && (tag === "a" || tag === "button") ? [CLICK_EVENT] : []),
  ];
  const texts = element?.texts ?? [];
  const components = showComponents ? value.components : null;
  const computed = element
    ? value.computed.filter(
        ({ origin }) => !componentFieldsHold(components, origin),
      )
    : [];
  const count = texts.length + computed.length + (element?.rich ? 1 : 0);
  // Everything the selection holds, or its component when it is one piece of
  // it; what the components' own form below offers is not offered twice.
  const contents = element ? (value.contents ?? []) : [];
  // The pieces of a formatted text are edited in it, unless one was clicked.
  const formatted = contents.filter(
    ({ element: whole, filePath }) =>
      whole.rich &&
      !contents.some(
        (other) =>
          other.selected &&
          other.filePath === filePath &&
          isInside(other.element, whole),
      ),
  );
  const entries = contents.flatMap((entry) => {
    if (
      formatted.some(
        (whole) =>
          whole.filePath === entry.filePath &&
          isInside(entry.element, whole.element),
      )
    ) {
      return [];
    }
    const pieces = entry.element.rich && !formatted.includes(entry);
    const own = entry.selected
      ? {
          ...entry,
          element: element!,
          onEdit: value.onEdit,
          onEditComputed: value.onEditComputed,
          onOpenComputed: value.onOpenComputed,
        }
      : pieces
        ? { ...entry, element: { ...entry.element, rich: undefined } }
        : entry;
    const shown = {
      entry: own,
      computed: entry.selected
        ? computed
        : entry.computed.filter(
            ({ origin }) => !componentFieldsHold(components, origin),
          ),
      attributes: entry.selected
        ? attributes
        : (
            ATTRIBUTE_FIELDS[entry.element.renders ?? entry.element.tag] ?? []
          ).filter(
            ([name]) => entry.element.attributes[name].state === "literal",
          ),
    };
    return shown.computed.length +
      shown.attributes.length +
      (own.element.rich || entry.icon ? 1 : 0) +
      own.element.texts.filter(
        (text) => entry.selected || entry.empty || text.value,
      ).length >
      0
      ? [shown]
      : [];
  });
  const hasList = entries.some(({ entry }) => !entry.selected || entry.icon);
  const outline: readonly OutlineItem<ShownContent>[] =
    (hasList && tree
      ? outlineContents(
          entries,
          ({ entry }) => entry.id.replace(/#\d+$/, ""),
          tree.nodes,
          value.selection.sourceLocation,
        )
      : null) ?? entries.map((entry) => ({ entry }));
  const placesOf = contents[0]?.placesOf;
  const isFilled = Boolean(value.runtime?.isFilled) && count === 0;
  /** Nothing of it, and nothing in it, can be changed in this panel. */
  const isOnlyFilled =
    isFilled &&
    !hasList &&
    attributes.length === 0 &&
    !components &&
    !value.items;
  const whole = tree && value.runtime
    ? value.runtime.around
        .map((at) =>
          tree.nodes.find(({ target }) => target.sourceLocation === at),
        )
        .find(Boolean)
    : undefined;
  // Of an element that is a whole item, the item is moved and copied: its
  // place in the source draws every item.
  const { items } = value;
  const row = items?.list.whole ? items.list.current : null;
  const rowActions =
    items && row !== null
      ? {
          up: row > 0,
          down: row < items.list.items.length - 1,
          copy: items.list.items[row]!.copyable,
          // A list none of whose items can be copied has no button for it.
          copies: items.list.items.some(({ copyable }) => copyable),
          remove: items.list.items.length > 1,
        }
      : null;
  return (
    <SourceTextPlacesContext.Provider value={placesOf ?? NO_PLACES}>
    <section
      data-astro-element={value.selection.sourceLocation ?? ""}
      aria-label="Selected element"
      className={cn("space-y-3 px-3 py-3", className)}
    >
      <div className="flex items-center justify-between gap-2">
        <h3
          className="min-w-0 truncate text-xs font-medium"
          title={value.filePath}
        >
          {`<${value.selection.tagName ?? ""}>`}
        </h3>
        <div className="flex shrink-0 items-center">
          <ElementAction
            label="Move up"
            disabled={rowActions ? !rowActions.up : !element?.before}
            onClick={() =>
              rowActions
                ? items!.onEdit({ type: "move", index: row!, to: row! - 1 })
                : value.onEdit({ type: "move", direction: "up" })
            }
          >
            <ArrowUp />
          </ElementAction>
          <ElementAction
            label="Move down"
            disabled={rowActions ? !rowActions.down : !element?.after}
            onClick={() =>
              rowActions
                ? items!.onEdit({ type: "move", index: row!, to: row! + 1 })
                : value.onEdit({ type: "move", direction: "down" })
            }
          >
            <ArrowDown />
          </ElementAction>
          {rowActions && !rowActions.copies ? null : (
            <ElementAction
              label="Duplicate element"
              disabled={rowActions ? !rowActions.copy : !value.canDuplicate}
              onClick={() =>
                rowActions
                  ? items!.onEdit({ type: "duplicate", index: row! })
                  : value.onEdit({ type: "duplicate" })
              }
            >
              <Copy />
            </ElementAction>
          )}
          <ElementAction
            label="Delete element"
            disabled={rowActions ? !rowActions.remove : !element?.removable}
            onClick={() =>
              rowActions
                ? items!.onEdit({ type: "remove", index: row! })
                : value.onEdit({ type: "remove" })
            }
          >
            <Trash2 />
          </ElementAction>
          <ElementAction label="Open in Code" onClick={value.onOpenInCode}>
            <Code2 />
          </ElementAction>
        </div>
      </div>
      {value.unavailable ? (
        <p role="status" className="text-xs text-muted-foreground">
          {value.unavailable}
        </p>
      ) : null}
      {isOnlyFilled ? null : (
        <SharedNote
          filePath={shared ? value.filePath : null}
          ownPath={value.filePath}
          dataPaths={computed.flatMap(({ origin }) =>
            origin && origin.path !== value.filePath && origin.path !== pagePath
              ? [origin.path]
              : [],
          )}
          pagesOf={pagesOf}
        />
      )}
      {element?.repeated ? (
        <p
          data-astro-element-repeated
          className="text-xs text-muted-foreground"
        >
          {/* A text of a row's own data is that row's; the element is not. */}
          {isOnlyFilled || rowActions || computed.some(({ origin }) => origin)
            ? "Part of a list. Style changes apply to every item."
            : "Part of a list. Changes apply to every item."}
        </p>
      ) : null}
      {isFilled || whole ? (
        <div data-element-runtime className="space-y-2">
          {isFilled ? (
            <p className="text-xs text-muted-foreground">
              {isOnlyFilled
                ? "Set by the page as it runs. There is no text, link or picture to edit here. Change its look in Styles, or the rest in Code."
                : "Set by the page as it runs. Edit it in Code."}
            </p>
          ) : null}
          {isOnlyFilled ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mr-2"
              onClick={value.onOpenInCode}
            >
              <Code2 />
              Open in Code
            </Button>
          ) : null}
          {whole ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => tree!.onSelect(whole)}
            >
              {`Select the whole ${whole.label}`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {value.items ? (
        <EditorSourceItemList value={value.items} />
      ) : null}
      {element ? (
        <InspectorCodeDefaultContext.Provider value={value.filePath}>
          <div key={value.resetKey} className="space-y-3">
            {hasList ? null : (
              <ElementFields
                entry={{
                  ...(value as OwnFields),
                  places: contents.find(({ selected }) => selected)?.places,
                }}
                computed={computed}
                attributes={attributes}
                pages={linkPages}
              />
            )}
            {!hasList &&
            count === 0 &&
            attributes.length === 0 &&
            !isFilled &&
            !components ? (
              <p className="text-xs text-muted-foreground">
                No text of its own. Select an element inside it, or use Styles.
              </p>
            ) : null}
            {hasList ? (
              <InspectorCodeDefaultSaidContext.Provider value={true}>
                <div className="flex justify-end">
                  <InspectorCodeDefaultBadge file={value.filePath} />
                </div>
                <ContentOutline
                  items={outline}
                  pages={linkPages}
                  onSelect={tree?.onSelect}
                />
              </InspectorCodeDefaultSaidContext.Provider>
            ) : null}
          </div>
        </InspectorCodeDefaultContext.Provider>
      ) : null}
      {components ? (
        <EditorComponentFields
          key={`components:${value.resetKey}`}
          value={components}
          pages={linkPages ?? []}
          isShown={(field) =>
            "text" in field &&
            [
              { filePath: value.filePath, element: element!, attributes },
              ...entries.map(({ entry, attributes: offered }) => ({
                filePath: entry.filePath,
                element: entry.element,
                attributes: offered,
              })),
            ].some(
              (shown) =>
                field.text.origin?.path === shown.filePath &&
                shown.attributes.some(([name]) => {
                  const attribute = shown.element.attributes[name];
                  return (
                    attribute.state === "literal" &&
                    field.text.origin!.start >= attribute.nameStart &&
                    field.text.origin!.end <= attribute.end
                  );
                }),
            )
          }
        />
      ) : null}
    </section>
    </SourceTextPlacesContext.Provider>
  );
}

const NO_PLACES = () => undefined;

const MAX_PAGES_SAID = 3;

/** That a change shows on other pages too, and on which. */
function SharedNote({
  filePath,
  ownPath,
  dataPaths,
  pagesOf,
}: {
  /** The shared part's own file. */
  filePath: string | null;
  /** The file it is written in, which is the page's own or a shared part's. */
  ownPath: string;
  /** Shared files its texts are written in. */
  dataPaths: readonly string[];
  pagesOf?: (paths: readonly string[]) => AffectedPages;
}) {
  const dataKey = [...new Set(dataPaths)].join("\n");
  const own = useMemo(
    () => pagesOf?.([ownPath]) ?? null,
    [ownPath, pagesOf],
  );
  const data = useMemo(
    () => (dataKey && pagesOf ? pagesOf(dataKey.split("\n")) : null),
    [dataKey, pagesOf],
  );
  const named = (pages: readonly string[]) => {
    const more = pages.length - MAX_PAGES_SAID;
    return (
      pages.slice(0, MAX_PAGES_SAID).join(", ") +
      (more > 0 ? ` and ${more} more` : "")
    );
  };
  const ownPages = own?.pages ?? [];
  const sentences: string[] = [];
  if (filePath) {
    sentences.push(
      `Part of ${filePath.slice(filePath.lastIndexOf("/") + 1)}.`,
      ownPages.length === 0 || own?.partial
        ? ownPages.length > 1
          ? `Changes show on at least ${ownPages.length} pages: ${named(ownPages)}.`
          : "Changes apply wherever it is used."
        : ownPages.length === 1
          ? `Changes show only on ${named(ownPages)}.`
          : `Changes show on ${ownPages.length} pages: ${named(ownPages)}.`,
    );
  }
  // A shared file of texts is read by more pages than show any one text of it:
  // which of them show this one is not known, so it is said as a possibility.
  const dataPages = data?.pages ?? [];
  const elsewhere = dataPages.filter((page) => !ownPages.includes(page));
  if (elsewhere.length > 0 && dataPages.length > 1) {
    const files = dataKey
      .split("\n")
      .map((path) => path.slice(path.lastIndexOf("/") + 1))
      .join(", ");
    sentences.push(
      `Texts written in ${files} may also show on ${named(elsewhere)}.`,
    );
  }
  if (sentences.length === 0) return null;
  const pages = [...new Set([...ownPages, ...dataPages])];
  return (
    <p
      data-astro-element-shared
      className="text-xs text-muted-foreground"
      title={pages.length > 1 ? pages.join("\n") : undefined}
    >
      {sentences.join(" ")}
    </p>
  );
}

/** What stands between the quotes, or the text, as a field shows it. */
const shownValue = (written: string) => {
  const quoted = /^(["'])([\s\S]*)\1$/.exec(written);
  return readAstroEntities(quoted ? quoted[2]! : written)
    ?.replace(/[ \t\r\n\f]+/g, " ");
};

const isInside = (inner: AstroElement, outer: AstroElement) =>
  inner.start > outer.start && inner.end < outer.end;

type OwnFields = Pick<
  EditorContentEntry,
  "filePath" | "onEdit" | "onEditComputed" | "onOpenComputed"
> &
  Readonly<{ element: AstroElement; empty?: true; places?: TextPlaces }>;

type ShownContent = Readonly<{
  entry: EditorContentEntry;
  computed: readonly ComputedText[];
  attributes: readonly (readonly [AstroElementAttributeName, string])[];
}>;

type ContentBlock = Readonly<{
  group: number | null;
  entries: ShownContent[];
}>;

/** The contents as the Sections tree has them; fields between its groups. */
function ContentOutline({
  items,
  pages,
  onSelect,
}: {
  items: readonly OutlineItem<ShownContent>[];
  pages?: readonly InternalLinkPage[];
  onSelect?: (node: OutlineNode) => void;
}) {
  // A card's, link's or button's fields stand together.
  const parts = items.reduce<(ContentBlock | OutlineGroup<ShownContent>)[]>(
    (held, item) => {
      const last = held.at(-1);
      if (!("entry" in item)) held.push(item);
      else if (
        last &&
        "entries" in last &&
        last.group !== null &&
        last.group === item.entry.entry.group
      ) {
        last.entries.push(item.entry);
      } else {
        held.push({ group: item.entry.entry.group, entries: [item.entry] });
      }
      return held;
    },
    [],
  );
  return parts.map((part) => {
    if ("node" in part) {
      return (
        <ContentGroup
          key={part.node.id}
          group={part}
          pages={pages}
          onSelect={onSelect}
        />
      );
    }
    const { entries } = part;
    return (
      <div
        key={entries[0]!.entry.id}
        data-content-block
        className={cn(
          isLettered(entries) ? "grid grid-cols-4 gap-2" : "space-y-3",
          entries.length > 1 && parts.length > 1 && "rounded-md border p-2",
        )}
      >
        {entries.map((shown) => (
          <ContentEntry key={shown.entry.id} {...shown} pages={pages} />
        ))}
      </div>
    );
  });
}

/** The texts of a group, in their order. */
const textsOf = (items: readonly OutlineItem<ShownContent>[]): string[] =>
  items.flatMap((item) =>
    "entry" in item
      ? [
          ...item.entry.entry.element.texts.map(({ value }) => value),
          ...item.entry.computed.map(({ origin }) => origin?.value ?? ""),
        ].filter(Boolean)
      : textsOf(item.items),
  );

/** What a group says first, to tell one link from the next. */
function firstText(items: readonly OutlineItem<ShownContent>[]): string {
  const texts = textsOf(items);
  // A title drawn letter by letter is said whole.
  const end = texts.findIndex((text) => [...text].length > 2);
  const letters = end < 0 ? texts : texts.slice(0, end);
  return letters.length > 2 ? letters.join("") : (texts[0] ?? "");
}

function ContentGroup({
  group,
  pages,
  onSelect,
}: {
  group: OutlineGroup<ShownContent>;
  pages?: readonly InternalLinkPage[];
  onSelect?: (node: OutlineNode) => void;
}) {
  const { node, items } = group;
  const [open, setOpen] = useState(group.open);
  const { component: Icon } = editableNodeIcon(node);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-content-group={node.id}
      className="rounded-md border"
    >
      <div className="flex h-8 items-center">
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`${open ? "Collapse" : "Expand"} ${node.label}`}
            className="size-7 shrink-0 text-muted-foreground"
          >
            {open ? <ChevronDown /> : <ChevronRight />}
          </Button>
        </CollapsibleTrigger>
        <button
          type="button"
          title={`Select ${node.label}`}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-2 text-left text-xs"
          onClick={() => (onSelect ? onSelect(node) : setOpen(!open))}
        >
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="shrink-0 font-medium">{node.label}</span>
          <span className="min-w-0 truncate text-muted-foreground">
            {firstText(items)}
          </span>
        </button>
      </div>
      <CollapsibleContent className="space-y-3 border-t p-2">
        <ContentOutline items={items} pages={pages} onSelect={onSelect} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A title drawn letter by letter: its fields fit side by side. */
const isLettered = (entries: readonly ShownContent[]) =>
  entries.length > 2 &&
  entries.every(
    ({ entry: { element }, computed, attributes }) =>
      computed.length === 0 &&
      attributes.length === 0 &&
      element.texts.length === 1 &&
      [...element.texts[0]!.value.trim()].length <= 2,
  );

function ContentEntry({
  entry,
  computed,
  attributes,
  pages,
}: ShownContent & { pages?: readonly InternalLinkPage[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const { selected } = entry;
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <div
      ref={ref}
      data-content-entry={entry.id}
      data-clicked={selected || undefined}
      className={cn(
        "space-y-3",
        selected && "rounded-md bg-blue-500/10 p-2 ring-1 ring-blue-500/50",
      )}
    >
      {entry.hidden ? (
        <p className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {literalOf(entry.element, "src").split("/").at(-1)}
          </span>
          <span className="shrink-0">Hidden right now</span>
        </p>
      ) : null}
      {entry.icon ? <SourceIconField icon={entry.icon} /> : null}
      <ElementFields
        entry={entry}
        computed={computed}
        attributes={attributes}
        pages={pages}
        label={textLabel(entry.element.renders ?? entry.element.tag)}
        compact={!selected}
      />
    </div>
  );
}

const textLabel = (tag: string) =>
  /^h[1-6]$/.test(tag) ? "Heading" : tag === "button" ? "Button" : "Text";

/** An element's own texts, and its link or picture. */
function ElementFields({
  entry,
  computed,
  attributes,
  pages = [],
  label: textName = "Text",
  compact = false,
}: {
  entry: OwnFields;
  computed: readonly ComputedText[];
  attributes: ShownContent["attributes"];
  pages?: readonly InternalLinkPage[];
  label?: string;
  /** Without where each text is written, among many. */
  compact?: boolean;
}) {
  const { element, filePath, onEdit, onEditComputed, onOpenComputed } = entry;
  // An element with no text offers one when it is the selection or shows none.
  const texts =
    compact && !entry.empty
      ? element.texts.filter(({ value }) => value !== "")
      : element.texts;
  const count = texts.length + computed.length;
  if (element.rich) {
    return (
      <InspectorField label={textName}>
        <RichTextControl
          name="content"
          label={textName}
          value={element.rich.value}
          inline
          commitOnLeave
          onChange={(value) => onEdit({ type: "content", value })}
        />
        <UsePublishedValue
          path={filePath}
          start={element.rich.start}
          end={element.rich.end}
          label={textName}
          holds={() => true}
        />
      </InspectorField>
    );
  }
  return (
    <>
      {texts.map((text, index) => (
        <div key={`text-${index}`} className="space-y-1">
        <LiteralField
          name={`text-${index}`}
          label={count > 1 ? `${textName} ${index + 1}` : textName}
          value={text.value}
          places={entry.places}
          multiline={text.value.length > 40}
          onCommit={(next) => onEdit({ type: "text", index, value: next })}
        />
        <UsePublishedValue
          path={filePath}
          start={text.start}
          end={text.end}
          label={textName}
          holds={(written) =>
            shownValue(written) === text.value.replace(/\s+/g, " ")
          }
        />
        </div>
      ))}
      {computed.map((text, index) => (
        <ComputedTextField
          key={`computed-${index}`}
          name={`computed-${index}`}
          label={
            count > 1 ? `${textName} ${texts.length + index + 1}` : textName
          }
          text={text}
          compact={compact}
          filePath={filePath}
          onCommit={(next) => onEditComputed(text, next)}
          onOpen={() => onOpenComputed(text)}
        />
      ))}
      {attributes.map(([name, label]) => {
        const attribute = element.attributes[name];
        const { alt } = element.attributes;
        const tag = element.renders ?? element.tag;
        const media = tag === "img" || tag === "video";
        const write = (changed: AstroElementAttributeName, to: string | null) =>
          onEdit({ type: "attribute", name: changed, value: to });
        // A picture's field has its alt text in it.
        if (
          name === "alt" &&
          media &&
          element.attributes.src.state !== "dynamic" &&
          alt.state !== "dynamic"
        ) {
          return null;
        }
        if (name === "href" && attribute.state !== "dynamic") {
          return (
            <div key={name} data-astro-element-field={name}>
              <SourceLinkField
                label={label}
                value={linkOf(element)}
                pages={pages}
                inStoreOnly={element.tag === "Link"}
                showTarget={
                  !compact && element.attributes.target.state !== "dynamic"
                }
                showAdvancedOptions={
                  !compact &&
                  LINK_DETAILS.every(
                    (detail) => element.attributes[detail].state !== "dynamic",
                  )
                }
                onChange={(changes) => {
                  // One control changes one thing: one attribute, one Undo.
                  if (changes.href !== undefined) write("href", changes.href);
                  else if (changes.target !== undefined)
                    write(
                      "target",
                      changes.target === "_blank" ? "_blank" : null,
                    );
                  else if (changes.title !== undefined)
                    write("title", changes.title || null);
                  else if (changes.ariaLabel !== undefined)
                    write("aria-label", changes.ariaLabel || null);
                  else if (changes.download !== undefined)
                    write("download", changes.download ? "" : null);
                  else if (changes.nofollow !== undefined) {
                    const rel = relOf(element).filter(
                      (token) => token.toLowerCase() !== "nofollow",
                    );
                    if (changes.nofollow) rel.push("nofollow");
                    write("rel", rel.join(" ") || null);
                  }
                }}
              />
            </div>
          );
        }
        if (name === "src" && media && attribute.state !== "dynamic") {
          return (
            <div key={name} data-astro-element-field={name}>
              <SourceMediaField
                label={label}
                mediaType={tag === "video" ? "video" : "image"}
                value={literalOf(element, name)}
                altText={literalOf(element, "alt")}
                onAltChange={
                  tag === "img" && alt.state !== "dynamic"
                    ? (next) => write("alt", next)
                    : undefined
                }
                onChange={(next) => write(name, next)}
              />
            </div>
          );
        }
        if (
          name === "datetime" &&
          attribute.state === "literal" &&
          (isDateValue(attribute.value) || isDateTimeValue(attribute.value))
        ) {
          return (
            <InspectorField key={name} label={label}>
              <DateControl
                name={name}
                label={label}
                value={attribute.value}
                time={isDateTimeValue(attribute.value)}
                commitOnLeave
                onChange={(next) => {
                  if (next) write(name, next);
                }}
              />
            </InspectorField>
          );
        }
        return attribute.state === "dynamic" ? (
          <p
            key={name}
            data-astro-element-code-controlled={name}
            className="text-xs text-muted-foreground"
          >
            {label}: Controlled in code
          </p>
        ) : (
          <LiteralField
            key={name}
            name={name}
            label={label}
            value={attribute.state === "literal" ? attribute.value : ""}
            shown={false}
            onCommit={(next) =>
              onEdit({
                type: "attribute",
                name,
                value:
                  name === CLICK_EVENT_ATTRIBUTE
                    ? asEventName(next) || null
                    : next,
              })
            }
          />
        );
      })}
      {attributes.map(([name, label]) => {
        const attribute = element.attributes[name];
        return attribute.state === "literal" &&
          attribute.start < attribute.end ? (
          <UsePublishedValue
            key={name}
            path={filePath}
            start={attribute.start}
            end={attribute.end}
            label={label}
            holds={(written) => shownValue(written) === attribute.value}
          />
        ) : null;
      })}
    </>
  );
}

const LINK_DETAILS = ["rel", "title", "aria-label", "download"] as const;

const literalOf = (element: AstroElement, name: AstroElementAttributeName) => {
  const attribute = element.attributes[name];
  return attribute.state === "literal" ? attribute.value : "";
};

const relOf = (element: AstroElement) =>
  literalOf(element, "rel").split(/\s+/).filter(Boolean);

/** A link's attributes as the link control reads them. */
const linkOf = (element: AstroElement): ThemeLinkValue => ({
  href: literalOf(element, "href"),
  target: literalOf(element, "target") === "_blank" ? "_blank" : "_self",
  nofollow: relOf(element).some((token) => token.toLowerCase() === "nofollow"),
  title: literalOf(element, "title"),
  ariaLabel: literalOf(element, "aria-label"),
  download: element.attributes.download.state === "literal",
});

function ElementAction({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/**
 * A text the source computes. Written in one place, it is edited there, and
 * the place is said; otherwise its line is.
 */
function ComputedTextField({
  name,
  label,
  text,
  filePath,
  compact,
  onCommit,
  onOpen,
}: {
  name: string;
  label: string;
  text: ComputedText;
  filePath: string;
  compact: boolean;
  onCommit: (value: string) => void;
  onOpen: () => void;
}) {
  const { origin } = text;
  const placesOf = useContext(SourceTextPlacesContext);
  const path = origin?.path ?? filePath;
  const place = `${path.slice(path.lastIndexOf("/") + 1)}:${origin?.line ?? text.line}`;
  return (
    <div className="space-y-1">
      {origin ? (
        <LiteralField
          name={name}
          label={label}
          value={origin.value}
          places={placesOf(origin)}
          multiline={origin.value.length > 40}
          onCommit={onCommit}
        />
      ) : null}
      {origin ? (
        <UsePublishedValue
          path={origin.path}
          start={origin.start}
          end={origin.end}
          label={label}
          holds={(written) => isOriginText(written, origin)}
        />
      ) : null}
      {compact && origin ? null : (
        <div className="flex items-center justify-between gap-2">
          <p
            data-astro-element-computed={name}
            className="min-w-0 truncate text-xs text-muted-foreground"
            title={`${text.expression} · ${path}`}
          >
            {origin
              ? `Written in ${place}`
              : `${label}: ${text.runtime ? "Set by the page as it runs" : "Controlled in code"}, ${place}`}
          </p>
          <ElementAction label={`Open ${place} in Code`} onClick={onOpen}>
            <Code2 />
          </ElementAction>
        </div>
      )}
    </div>
  );
}

function LiteralField({
  name,
  label,
  value,
  multiline = false,
  shown = true,
  places,
  onCommit,
}: {
  name: string;
  label: string;
  value: string;
  multiline?: boolean;
  /** False for an attribute, which the page does not say as text. */
  shown?: boolean;
  places?: TextPlaces;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  const field = useSourceTextField({ value, onCommit, shown, places });
  const shared = {
    id,
    "aria-label": label,
    "data-astro-element-field": name,
    value: field.draft,
    placeholder: shown ? "Empty" : undefined,
    onBlur: field.commit,
    className: "text-xs",
  };
  return (
    <InspectorField label={label}>
      {multiline ? (
        <Textarea
          {...shared}
          rows={3}
          onChange={(event) => field.change(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") field.cancel();
          }}
        />
      ) : (
        <Input
          {...shared}
          onChange={(event) => field.change(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              field.cancel();
            }
          }}
          className="h-7 text-xs"
        />
      )}
    </InspectorField>
  );
}
