/**
 * The icons of a page: a picture of each for the editor, and which others the
 * package it came from has.
 */

const LOCATION = /^data-morph-/;
const MAX_PARTS = 80;
const MAX_MARKUP = 8_000;
const SVG = "http://www.w3.org/2000/svg";
/** What a page's styles may say of an icon, which its markup does not. */
const PAINT = [
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "opacity",
  "display",
] as const;

/** What an icon has no need of: work for the browser, or more than a picture. */
const NOT_PLAIN =
  /<(?:!|\?|[\w-]+:|(?:use|script|style|foreignObject|image|filter|animate\w*|set)\b)|\son\w+\s*=/i;

/** Whether markup from a page may be shown as a picture of an icon. */
export const isPlainIcon = (markup: string): boolean =>
  markup === "" || (markup.startsWith("<svg") && !NOT_PLAIN.test(markup));

/** One icon on its own as text, or empty when it is no plain drawing. */
function plainMarkup(icon: Element): string {
  for (const part of [icon, ...icon.querySelectorAll("*")]) {
    for (const { name } of [...part.attributes]) {
      if (LOCATION.test(name) || /^(?:class|style|on.*)$/i.test(name)) {
        part.removeAttribute(name);
      }
    }
  }
  icon.setAttribute("xmlns", SVG);
  const markup = new XMLSerializer().serializeToString(icon);
  return markup.length > MAX_MARKUP || !isPlainIcon(markup) ? "" : markup;
}

/** The shared drawing a `<use>` shows, when it is in the page. */
function drawnAt(use: Element, page: Document): Element | null {
  const link = use.getAttribute("href") ?? use.getAttribute("xlink:href") ?? "";
  return link.startsWith("#") ? page.getElementById(link.slice(1)) : null;
}

/** Puts a piece of a shared drawing, which stands elsewhere, in its place. */
function placeShared(use: Element, page: Document, copy: Element): boolean {
  const drawing = drawnAt(use, page);
  if (!drawing || drawing.querySelector("use")) return false;
  const group = page.createElementNS(SVG, "g");
  for (const { name, value } of [...use.attributes]) {
    if (!/^(?:x|y|width|height|id|xmlns.*|(?:xlink:)?href)$/.test(name)) {
      group.setAttribute(name, value);
    }
  }
  const [x, y] = ["x", "y"].map((name) => Number(use.getAttribute(name)) || 0);
  if (x || y) {
    const own = use.getAttribute("transform") ?? "";
    group.setAttribute("transform", `${own} translate(${x} ${y})`.trim());
  }
  const holds = /^(?:symbol|svg)$/.test(drawing.localName);
  for (const child of holds ? drawing.childNodes : [drawing]) {
    group.appendChild(child.cloneNode(true));
  }
  use.replaceWith(group);
  const box = holds && drawing.getAttribute("viewBox");
  if (box && !copy.hasAttribute("viewBox")) copy.setAttribute("viewBox", box);
  return true;
}

/**
 * An icon as it is drawn now, to be shown on its own as an image. Empty when
 * it is too large for that, not complete by itself or more than a drawing.
 */
export function iconMarkup(icon: Element): string {
  const parts = [icon, ...icon.querySelectorAll("*")];
  const page = icon.ownerDocument;
  const view = page.defaultView;
  if (parts.length > MAX_PARTS || !view) return "";
  const copy = icon.cloneNode(true) as Element;
  for (const [index, part] of [copy, ...copy.querySelectorAll("*")].entries()) {
    const style = view.getComputedStyle(parts[index]!);
    for (const name of PAINT) {
      const value = style.getPropertyValue(name);
      if (value) part.setAttribute(name, value);
    }
  }
  copy.setAttribute("color", view.getComputedStyle(icon).color || "#000");
  for (const use of [...copy.querySelectorAll("use")]) {
    if (!placeShared(use, page, copy)) return "";
  }
  const box = icon.getBoundingClientRect();
  if (!copy.hasAttribute("viewBox") && box.width > 0 && box.height > 0) {
    copy.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  }
  copy.setAttribute("width", "24");
  copy.setAttribute("height", "24");
  return plainMarkup(copy);
}

/** The longest side an icon is shown with, or has as the grid it is drawn on. */
const ICON_SIDE = 64;
/** A logo or a banner is wider than an icon. */
const ICON_RATIO = 2;
/** What moves, or holds more than shapes. */
const NOT_ICON = /^(?:animate\w*|set|script|foreignObject|image)$/i;

const isIconSize = (width: number, height: number): boolean =>
  Math.max(width, height) <= ICON_SIDE;

