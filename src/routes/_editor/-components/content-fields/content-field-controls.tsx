import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectValue } from "@/components/ui/select";
import type { ThemeLinkBinding } from "@/lib/storefront/ast/theme-link-binding";
import {
  isExternalThemeLink,
  normalizeThemeLinkTarget,
  type ThemeLinkValue,
} from "@/lib/storefront/theme-link";
import { cn } from "@/lib/utils";
import { History, Link } from "lucide-react";
import { createContext, useContext, useId, useState } from "react";
import { InspectorSegmentedSwitch } from "../style-inspector/inspector-segmented-switch";
import {
  InspectorSelectContent,
  InspectorSelectItem,
  InspectorSelectTrigger,
} from "../style-inspector/inspector-select-control";

/**
 * The controls one content field is edited with: the labelled surface, the
 * link editor and the boolean toggle.
 *
 * One implementation for every place a declared field is edited: the Design
 * inspector, the Astro content fields, and the admin's collection item form
 * (`content-field-control.tsx`). They were part of
 * `editor-style-inspector.tsx`; they hold no editor state of their own.
 */

/** A page of this Theme a link may point at. */
export type InternalLinkPage = { path: string; label: string };

/**
 * One typography token for every field label in the Content & Fields module.
 *
 * Rule 19.3: a module's field names must share a token. Hand-writing a size per
 * control is what produced neighbouring labels at different sizes, so the size
 * lives here and `InspectorField` renders from the same value.
 */
export const inspectorFieldLabelClassName = "text-[11px] font-medium block";

/** The label-to-control gap shared by simple and compound content fields. */
export const inspectorFieldControlGroupClassName = "space-y-1";

/** Secondary copy under a field: descriptions, hints and explanations. */
export const inspectorFieldHintClassName = "text-[11px] text-muted-foreground";

/**
 * One inset for compound content fields.
 *
 * Direct fields use `InspectorField`'s 1.5 inset. Action, link and media
 * fields use this same inset so their controls do not become narrower just
 * because they are grouped in a card.
 */
export const inspectorContentCardClassName =
  "w-full min-w-0 space-y-2 rounded-lg border p-1.5 transition-all";

/**
 * The component file whose code defaults the content fields edit, when they
 * edit defaults rather than this page's content: a component with no
 * Document section behind it, under the page stand-in or elsewhere. Every
 * field then says so, so a default is never mistaken for this page's own
 * CMS value. Provided by the panel that decides where the edit is written.
 */
export const InspectorCodeDefaultContext = createContext<string | null>(null);
/** Said once for a whole list of fields, by `InspectorCodeDefaultBadge`. */
export const InspectorCodeDefaultSaidContext = createContext(false);

/** One surface for a simple text/number/boolean content field. */
const inspectorContentFieldClassName =
  "w-full min-w-0 space-y-1 rounded-lg border p-1.5 shadow-xs transition-all duration-150";

/**
 * A boolean field, rendered with the shared Checkbox rather than a bare input.
 *
 * Rule 19: field controls take their visuals from the shared primitives, so
 * focus ring, disabled state and dark-mode treatment match every other control
 * instead of being re-invented per module.
 */
export function InspectorToggleField({
  label,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      <label
        htmlFor={id}
        className={cn(inspectorFieldHintClassName, "cursor-pointer")}
      >
        {label}
      </label>
    </div>
  );
}

/**
 * Chooses whether a link points inside the store or out of it.
 *
 * The choice is the element, not the value: `<Link>` resolves against this
 * Theme's routes and cannot leave the store, while `<a>` addresses anything.
 * Selecting a side therefore rewrites the component source, which is why this
 * is a pair of buttons rather than a field the author types into.
 */
function LinkDestinationKindSwitch({
  binding,
  disabled,
  onSwitch,
}: {
  binding: ThemeLinkBinding;
  disabled?: boolean;
  onSwitch: (target: "router" | "anchor") => void;
}) {
  const options = [
    {
      id: "router" as const,
      label: "In store",
      title: "Render with the router's <Link> and choose a page",
    },
    {
      id: "anchor" as const,
      label: "External",
      title: "Render with a plain <a> and enter any address",
    },
  ];
  return (
    <InspectorSegmentedSwitch
      value={binding === "router" ? "router" : "anchor"}
      options={options}
      disabled={disabled}
      ariaLabel="Link destination kind"
      onChange={onSwitch}
    />
  );
}

