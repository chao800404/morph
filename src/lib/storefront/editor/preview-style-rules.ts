/**
 * The CSS rules of a rendered page that match one element.
 *
 * Reported with a selection so the editor can write a style that takes effect
 * and say where a value comes from. This side only reads what the browser
 * holds; which rule decides is worked out by the editor (`style-cascade.ts`).
 * The page is untrusted input there, so the report is bounded here and
 * checked again when it arrives.
 */

/** One rule of the page that matches the element. */
export type AppliedStyleRule = Readonly<{
  /** The stylesheet's address as the dev server names it, or null. */
  source: string | null;
  /** Those of its selectors that match, as the browser writes them. */
  selectors: readonly string[];
  /** What it holds for besides the selector; null when that is nothing. */
  media: string | null;
  /** Whether every condition around it holds now. */
  active: boolean;
  /** Its cascade layer's place, or null for a rule in none. */
  layer: number | null;
  declarations: readonly Readonly<{
    property: string;
    value: string;
    important: boolean;
  }>[];
}>;

export type AppliedStyleReport = Readonly<{
  /** The page's width the conditions were read at. */
  width: number;
  /** In the order of the page's stylesheets. */
  rules: readonly AppliedStyleRule[];
}>;

const MAX_RULES = 80;
const MAX_SELECTORS = 8;
const MAX_DECLARATIONS = 64;
const MAX_PROPERTY = 100;
const MAX_VALUE = 200;
const MAX_TEXT = 400;