/**
 * Whether a drawing is an icon: a still one, about square and either shown
 * small or drawn on a small grid, as icon sets are. Any other is a graphic,
 * which an icon must not be offered for. One that turns as a whole, as a sign
 * of loading does, is still an icon.
 */
export function isIconDrawing(drawing: Element): boolean {
  const view = drawing.ownerDocument.defaultView;
  if (!view) return false;
  // With what it holds that is drawn elsewhere on the page, which may itself
  // show another one. A set goes on with what is added to it meanwhile.
  const all = new Set(drawing.querySelectorAll("*"));
  for (const part of all) {
    const shared =
      part.localName === "use" && drawnAt(part, drawing.ownerDocument);
    if (!shared) continue;
    for (const one of [shared, ...shared.querySelectorAll("*")]) all.add(one);
  }
  const parts = [...all];
  if (parts.some((part) => NOT_ICON.test(part.localName))) return false;
  const [, , gridWidth = 0, gridHeight = 0] = (
    drawing.getAttribute("viewBox") ?? ""
  )
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const hasGrid = gridWidth > 0 && gridHeight > 0;
  let { width, height } = drawing.getBoundingClientRect();
  if (!(width > 0 && height > 0)) {
    // Not shown at the moment: what its styles say of it.
    const style = view.getComputedStyle(drawing);
    const side = (name: string) => {
      const value = style.getPropertyValue(name);
      return value.endsWith("px") ? parseFloat(value) : 0;
    };
    [width, height] = [side("width"), side("height")];
  }
  const isSized = width > 0 && height > 0;
  const [across, down] = hasGrid ? [gridWidth, gridHeight] : [width, height];
  if (Math.max(across, down) > ICON_RATIO * Math.min(across, down)) return false;
  if (
    (hasGrid || isSized) &&
    !(hasGrid && isIconSize(gridWidth, gridHeight)) &&
    !(isSized && isIconSize(width, height))
  ) {
    return false;
  }
  return (
    parts.length <= MAX_PARTS &&
    parts.every((part) =>
      /^(?:none)?$/.test(
        view.getComputedStyle(part).getPropertyValue("animation-name"),
      ),
    )
  );
}

export type IconChoice = Readonly<{ name: string; markup: string }>;

export const MAX_ICON_CHOICES = 48;
/** An icon is asked for again under a longer name when this many are not. */
const MAX_TRIED = 120;

const EXPORTED = /^[A-Z][A-Za-z0-9]*$/;

/** What of a package's names fits what is looked for, the nearest first. */
export function matchingIconNames(
  names: readonly string[],
  query: string,
): string[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const joined = words.join("");
  const rank = (name: string) => {
    const plain = name.toLowerCase().replace(/^(?:icon|lucide)|icon$/g, "");
    if (plain === joined) return 0;
    return plain.startsWith(joined) ? 1 : 2;
  };
  return names
    .filter((name) => {
      const lower = name.toLowerCase();
      return EXPORTED.test(name) && words.every((word) => lower.includes(word));
    })
    .map((name) => [rank(name), name.length, name] as const)
    .sort(
      (one, other) =>
        one[0] - other[0] ||
        (words.length > 0 ? one[1] - other[1] : 0) ||
        (one[2] < other[2] ? -1 : 1),
    )
    .map(([, , name]) => name);
}