/** What a link leads to, each given in its own way. */
type LinkKind = "page" | "url" | "email" | "phone" | "section";
const LINK_KINDS: readonly LinkKind[] = [
  "page",
  "url",
  "email",
  "phone",
  "section",
];
const LINK_KIND_LABELS: Readonly<Record<LinkKind, string>> = {
  page: "This store",
  url: "External URL",
  email: "Email",
  phone: "Phone",
  section: "Section",
};
const LINK_INPUT_NAMES: Readonly<Record<LinkKind, string>> = {
  page: "page",
  url: "path or URL",
  email: "email address",
  phone: "phone number",
  section: "section id",
};
const LINK_PLACEHOLDERS: Readonly<Record<LinkKind, string>> = {
  page: "",
  url: "/about or https://example.com",
  email: "hello@example.com",
  phone: "+886 2 1234 5678",
  section: "contact",
};
const LINK_PREFIXES: Readonly<Partial<Record<LinkKind, string>>> = {
  email: "mailto:",
  phone: "tel:",
  section: "#",
};

const linkKindOf = (href: string): LinkKind => {
  const address = href.trim();
  if (/^mailto:/i.test(address)) return "email";
  if (/^tel:/i.test(address)) return "phone";
  if (address.startsWith("#")) return "section";
  return isExternalThemeLink(address) ? "url" : "page";
};

/** An address as its own kind of input shows it, and back. */
const addressText = (kind: LinkKind, href: string) =>
  href.trim().slice(LINK_PREFIXES[kind]?.length ?? 0);
const addressOf = (kind: LinkKind, typed: string) => {
  const prefix = LINK_PREFIXES[kind];
  if (!prefix) return typed;
  let address = typed.trim();
  if (address.toLowerCase().startsWith(prefix)) {
    address = address.slice(prefix.length);
  }
  if (kind === "phone") address = address.replace(/[\s()-]/g, "");
  return address ? prefix + address : "";
};

/**
 * Editor for one `type: "link"` content field.
 *
 * The source element decides which destination control is valid: a plain
 * `<a href>` gets a free-form path/URL input, while TanStack `<Link to>` gets a
 * picker backed by this Theme's static route registry. When source analysis is
 * unavailable, retain the legacy value-driven toggle for compatibility.
 */