/** Splits where `separator` stands outside brackets and quotes. */
function splitCss(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at]!;
    if (character === "\\") at += 1;
    else if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") quote = character;
    else if (character === "(" || character === "[") depth += 1;
    else if (character === ")" || character === "]") depth -= 1;
    else if (character === separator && depth === 0) {
      parts.push(text.slice(from, at));
      from = at + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** As the browser writes them back, where a shorthand is one entry. */
function declarationsOf(cssText: string): AppliedStyleRule["declarations"] {
  return splitCss(cssText, ";")
    .flatMap((entry) => {
      const colon = entry.indexOf(":");
      const property = entry.slice(0, colon).trim().toLowerCase();
      // A custom property styles nothing by itself.
      if (colon < 1 || property.startsWith("--")) return [];
      const said = entry.slice(colon + 1).trim();
      const value = said.replace(/\s*!\s*important$/i, "");
      return property.length <= MAX_PROPERTY
        ? [
            {
              property,
              value: value.slice(0, MAX_VALUE),
              important: value !== said,
            },
          ]
        : [];
    })
    .slice(0, MAX_DECLARATIONS);
}

type LayerNode = { name: string; children: LayerNode[] };

/** The page's cascade layers, in the order they are first named. */
function layerTree() {
  const root: LayerNode = { name: "", children: [] };
  return {
    root,
    enter(from: LayerNode, name: string | null): LayerNode {
      // One without a name is a layer of its own each time.
      if (!name) {
        const own = { name: "", children: [] };
        from.children.push(own);
        return own;
      }
      return name.split(".").reduce((node, part) => {
        const known = node.children.find((child) => child.name === part);
        if (known) return known;
        const added = { name: part, children: [] };
        node.children.push(added);
        return added;
      }, from);
    },
    /** A layer comes after the layers inside it. */
    places(): Map<LayerNode, number> {
      const places = new Map<LayerNode, number>();
      const visit = (node: LayerNode) => {
        node.children.forEach(visit);
        if (node !== root) places.set(node, places.size);
      };
      visit(root);
      return places;
    },
  };
}

type Around = Readonly<{
  source: string | null;
  media: readonly string[];
  active: boolean;
  layer: LayerNode;
  /** The selector `&` stands for. */
  parent: string | null;
}>;

/** A rule of any kind; the kinds differ in which of these they have. */
type AnyRule = {
  cssRules?: ArrayLike<unknown>;
  selectorText?: string;
  style?: { cssText: string };
  media?: { mediaText: string };
  conditionText?: string;
  name?: string;
  nameList?: ArrayLike<string>;
  layerName?: string | null;
  styleSheet?: AnySheet | null;
};
type AnySheet = {
  cssRules: ArrayLike<unknown>;
  media?: { mediaText: string } | null;
};

const kindOf = (rule: object) => {
  const named = Object.prototype.toString.call(rule).slice(8, -1);
  return named === "Object" ? rule.constructor.name : named;
};

/** The rules that match `element`. */
export function appliedStyleRules(element: Element): AppliedStyleReport {
  const view = element.ownerDocument.defaultView!;
  const layers = layerTree();
  const found: (Omit<AppliedStyleRule, "layer"> & { layer: LayerNode })[] = [];

  const matching = (selectors: readonly string[]) =>
    selectors.filter((selector) => {
      // What the editor itself draws on the page is not the site's.
      if (selector.includes("[data-storefront-")) return false;
      try {
        return element.matches(selector);
      } catch {
        return false;
      }
    });
  const under = (around: Around, media: string | undefined | null): Around =>
    !media || media === "all"
      ? around
      : {
          ...around,
          media: [...around.media, media],
          active: around.active && (view.matchMedia?.(media).matches ?? true),
        };
  const add = (selector: string, cssText: string, around: Around) => {
    const selectors = matching(splitCss(selector, ","));
    if (selectors.length === 0) return;
    const declarations = declarationsOf(cssText);
    if (declarations.length === 0) return;
    found.push({
      source: around.source,
      selectors: selectors
        .filter((entry) => entry.length <= MAX_TEXT)
        .slice(0, MAX_SELECTORS),
      media:
        around.media.length > 0
          ? around.media.join(" and ").slice(0, MAX_TEXT)
          : null,
      active: around.active,
      layer: around.layer,
      declarations,
    });
  };
  const walk = (rules: ArrayLike<unknown>, around: Around) => {
    for (const entry of Array.from(rules)) {
      const rule = entry as AnyRule;
      const inside = rule.cssRules ?? [];
      switch (kindOf(rule)) {
        case "CSSStyleRule": {
          const selector = splitCss(rule.selectorText ?? "", ",")
            .map((one) =>
              around.parent === null
                ? one
                : one.includes("&")
                  ? one.replaceAll("&", `:is(${around.parent})`)
                  : `:is(${around.parent}) ${one}`,
            )
            .join(", ");
          add(selector, rule.style?.cssText ?? "", around);
          if (inside.length > 0) walk(inside, { ...around, parent: selector });
          break;
        }
        case "CSSNestedDeclarations":
          if (around.parent !== null) {
            add(around.parent, rule.style?.cssText ?? "", around);
          }
          break;
        case "CSSMediaRule":
          walk(inside, under(around, rule.media?.mediaText));
          break;
        case "CSSSupportsRule":
          if (view.CSS?.supports(rule.conditionText ?? "")) {
            walk(inside, around);
          }
          break;
        case "CSSContainerRule":
          // Whether it holds is not for the page to ask; it is said as it is.
          walk(inside, {
            ...around,
            media: [...around.media, `@container ${rule.conditionText ?? ""}`],
          });
          break;
        case "CSSLayerStatementRule":
          for (const name of Array.from(rule.nameList ?? [])) {
            layers.enter(around.layer, name);
          }
          break;
        case "CSSLayerBlockRule":
          walk(inside, {
            ...around,
            layer: layers.enter(around.layer, rule.name ?? null),
          });
          break;
        case "CSSImportRule":
          if (rule.styleSheet) {
            const layer =
              rule.layerName === null || rule.layerName === undefined
                ? around.layer
                : layers.enter(around.layer, rule.layerName);
            sheet(rule.styleSheet, {
              ...under(around, rule.media?.mediaText),
              layer,
            });
          }
          break;
      }
    }
  };
  const sheet = (from: AnySheet, around: Around) => {
    let rules: ArrayLike<unknown>;
    try {
      rules = from.cssRules;
    } catch {
      // Another site's stylesheet, which a page may use but not read.
      return;
    }
    walk(rules, around);
  };

  for (const from of Array.from(element.ownerDocument.styleSheets)) {
    if (from.disabled) continue;
    const owner = from.ownerNode;
    const id =
      owner && "getAttribute" in owner
        ? (owner as Element).getAttribute("data-vite-dev-id")
        : null;
    sheet(
      from,
      under(
        {
          source: (id ?? from.href)?.slice(0, MAX_TEXT) ?? null,
          media: [],
          active: true,
          layer: layers.root,
          parent: null,
        },
        from.media?.mediaText,
      ),
    );
  }

  const places = layers.places();
  return {
    width: view.innerWidth,
    // The last ones are the ones that decide.
    rules: found.slice(-MAX_RULES).map((rule) => ({
      ...rule,
      layer: places.get(rule.layer) ?? null,
    })),
  };
}

const isText = (value: unknown, most: number): value is string =>
  typeof value === "string" && value.length <= most;
const isList = (value: unknown, most: number): value is unknown[] =>
  Array.isArray(value) && value.length <= most;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The report as a page sent it; null for anything else. */
export function readAppliedStyleReport(
  value: unknown,
): AppliedStyleReport | null {
  if (
    !isRecord(value) ||
    typeof value.width !== "number" ||
    !Number.isFinite(value.width) ||
    value.width < 0 ||
    !isList(value.rules, MAX_RULES)
  ) {
    return null;
  }
  const rules: AppliedStyleRule[] = [];
  for (const rule of value.rules) {
    if (
      !isRecord(rule) ||
      !(rule.source === null || isText(rule.source, MAX_TEXT)) ||
      !(rule.media === null || isText(rule.media, MAX_TEXT)) ||
      typeof rule.active !== "boolean" ||
      !(rule.layer === null || Number.isSafeInteger(rule.layer)) ||
      !isList(rule.selectors, MAX_SELECTORS) ||
      !rule.selectors.every((entry) => isText(entry, MAX_TEXT)) ||
      !isList(rule.declarations, MAX_DECLARATIONS)
    ) {
      return null;
    }
    const declarations: AppliedStyleRule["declarations"][number][] = [];
    for (const entry of rule.declarations) {
      if (
        !isRecord(entry) ||
        !isText(entry.property, MAX_PROPERTY) ||
        !isText(entry.value, MAX_VALUE) ||
        typeof entry.important !== "boolean"
      ) {
        return null;
      }
      declarations.push({
        property: entry.property,
        value: entry.value,
        important: entry.important,
      });
    }
    rules.push({
      source: rule.source,
      selectors: [...(rule.selectors as string[])],
      media: rule.media,
      active: rule.active,
      layer: rule.layer as number | null,
      declarations,
    });
  }
  return { width: value.width, rules };
}