const flatName = (name: string) =>
  name.replace(/\//g, "_").replace(/\./g, "__");

/** Where a page's module has the package from: `import … from "here"`. */
export function packageAddress(module: string, name: string): string | null {
  for (const [, address] of module.matchAll(
    /(?:from\s*|import\s*)["']([^"']+)["']/g,
  )) {
    const path = address!.replace(/[?#].*$/, "");
    if (path.endsWith(`/${flatName(name)}.js`)) return address!;
  }
  return null;
}

type Loaded = Record<string, unknown> & { default?: Record<string, unknown> };
type Root = { render(node: unknown): void; unmount(): void };

const isComponent = (value: unknown): boolean =>
  typeof value === "function" ||
  (typeof value === "object" && value !== null && "$$typeof" in value);

/** A component's own code without its data, or null when it has none. */
function codeOf(component: unknown): string | null {
  let inner = component;
  for (let depth = 0; depth < 4 && typeof inner !== "function"; depth += 1) {
    const { render, type } = (inner ?? {}) as Loaded;
    inner = render ?? type;
  }
  if (typeof inner !== "function") return null;
  return Function.prototype.toString
    .call(inner)
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""')
    .replace(/\/\*.*?\*\//gs, "")
    .replace(/^\s*(?:async\s+)?function\s*[\w$]+/, "function");
}

/**
 * What the code calls, reads from something and draws. The names it has for
 * its parameters are left out: a minifier gives each other ones.
 */
function namesIn(code: string): Set<string> {
  const names = [
    ...code.matchAll(/([\w$]+)\s*\(/g),
    ...code.matchAll(/(?<!\.)\.\s*([\w$]+)/g),
    ...code.matchAll(/\(\s*([A-Za-z_$][\w$]*)\s*,/g),
  ];
  // A bundler numbers the same name of each file: React12.
  return new Set(names.map(([, name]) => name!.replace(/(?<=.)\d+$/, "")));
}

/** The code with its names numbered, those of properties kept. */
function shapeOf(code: string): string {
  const numbers = new Map<string, number>();
  return code.replace(
    /(?<![\w$]|(?<!\.)\.)[A-Za-z_$][\w$]*(?!\s*:|[\w$])/g,
    (name) => {
      if (!numbers.has(name)) numbers.set(name, numbers.size);
      return `$${numbers.get(name)}`;
    },
  );
}

/**
 * Whether one is made as `used` is. A package may hold much more than icons,
 * and a dialog or a tracker must not run to be looked at.
 */
function isMadeLike(used: unknown): (other: unknown) => boolean {
  const own = codeOf(used);
  if (own === null) return (other) => other === used;
  const names = namesIn(own);
  const shape = shapeOf(own);
  return (other) => {
    const code = codeOf(other);
    return (
      code !== null &&
      (shapeOf(code) === shape ||
        [...namesIn(code)].every((name) => names.has(name)))
    );
  };
}

/**
 * Icons of the package that `file` has one from, drawn by the page's own
 * React. The dev server has the whole package loaded already, so nothing is
 * added to the site and nothing is fetched from elsewhere. Null when the
 * package cannot be read here.
 */
export async function iconChoices(
  input: Readonly<{
    file: string;
    module: string;
    /** The icon that is there now: others made the same way are offered. */
    name: string;
    query: string;
    /** Where the dev server has the site's files. */
    base?: string;
  }>,
  page: Readonly<{
    read: (address: string) => Promise<string>;
    load: (address: string) => Promise<unknown>;
  }> = {
    read: async (address) => {
      const answer = await fetch(address);
      return answer.ok ? answer.text() : "";
    },
    load: (address) => import(/* @vite-ignore */ address),
  },
): Promise<IconChoice[] | null> {
  const address = packageAddress(
    await page.read(`${(input.base ?? "/").replace(/\/$/, "")}/${input.file}`),
    input.module,
  );
  if (!address) return null;
  const beside = (name: string) =>
    address.replace(`/${flatName(input.module)}.js`, `/${name}.js`);
  const [pack, react, dom] = (await Promise.all(
    [address, beside("react"), beside("react-dom_client")].map(page.load),
  )) as [Loaded, Loaded, Loaded];
  const from = (module: Loaded, name: string) =>
    (module[name] ?? module.default?.[name]) as
      ((...given: unknown[]) => unknown) | undefined;
  const createElement = from(react, "createElement");
  const createRoot = from(dom, "createRoot");
  if (!createElement || !createRoot) return null;
  const icons = { ...pack.default, ...pack } as Record<string, unknown>;
  const isOne = isMadeLike(icons[input.name]);
  const names = matchingIconNames(
    Object.keys(icons).filter(
      (name) => isComponent(icons[name]) && isOne(icons[name]),
    ),
    input.query,
  ).slice(0, MAX_TRIED);

  const quiet = { onUncaughtError() {}, onCaughtError() {} };
  const drawn: { name: string; host: Element; root: Root }[] = [];
  const choices: IconChoice[] = [];
  const seen = new Set<string>();
  try {
    for (const name of names) {
      const host = document.createElement("div");
      const root = createRoot(host, quiet) as Root;
      drawn.push({ name, host, root });
      root.render(createElement(icons[name], null));
    }
    // React draws in its own time; one that draws nothing is not waited for.
    let left = Infinity;
    for (let still = 0; still < 6 && left > 0;) {
      await new Promise((done) => setTimeout(done, 25));
      const now = drawn.filter(({ host }) => !host.firstChild).length;
      still = now < left ? 0 : still + 1;
      left = now;
    }
    for (const { name, host } of drawn) {
      const icon = host.firstElementChild;
      if (
        choices.length < MAX_ICON_CHOICES &&
        host.childNodes.length === 1 &&
        icon?.localName === "svg" &&
        icon.childNodes.length > 0
      ) {
        const markup = plainMarkup(icon);
        // One drawing often has several names.
        if (markup && !seen.has(markup)) {
          seen.add(markup);
          choices.push({ name, markup });
        }
      }
    }
  } finally {
    for (const { root } of drawn) {
      try {
        root.unmount();
      } catch {
        // The others are still to be taken away.
      }
    }
  }
  return choices;
}