export function InspectorLinkField({
  label,
  description,
  value,
  pages,
  binding = "unknown",
  disabled,
  isFocused,
  onChange,
  onSwitchBinding,
  labelControl,
  destinationOverride,
  showTarget = true,
  showAdvancedOptions = true,
}: {
  label: string;
  description?: string;
  value: ThemeLinkValue;
  pages: readonly InternalLinkPage[];
  /** How the component sends this destination to the page. */
  binding?: ThemeLinkBinding;
  disabled?: boolean;
  isFocused?: boolean;
  onChange: (next: ThemeLinkValue) => void;
  labelControl?: React.ReactNode;
  /** An unavailable destination replaces controls while preserving binding guards. */
  destinationOverride?: React.ReactNode;
  showTarget?: boolean;
  /** Scalar legacy fields cannot persist structured link metadata. */
  showAdvancedOptions?: boolean;
  /** Rewrites the element between `<Link>` and `<a>`. */
  onSwitchBinding?: (target: "router" | "anchor") => void;
}) {
  const isExternal = isExternalThemeLink(value.href);
  // What the author chose before giving an address of that kind; what the
  // address itself is otherwise.
  const [chosen, setChosen] = useState<{
    href: string;
    kind: LinkKind;
  } | null>(null);
  const inferred = linkKindOf(value.href);
  const kind: LinkKind =
    binding === "router"
      ? "page"
      : chosen?.href === value.href
        ? chosen.kind
        : inferred === "page" && binding === "anchor"
          ? "url"
          : inferred;
  const showDestination = destinationOverride === undefined;
  // A plain `<a>` takes any address, a page's own path among them, as typed.
  const kinds = LINK_KINDS.filter(
    (entry) => entry !== "page" || binding === "unknown",
  );
  const patch = (changes: Partial<ThemeLinkValue>) =>
    onChange({ ...value, ...changes });

  return (
    <div
      className={cn(
        inspectorContentCardClassName,
        isFocused
          ? "border-ring bg-primary/5 ring-1 ring-ring-halo"
          : "bg-muted/20",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Link className="size-3 text-muted-foreground" />
          <span>{label}</span>
        </span>
        <div className="flex min-w-0 items-center gap-1">
          {showDestination && binding !== "router" ? (
            <Select
              value={kind}
              onValueChange={(next) =>
                setChosen({ href: value.href, kind: next as LinkKind })
              }
              disabled={disabled}
            >
              <InspectorSelectTrigger
                className="h-7 w-auto min-w-0"
                aria-label={`${label} type`}
              >
                <SelectValue />
              </InspectorSelectTrigger>
              <InspectorSelectContent>
                {kinds.map((entry) => (
                  <InspectorSelectItem key={entry} value={entry}>
                    {entry === "url" && binding === "anchor"
                      ? "Path or URL"
                      : LINK_KIND_LABELS[entry]}
                  </InspectorSelectItem>
                ))}
              </InspectorSelectContent>
            </Select>
          ) : null}
          {showDestination && onSwitchBinding ? (
            <LinkDestinationKindSwitch
              binding={binding}
              disabled={disabled}
              onSwitch={onSwitchBinding}
            />
          ) : null}
        </div>
      </div>

      {labelControl}

      {showDestination && !onSwitchBinding && binding === "router" ? (
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          This link is rendered by the router, so it can only point at a page of
          this store.
        </p>
      ) : null}

      {!showDestination ? (
        destinationOverride
      ) : kind === "page" ? (
        <Select
          value={
            pages.some((page) => page.path === value.href) ? value.href : ""
          }
          onValueChange={(next) => patch({ href: next })}
          disabled={disabled || pages.length === 0}
        >
          <InspectorSelectTrigger
            className="h-7 w-full"
            aria-label={`${label} page`}
          >
            <SelectValue
              placeholder={
                pages.length === 0 ? "No pages yet" : "Choose a page"
              }
            />
          </InspectorSelectTrigger>
          <InspectorSelectContent>
            {pages.map((page) => (
              <InspectorSelectItem key={page.path} value={page.path}>
                {page.label}
              </InspectorSelectItem>
            ))}
          </InspectorSelectContent>
        </Select>
      ) : (
        <Input
          // An address set from outside, as by Undo, is the one shown.
          key={`${kind}:${value.href}`}
          defaultValue={
            kind === inferred || (kind === "url" && inferred === "page")
              ? addressText(kind, value.href)
              : ""
          }
          onBlur={(event) => {
            const typed = event.currentTarget.value;
            // Another kind was looked at, and nothing written for it.
            const same =
              kind === inferred || (kind === "url" && inferred === "page");
            if (!typed && !same) return;
            patch({ href: addressOf(kind, typed) });
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.currentTarget.blur();
            }
          }}
          disabled={disabled}
          placeholder={LINK_PLACEHOLDERS[kind]}
          inputMode={
            kind === "email" ? "email" : kind === "phone" ? "tel" : undefined
          }
          className="h-7 text-xs font-mono"
          aria-label={`${label} ${LINK_INPUT_NAMES[kind]}`}
        />
      )}

      {showDestination && (showTarget || showAdvancedOptions) ? (
        <div
          className={showAdvancedOptions ? "grid grid-cols-2 gap-2" : undefined}
        >
          {showTarget ? (
            <div className={inspectorFieldControlGroupClassName}>
              <label
                className={cn(
                  inspectorFieldLabelClassName,
                  "text-muted-foreground",
                )}
              >
                Open in
              </label>
              <Select
                value={normalizeThemeLinkTarget(value.target)}
                onValueChange={(next) =>
                  patch({ target: next === "_blank" ? "_blank" : "_self" })
                }
                disabled={disabled}
              >
                <InspectorSelectTrigger className="h-7 w-full">
                  <SelectValue placeholder="Same tab" />
                </InspectorSelectTrigger>
                <InspectorSelectContent>
                  <InspectorSelectItem value="_self">
                    Same tab
                  </InspectorSelectItem>
                  <InspectorSelectItem value="_blank">
                    New tab
                  </InspectorSelectItem>
                </InspectorSelectContent>
              </Select>
            </div>
          ) : null}
          {showAdvancedOptions ? (
            <div className={inspectorFieldControlGroupClassName}>
              <label
                className={cn(
                  inspectorFieldLabelClassName,
                  "text-muted-foreground",
                )}
              >
                Tooltip
              </label>
              <Input
                key={value.title ?? ""}
                defaultValue={value.title ?? ""}
                onBlur={(event) => patch({ title: event.currentTarget.value })}
                disabled={disabled}
                placeholder="title"
                className="h-7 text-xs"
                aria-label={`${label} tooltip`}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {showDestination && showAdvancedOptions ? (
        <>
          <div className={inspectorFieldControlGroupClassName}>
            <label
              className={cn(
                inspectorFieldLabelClassName,
                "text-muted-foreground",
              )}
            >
              Accessible name
            </label>
            <Input
              key={value.ariaLabel ?? ""}
              defaultValue={value.ariaLabel ?? ""}
              onBlur={(event) =>
                patch({ ariaLabel: event.currentTarget.value })
              }
              disabled={disabled}
              placeholder="Describes the link when its text does not"
              className="h-7 text-xs"
              aria-label={`${label} accessible name`}
            />
          </div>

          {/* rel="noopener noreferrer" is added automatically for a new tab, so
          nofollow is the only part of rel an author decides. */}
          <InspectorToggleField
            label="Tell search engines not to follow (nofollow)"
            checked={value.nofollow === true}
            disabled={disabled}
            onCheckedChange={(next) => patch({ nofollow: next })}
          />

          {/* Browsers ignore download across origins, so it is only offered for a
          destination inside this store. */}
          {!isExternal ? (
            <InspectorToggleField
              label="Download instead of opening"
              checked={value.download === true}
              disabled={disabled}
              onCheckedChange={(next) => patch({ download: next })}
            />
          ) : null}
        </>
      ) : null}

      {description ? (
        <p className={cn(inspectorFieldHintClassName, "leading-relaxed")}>
          {description}
        </p>
      ) : null}
    </div>
  );
}

export function InspectorCodeDefaultBadge({ file }: { file: string }) {
  return (
    <span
      data-slot="inspector-code-default-badge"
      title={`Saved into ${file}. Every place that renders this component without a value of its own shows it. It is not this page's content.`}
      className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1 text-[10px] font-medium text-amber-700 dark:text-amber-300"
    >
      Component code default
    </span>
  );
}

export function InspectorField({
  label,
  isFocused = false,
  onReset,
  published,
  children,
}: {
  label: string;
  isFocused?: boolean;
  /** Offered when the live site says something else for it. */
  published?: PublishedFieldValue;
  /** Offered when this page stores a value the component has a default for. */
  onReset?: () => void;
  children: React.ReactNode;
}) {
  const codeDefaultFile = useContext(InspectorCodeDefaultContext);
  const isSaid = useContext(InspectorCodeDefaultSaidContext);
  const labelText = (
    <label
      className={cn(
        inspectorFieldLabelClassName,
        "transition-colors",
        isFocused ? "text-primary font-medium" : "text-muted-foreground",
      )}
    >
      {label}
    </label>
  );
  // A code default edits the component for every place that renders it
  // without a value of its own; it is not this page's content.
  const labelElement = codeDefaultFile && !isSaid ? (
    <div className="flex flex-wrap items-center justify-between gap-1">
      {labelText}
      <InspectorCodeDefaultBadge file={codeDefaultFile} />
    </div>
  ) : (
    labelText
  );
  return (
    <div
      data-slot="inspector-content-field"
      data-content-store={codeDefaultFile ? "source-default" : "document"}
      className={cn(
        inspectorContentFieldClassName,
        isFocused
          ? "border-ring bg-primary/5 ring-1 ring-ring-halo"
          : "bg-muted/20",
      )}
    >
      {onReset ? (
        <div className="flex items-center justify-between gap-2">
          {labelElement}
          <button
            type="button"
            onClick={onReset}
            className="shrink-0 text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            title={`Remove this page's ${label} and show the component's default`}
          >
            Use code default
          </button>
        </div>
      ) : (
        labelElement
      )}
      <div className="w-full min-w-0">{children}</div>
      {published ? <UsePublishedButton label={label} {...published} /> : null}
    </div>
  );
}

export type PublishedFieldValue = Readonly<{
  value?: string;
  onClick: () => void;
}>;

/** The one control for it, wherever the value is stored. */
export function UsePublishedButton({
  label,
  value,
  onClick,
}: {
  label: string;
  /** What it goes back to. */
  value?: string;
  onClick: () => void;
}) {
  const said = value?.replace(/^(["'`])([\s\S]*)\1$/, "$2").trim();
  return (
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span className="min-w-0 truncate" title={said}>
        {said === undefined
          ? "Changed since publishing"
          : `Published: ${said || "empty"}`}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={`Use published ${label}`}
        title={`Use the published ${label.toLowerCase()}`}
        onClick={onClick}
        className="size-6 shrink-0"
      >
        <History />
      </Button>
    </div>
  );
}
