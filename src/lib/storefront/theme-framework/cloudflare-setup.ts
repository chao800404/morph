import { parse, parseExpression } from "@babel/parser";
import type {
  ImportDeclaration,
  Node,
  ObjectExpression,
  Program,
} from "@babel/types";
import { resolveThemeStartServerEntry } from "../compiler/theme-start-toolchain";
import {
  compatibleThemeVersion,
  lockedThemeVersion,
} from "../compiler/theme-dependency-install";
import { planAuthorSteps } from "./astro-prebuild-scripts";
import { isAdapterlessAllStaticAstroCandidate } from "./astro-static-output";
import { runtimeValue } from "./literal-config";
import { detectPagesFunctionsProject } from "./pages-functions";
import { startWorkersPreset } from "./start-workers-preset";
import { hasThemeLockfile } from "./theme-package-files";
import {
  astroCloudflareSetup,
  themeToolchainForFramework,
  type ThemeToolchain,
} from "./theme-toolchains";
import { selectThemeToolchain } from "./theme-toolchain-selection";

/**
 * What an imported project that has no Cloudflare setup needs to have one:
 * the changes Cloudflare's own automatic configuration makes
 * (https://developers.cloudflare.com/workers/framework-guides/automatic-configuration/),
 * planned here and written only once the author has confirmed them.
 *
 * The config is read as code and edited in place, never evaluated. Whatever
 * cannot be read for certain is a refusal that names the file and the reason:
 * a project's own setup is never guessed at, replaced or repaired.
 */
type SourceFile = Readonly<{ path: string; content: string }>;

export type CloudflareSetupEdit = Readonly<{
  path: string;
  content: string;
  isNew: boolean;
}>;

export type CloudflareSetupPackage = Readonly<{
  name: string;
  version: string;
  /** What package.json asked for before, where it did. */
  from: string | null;
}>;

export type CloudflareSetupPlan =
  | Readonly<{ kind: "none" }>
  | Readonly<{
      kind: "refused";
      code: "CLOUDFLARE_SETUP_UNSUPPORTED";
      message: string;
    }>
  | Readonly<{
      kind: "ready";
      framework: ThemeToolchain["framework"];
      toolchain: ThemeToolchain;
      edits: readonly CloudflareSetupEdit[];
      packages: readonly CloudflareSetupPackage[];
      /** What the project stops being built for, in the author's words. */
      removes: readonly string[];
      /** What will not run or be read on Cloudflare. */
      notices: readonly string[];
    }>;

/** The Workers runtime behaviour a new setup is pinned to. */
export const CLOUDFLARE_SETUP_COMPATIBILITY_DATE = "2026-09-01";

const CLOUDFLARE_CONFIGS = [
  "wrangler.jsonc",
  "wrangler.json",
  "wrangler.toml",
  "cloudflare.config.ts",
];
const VITE_CONFIG = /^vite\.config\.[cm]?[jt]s$/;
const ASTRO_CONFIG = /^astro\.config\.[cm]?[jt]s$/;
const NITRO = "nitro/vite";
const NETLIFY = "@netlify/vite-plugin-tanstack-start";

/** The variable each host sets in its own builds, and nowhere else. */
const HOST_VARIABLES: Readonly<Record<string, readonly string[]>> = {
  [NETLIFY]: ["NETLIFY"],
  [NITRO]: ["VERCEL", "NETLIFY", "RENDER", "RAILWAY_ENVIRONMENT"],
};

const ASTRO_HOST_ADAPTERS: Readonly<Record<string, string>> = {
  "@astrojs/node": "Node.js",
  "@astrojs/vercel": "Vercel",
  "@astrojs/netlify": "Netlify",
};

class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message);
};

/** About the project's config; the caller puts the file's name before it. */
class ConfigRefusal extends Refusal {}
const refuseConfig = (message: string): never => {
  throw new ConfigRefusal(message);
};

function inConfig<T>(path: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ConfigRefusal)
      return refuse(`${path} ${error.message}`);
    throw error;
  }
}

type Splice = Readonly<{ start: number; end: number; text: string }>;

function applySplices(source: string, splices: readonly Splice[]): string {
  let result = source;
  for (const splice of [...splices].sort((a, b) => b.start - a.start)) {
    result =
      result.slice(0, splice.start) + splice.text + result.slice(splice.end);
  }
  return result;
}

function walk(value: unknown, visitNode: (node: Node) => boolean | void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visitNode);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof (value as { type?: unknown }).type === "string") {
    if (visitNode(value as Node) === false) return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "loc" || key === "extra" || key.endsWith("omments")) continue;
    walk(child, visitNode);
  }
}

function parseProgram(path: string, source: string): Program {
  try {
    return parse(source, {
      sourceType: "module",
      plugins: path.endsWith("ts") ? ["typescript"] : [],
    }).program;
  } catch {
    return refuse(`${path} could not be read. Fix its syntax first.`);
  }
}

const propertyName = (node: Node): string | null =>
  (node.type === "ObjectProperty" || node.type === "ObjectMethod") &&
  !node.computed
    ? node.key.type === "Identifier"
      ? node.key.name
      : node.key.type === "StringLiteral"
        ? node.key.value
        : null
    : null;

const isFunction = (node: Node) =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

/** `const <name> = <value>`, once, at the top of the file. */
function topLevelConst(program: Program, name: string): Node | null {
  for (const statement of program.body) {
    if (
      statement.type !== "VariableDeclaration" ||
      statement.kind !== "const"
    ) {
      continue;
    }
    for (const declaration of statement.declarations) {
      if (
        declaration.id.type === "Identifier" &&
        declaration.id.name === name
      ) {
        return declaration.init ? runtimeValue(declaration.init) : null;
      }
    }
  }
  return null;
}

/**
 * The object the config exports: written there, held in a constant, or
 * returned by the function the config is, whichever way `defineConfig` wraps
 * it. Null where more than one object could be the config.
 */
function configObject(program: Program): ObjectExpression | null {
  const exported = program.body.find(
    (statement) => statement.type === "ExportDefaultDeclaration",
  );
  if (exported?.type !== "ExportDefaultDeclaration") return null;
  let value: Node | null = runtimeValue(exported.declaration);
  for (let depth = 0; value && depth < 6; depth += 1) {
    if (value.type === "ObjectExpression") return value;
    if (value.type === "Identifier") {
      value = topLevelConst(program, value.name);
    } else if (
      value.type === "CallExpression" &&
      value.callee.type === "Identifier" &&
      value.callee.name === "defineConfig" &&
      value.arguments.length === 1
    ) {
      value = runtimeValue(value.arguments[0]!);
    } else if (
      value.type === "ArrowFunctionExpression" ||
      value.type === "FunctionExpression" ||
      value.type === "FunctionDeclaration"
    ) {
      if (value.body.type !== "BlockStatement") {
        value = runtimeValue(value.body);
        continue;
      }
      const returns: Node[] = [];
      walk(value.body, (node) => {
        if (isFunction(node) || node.type === "FunctionDeclaration")
          return false;
        if (node.type === "ReturnStatement") returns.push(node);
      });
      const only = returns[0];
      value =
        returns.length === 1 &&
        only?.type === "ReturnStatement" &&
        only.argument
          ? runtimeValue(only.argument)
          : null;
    } else {
      return null;
    }
  }
  return null;
}

/** A property of an object literal no later spread can replace. */
function ownProperty(object: ObjectExpression, name: string) {
  const named = object.properties.filter((prop) => propertyName(prop) === name);
  const property = named[0];
  if (named.length > 1 || (property && property.type !== "ObjectProperty")) {
    return refuseConfig(`sets "${name}" in a form Morph cannot read.`);
  }
  const after = property ? object.properties.indexOf(property) + 1 : 0;
  if (
    object.properties
      .slice(after)
      .some(
        (prop) => prop.type === "SpreadElement" || propertyName(prop) === null,
      )
  ) {
    return refuseConfig(
      `spreads another object where that object may set "${name}". Write ${name} in the config itself, after any spread.`,
    );
  }
  return property?.type === "ObjectProperty" ? property : null;
}

type Imported = Readonly<{ declaration: ImportDeclaration; local: string }>;

/** The one runtime name a config imports from a package, or null. */
function importOf(program: Program, module: string): Imported | null {
  const found = program.body.filter(
    (statement): statement is ImportDeclaration =>
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      statement.source.value === module,
  );
  if (found.length === 0) return null;
  const declaration = found[0]!;
  if (found.length > 1 || declaration.specifiers.length !== 1) {
    return refuseConfig(
      `imports more than one thing from "${module}", so Morph cannot tell what else uses it.`,
    );
  }
  return { declaration, local: declaration.specifiers[0]!.local.name };
}

/** Every use of a name outside the import that brings it in. */
function usesOf(program: Program, imported: Imported): Node[] {
  const uses: Node[] = [];
  walk(program, (node) => {
    if (node === imported.declaration) return false;
    if (
      (node.type === "Identifier" || node.type === "JSXIdentifier") &&
      node.name === imported.local
    ) {
      uses.push(node);
    }
  });
  return uses;
}

const callOf = (node: Node | null | undefined, local: string) => {
  const value = node ? runtimeValue(node) : null;
  return value?.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    value.callee.name === local
    ? value
    : null;
};

/** `process.env.NAME`, alone or as `Boolean(...)` / `!!...`: NAME. */
function environmentName(program: Program, node: Node): string | null {
  let value: Node | null = runtimeValue(node);
  for (let depth = 0; value && depth < 6; depth += 1) {
    if (value.type === "Identifier") {
      value = topLevelConst(program, value.name);
    } else if (
      value.type === "CallExpression" &&
      value.callee.type === "Identifier" &&
      value.callee.name === "Boolean" &&
      value.arguments.length === 1
    ) {
      value = runtimeValue(value.arguments[0]!);
    } else if (
      value.type === "UnaryExpression" &&
      value.operator === "!" &&
      value.argument.type === "UnaryExpression" &&
      value.argument.operator === "!"
    ) {
      value = runtimeValue(value.argument.argument);
    } else if (value.type === "MemberExpression" && !value.computed) {
      const { object, property } = value;
      return property.type === "Identifier" &&
        object.type === "MemberExpression" &&
        !object.computed &&
        object.object.type === "Identifier" &&
        object.object.name === "process" &&
        object.property.type === "Identifier" &&
        object.property.name === "env"
        ? property.name
        : null;
    } else {
      return null;
    }
  }
  return null;
}

/**
 * Whether a plugins entry is `...(cond ? [plugin()] : [])` (or `cond &&`)
 * where `cond` is one host's own build variable: off everywhere else, so it
 * is left as the author wrote it.
 */
function onlyOnHost(program: Program, element: Node, hosts: readonly string[]) {
  const value = runtimeValue(
    element.type === "SpreadElement" ? element.argument : element,
  );
  const test =
    value.type === "ConditionalExpression"
      ? value.test
      : value.type === "LogicalExpression" && value.operator === "&&"
        ? value.left
        : null;
  const name = test ? environmentName(program, test) : null;
  return name !== null && hosts.includes(name);
}

/** The whole line of a statement, or of a list entry with its comma. */
function removal(source: string, node: Node): Splice {
  let start = node.start!;
  let end = node.end!;
  const comma = /^\s*,/.exec(source.slice(end));
  if (comma) end += comma[0].length;
  const lead = /[ \t]*$/.exec(source.slice(0, start))![0].length;
  const newline = /^[ \t]*\r?\n/.exec(source.slice(end));
  if (newline && /(?:^|\n)$/.test(source.slice(0, start - lead))) {
    start -= lead;
    end += newline[0].length;
  }
  return { start, end, text: "" };
}

/** `import ...` written as the config writes its own. */
function importSplice(
  program: Program,
  source: string,
  what: string,
  module: string,
): Splice {
  const first = program.body.find((node) => node.type === "ImportDeclaration");
  const quote =
    first?.type === "ImportDeclaration" ? source[first.source.start!]! : '"';
  const semicolon =
    !first || source.slice(first.start!, first.end!).endsWith(";") ? ";" : "";
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const at = first?.start ?? 0;
  return {
    start: at,
    end: at,
    text: `import ${what} from ${quote}${module}${quote}${semicolon}${newline}`,
  };
}

const indentAt = (source: string, at: number) =>
  /[ \t]*$/.exec(source.slice(0, at))![0];

function refuseTakenName(path: string, program: Program) {
  walk(program, (node) => {
    if (node.type === "Identifier" && node.name === "cloudflare") {
      refuse(
        `${path} already uses the name "cloudflare". Rename it, then import the project again.`,
      );
    }
  });
}

/** Every module specifier a source file names, however it names it. */
const NITRO_IMPORT =
  /(?:from|import|require)\s*\(?\s*["'](nitro(?:pack)?(?:\/[^"']*)?|#nitro[^"']*|nitro-[^"']*)["']/;
const CODE = /\.(?:[cm]?[jt]sx?|astro|vue|svelte)$/;

/** A host's own configuration file, and the settings of it a move would lose. */
function refuseHostSettings(byPath: ReadonlyMap<string, string>) {
  const vercel = byPath.get("vercel.json");
  if (vercel !== undefined) {
    let config: unknown;
    try {
      config = JSON.parse(vercel);
    } catch {
      refuse(
        "vercel.json could not be read, so Morph cannot tell what would be lost without Vercel.",
      );
    }
    const lost = Object.keys((config ?? {}) as object).filter((key) =>
      [
        "crons",
        "functions",
        "headers",
        "images",
        "redirects",
        "rewrites",
        "routes",
      ].includes(key),
    );
    if (lost.length > 0) {
      refuse(
        `vercel.json sets ${lost.join(", ")}, which only Vercel applies. Move what the site needs into the project (Cloudflare reads public/_headers and public/_redirects), remove it from vercel.json, then import again.`,
      );
    }
  }
  const netlify = byPath.get("netlify.toml");
  if (netlify !== undefined) {
    const lost = [
      ...new Set(
        [
          ...netlify.matchAll(
            /^[ \t]*\[+[ \t]*["']?(redirects|headers|functions|edge_functions|plugins)\b/gm,
          ),
        ].map((match) => match[1]!),
      ),
    ];
    if (lost.length > 0) {
      refuse(
        `netlify.toml sets ${lost.join(", ")}, which only Netlify applies. Move what the site needs into the project (Cloudflare reads public/_headers and public/_redirects), remove it from netlify.toml, then import again.`,
      );
    }
  }
  const functions = [...byPath.keys()].find((path) =>
    /^netlify\/(?:edge-)?functions\//.test(path),
  );
  if (functions) refuse(`${functions} runs only on Netlify.`);
}

/** What the config still turns on or off by a host that is not Cloudflare. */
function hostSwitches(path: string, content: string): string[] {
  const names = new Set(
    content.match(/\b(?:NETLIFY|VERCEL|RENDER|RAILWAY)(?:_[A-Z_]+)?\b/g),
  );
  return names.size === 0
    ? []
    : [
        `${path} reads ${[...names].join(", ")}, which Cloudflare does not set. What it turns on for that host, such as a plugin or prerendering, stays off.`,
      ];
}

type Manifest = Record<string, unknown>;
const dependencyGroups = ["dependencies", "devDependencies"] as const;
const stringMap = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function declared(manifest: Manifest, name: string): string | null {
  for (const group of dependencyGroups) {
    const version = stringMap(manifest[group])[name];
    if (typeof version === "string") return version;
  }
  return null;
}

/**
 * package.json with these versions set where the package is declared, or added
 * to devDependencies, every other character kept. The result is parsed and
 * compared with what was meant before it is used.
 */
export function setManifestVersions(
  source: string,
  versions: Readonly<Record<string, string>>,
): string | null {
  let manifest: Manifest;
  let root: Node;
  const at = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const text = source.slice(at);
  try {
    manifest = JSON.parse(text) as Manifest;
    root = parseExpression(text);
  } catch {
    return null;
  }
  if (root.type !== "ObjectExpression") return null;
  const expected = structuredClone(manifest);
  const splices: Splice[] = [];
  const unit = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const group = (name: string) => {
    const property =
      root.type === "ObjectExpression"
        ? root.properties.find((prop) => propertyName(prop) === name)
        : undefined;
    return property?.type === "ObjectProperty" &&
      property.value.type === "ObjectExpression"
      ? property.value
      : null;
  };
  const added: string[] = [];
  for (const [name, version] of Object.entries(versions)) {
    const holder = dependencyGroups.find(
      (key) => typeof stringMap(manifest[key])[name] === "string",
    );
    if (!holder) {
      expected.devDependencies = {
        ...stringMap(expected.devDependencies),
        [name]: version,
      };
      added.push(`${JSON.stringify(name)}: ${JSON.stringify(version)}`);
      continue;
    }
    (expected[holder] as Record<string, unknown>)[name] = version;
    const property = group(holder)?.properties.find(
      (prop) => propertyName(prop) === name,
    );
    if (property?.type !== "ObjectProperty") return null;
    splices.push({
      start: property.value.start!,
      end: property.value.end!,
      text: JSON.stringify(version),
    });
  }
  if (added.length > 0) {
    const dev = group("devDependencies");
    const last = (dev ?? root).properties.at(-1);
    const separator = `,${newline}${unit}${unit}`;
    if (dev && last) {
      splices.push({
        start: last.end!,
        end: last.end!,
        text: separator + added.join(separator),
      });
    } else {
      const entries = `{${newline}${unit}${unit}${added.join(separator)}${newline}${unit}}`;
      if (dev) {
        splices.push({ start: dev.start!, end: dev.end!, text: entries });
      } else if (last) {
        splices.push({
          start: last.end!,
          end: last.end!,
          text: `,${newline}${unit}"devDependencies": ${entries}`,
        });
      } else {
        return null;
      }
    }
  }
  const result = applySplices(text, splices);
  try {
    const same = (value: unknown): unknown =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, child]) => [key, same(child)]),
          )
        : value;
    if (
      JSON.stringify(same(JSON.parse(result))) !==
      JSON.stringify(same(expected))
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return source.slice(0, at) + result;
}

/** A Worker name made from the project's own. */
function workerName(manifest: Manifest): string {
  const name = String(typeof manifest.name === "string" ? manifest.name : "")
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 54)
    .replace(/^-+|-+$/g, "");
  return name || "my-site";
}

type Converted = Readonly<{
  edits: readonly CloudflareSetupEdit[];
  versions: Readonly<Record<string, string>>;
  removes: readonly string[];
}>;

/**
 * The Worker's `main` is the project's server entry where Start looks for it.
 * One the options put elsewhere would be left out without a word.
 */
function refuseOwnEntry(program: Program, start: string, call: Node) {
  const given = callOf(call, start)!.arguments[0];
  if (!given) return;
  const value = runtimeValue(given);
  const options =
    value.type === "Identifier" ? topLevelConst(program, value.name) : value;
  if (options?.type !== "ObjectExpression") {
    refuseConfig(`passes ${start}() options Morph cannot read.`);
    return;
  }
  for (const property of options.properties) {
    const name = propertyName(property);
    if (name === null) {
      refuseConfig(`passes ${start}() options Morph cannot read.`);
    }
    if (property.type === "SpreadElement") continue;
    const set =
      property.type === "ObjectProperty" ? runtimeValue(property.value) : null;
    if (
      name === "srcDirectory" &&
      !(set?.type === "StringLiteral" && /^(?:\.\/)?src\/?$/.test(set.value))
    ) {
      refuseConfig(
        `sets srcDirectory on ${start}(). Set up Cloudflare yourself, with "main" in wrangler.jsonc naming the server entry.`,
      );
    }
    if (
      name === "server" &&
      !(
        set?.type === "ObjectExpression" &&
        set.properties.every((inner) => {
          const key = propertyName(inner);
          return key !== null && key !== "entry";
        })
      )
    ) {
      refuseConfig(
        `sets server.entry on ${start}(). Set up Cloudflare yourself, with "main" in wrangler.jsonc naming the server entry.`,
      );
    }
  }
}

function convertStart(
  path: string,
  byPath: ReadonlyMap<string, string>,
  manifest: Manifest,
  toolchain: ThemeToolchain,
): Converted {
  const nitroFile = [...byPath.keys()].find(
    (file) =>
      /^nitro\.config\./.test(file) || /^(?:server|\.nitro)\//.test(file),
  );
  if (nitroFile) {
    refuse(
      `${nitroFile} belongs to Nitro, whose server features do not run without it.`,
    );
  }
  const source = byPath.get(path)!;
  const program = parseProgram(path, source);
  const config =
    configObject(program) ??
    refuse(
      `${path} builds its config in a form Morph cannot read. Export one object from it.`,
    );
  return inConfig(path, () => {
    const property = ownProperty(config, "plugins");
    const plugins = property ? runtimeValue(property.value) : undefined;
    if (plugins?.type !== "ArrayExpression") {
      return refuseConfig(`does not list its plugins in the config itself.`);
    }
    const start =
      importOf(program, "@tanstack/react-start/plugin/vite") ??
      refuseConfig(
        `does not import tanstackStart from "@tanstack/react-start/plugin/vite".`,
      );
    const calls = plugins.elements.filter((element) =>
      callOf(element, start.local),
    );
    const call = calls[0];
    if (calls.length !== 1 || !call || usesOf(program, start).length !== 1) {
      return refuseConfig(
        `does not call ${start.local}() once, directly in its plugins list.`,
      );
    }

    refuseOwnEntry(program, start.local, call);

    const splices: Splice[] = [];
    const removes: string[] = [];
    for (const [module, label] of [
      [NITRO, "Nitro"],
      [NETLIFY, "the Netlify adapter"],
    ] as const) {
      const imported = importOf(program, module);
      if (!imported) continue;
      const direct = plugins.elements.find((element) =>
        callOf(element, imported.local),
      );
      const uses = usesOf(program, imported);
      if (!direct) {
        const guarded = plugins.elements.find((element) => {
          let inside = false;
          walk(element, (node) => {
            if (uses.includes(node)) inside = true;
          });
          return inside;
        });
        if (
          uses.length === 0 ||
          (uses.length === 1 &&
            guarded &&
            onlyOnHost(program, guarded, HOST_VARIABLES[module]!))
        ) {
          continue;
        }
        return refuseConfig(
          `uses ${label} in a form Morph cannot read. Call ${imported.local}() directly in the plugins list, or remove it.`,
        );
      }
      if (uses.length !== 1) {
        return refuseConfig(`uses ${label} more than once.`);
      }
      const args = callOf(direct, imported.local)!.arguments;
      const options = args[0] ? runtimeValue(args[0]) : null;
      if (options) {
        const names =
          options.type === "ObjectExpression"
            ? options.properties.map(propertyName)
            : [null];
        const lost = names.filter(
          (name) => module !== NITRO || name !== "preset",
        );
        if (args.length > 1 || lost.includes(null)) {
          return refuseConfig(`passes ${label} options Morph cannot read.`);
        }
        if (lost.length > 0) {
          return refuseConfig(
            `sets ${lost.join(", ")} on ${label}, which nothing on Cloudflare would apply. Move what the site needs into the project, or set up Cloudflare yourself.`,
          );
        }
      }
      if (direct.extra?.parenthesized) {
        return refuseConfig(`puts ${imported.local}() in parentheses.`);
      }
      splices.push(
        removal(source, direct),
        removal(source, imported.declaration),
      );
      removes.push(`${label} (${imported.local}() in ${path})`);
    }
    if (removes.some((entry) => entry.startsWith("Nitro"))) {
      for (const [file, content] of byPath) {
        if (file === path || !CODE.test(file)) continue;
        const named = NITRO_IMPORT.exec(content);
        if (named) {
          refuse(
            `${file} imports "${named[1]}", which does not run without Nitro.`,
          );
        }
      }
    }
    refuseTakenName(path, program);
    // Before the call's own parentheses, never inside them.
    const at = (call.extra?.parenStart as number | undefined) ?? call.start!;
    const indent = indentAt(source, at);
    const own = /(?:^|\n)[ \t]*$/.test(source.slice(0, at));
    splices.push(
      {
        start: at,
        end: at,
        text:
          'cloudflare({ viteEnvironment: { name: "ssr" } }),' +
          (own ? `${source.includes("\r\n") ? "\r\n" : "\n"}${indent}` : " "),
      },
      importSplice(
        program,
        source,
        "{ cloudflare }",
        "@cloudflare/vite-plugin",
      ),
    );
    const vite = lockedThemeVersion(byPath, manifest, "vite");
    const baseline = toolchain.directDependencies.vite!;
    return {
      edits: [
        { path, content: applySplices(source, splices), isNew: false },
        {
          path: "wrangler.jsonc",
          isNew: true,
          content: `${JSON.stringify(
            {
              $schema: "node_modules/wrangler/config-schema.json",
              name: workerName(manifest),
              compatibility_date: CLOUDFLARE_SETUP_COMPATIBILITY_DATE,
              compatibility_flags: ["nodejs_compat"],
              main: resolveThemeStartServerEntry(
                [...byPath.keys()].map((file) => ({ path: file })),
              ),
              observability: { enabled: true },
            },
            null,
            2,
          )}\n`,
        },
      ],
      versions: {
        "@cloudflare/vite-plugin":
          toolchain.directDependencies["@cloudflare/vite-plugin"]!,
        wrangler: toolchain.directDependencies.wrangler!,
        ...(vite?.startsWith(`${baseline.split(".")[0]}.`) &&
        !compatibleThemeVersion("tanstack-start", "vite", baseline, vite)
          ? { vite: baseline }
          : {}),
      },
      removes,
    };
  });
}

function convertAstro(
  path: string,
  byPath: ReadonlyMap<string, string>,
  toolchain: ThemeToolchain,
): Converted {
  const source = byPath.get(path)!;
  const program = parseProgram(path, source);
  const config =
    configObject(program) ??
    refuse(
      `${path} builds its config in a form Morph cannot read. Export one object from it.`,
    );
  return inConfig(path, () => {
    const splices: Splice[] = [];
    const removes: string[] = [];
    const adapter = ownProperty(config, "adapter");
    if (
      adapter &&
      !(
        runtimeValue(adapter.value).type === "Identifier" &&
        (runtimeValue(adapter.value) as { name?: string }).name === "undefined"
      )
    ) {
      const known = Object.entries(ASTRO_HOST_ADAPTERS).flatMap(
        ([module, label]) => {
          const imported = importOf(program, module);
          return imported ? [{ imported, label, module }] : [];
        },
      );
      const only = known.find(({ imported }) =>
        callOf(adapter.value, imported.local),
      );
      if (!only) {
        return refuseConfig(
          `names an adapter Morph cannot replace. Use @astrojs/cloudflare.`,
        );
      }
      if (usesOf(program, only.imported).length !== 1) {
        return refuseConfig(`uses ${only.module} more than once.`);
      }
      const args = callOf(adapter.value, only.imported.local)!.arguments;
      const options = args[0] ? runtimeValue(args[0]) : null;
      const names = !options
        ? []
        : options.type === "ObjectExpression"
          ? options.properties.map(propertyName)
          : [null];
      const lost = names.filter(
        (name) => !(only.module === "@astrojs/node" && name === "mode"),
      );
      if (args.length > 1 || lost.includes(null)) {
        return refuseConfig(`passes ${only.module} options Morph cannot read.`);
      }
      if (lost.length > 0) {
        return refuseConfig(
          `sets ${lost.join(", ")} on ${only.module}, which nothing on Cloudflare would apply. Move what the site needs into the project, or set up Cloudflare yourself.`,
        );
      }
      splices.push(
        {
          start: adapter.value.start!,
          end: adapter.value.end!,
          text: "cloudflare()",
        },
        removal(source, only.imported.declaration),
      );
      removes.push(`the ${only.label} adapter (${only.module} in ${path})`);
    } else if (adapter) {
      splices.push({
        start: adapter.value.start!,
        end: adapter.value.end!,
        text: "cloudflare()",
      });
    } else {
      const first = config.properties[0];
      const at = first?.start ?? config.start! + 1;
      const own = first && /(?:^|\n)[ \t]*$/.test(source.slice(0, at));
      splices.push({
        start: at,
        end: at,
        text: first
          ? `adapter: cloudflare(),${own ? `${source.includes("\r\n") ? "\r\n" : "\n"}${indentAt(source, at)}` : " "}`
          : " adapter: cloudflare() ",
      });
    }
    refuseTakenName(path, program);
    splices.push(
      importSplice(program, source, "cloudflare", "@astrojs/cloudflare"),
    );
    return {
      edits: [{ path, content: applySplices(source, splices), isNew: false }],
      versions: {
        "@astrojs/cloudflare":
          toolchain.directDependencies["@astrojs/cloudflare"]!,
        // The adapter that reads Wrangler's config asks for Wrangler itself.
        ...(astroCloudflareSetup(toolchain) === "wrangler"
          ? { wrangler: toolchain.directDependencies.wrangler! }
          : {}),
      },
      removes,
    };
  });
}

/** What this project needs to run on Cloudflare; pure, and writes nothing. */
export function planCloudflareSetup(
  files: readonly SourceFile[],
): CloudflareSetupPlan {
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const vite = [...byPath.keys()].filter((path) => VITE_CONFIG.test(path));
  const astro = [...byPath.keys()].filter((path) => ASTRO_CONFIG.test(path));
  let manifest: Manifest;
  try {
    manifest = JSON.parse(byPath.get("package.json") ?? "null") as Manifest;
  } catch {
    return { kind: "none" };
  }
  if (!manifest || typeof manifest !== "object") return { kind: "none" };
  const isStart =
    declared(manifest, "@tanstack/react-start") !== null && vite.length > 0;
  const isAstro = declared(manifest, "astro") !== null && astro.length > 0;
  if (!isStart && !isAstro) return { kind: "none" };
  // A setup of the project's own, whole or not, is the author's to change:
  // what is wrong with it is said where it is built.
  const own =
    CLOUDFLARE_CONFIGS.some((path) => byPath.has(path)) ||
    detectPagesFunctionsProject(files).kind !== "none" ||
    declared(manifest, "@cloudflare/vite-plugin") !== null ||
    declared(manifest, "@astrojs/cloudflare") !== null ||
    startWorkersPreset(byPath) !== null;
  if (own) return { kind: "none" };
  if (isAstro && !isStart && isAdapterlessAllStaticAstroCandidate(files)) {
    return { kind: "none" };
  }

  try {
    if (isStart && isAstro) {
      return refuse(
        "The project has both an Astro and a TanStack Start config. Import one site at a time.",
      );
    }
    const configs = isStart ? vite : astro;
    if (configs.length !== 1) {
      return refuse(
        `The project has more than one config (${configs.join(", ")}). Keep one.`,
      );
    }
    if (!hasThemeLockfile(byPath.keys())) {
      return refuse(
        "The project has no lockfile, so the packages it was built with are not known. Install its packages once, then import it with the lockfile.",
      );
    }
    const framework = isStart ? "tanstack-start" : "astro";
    const name = isStart ? "@tanstack/react-start" : "astro";
    const toolchain = isStart
      ? themeToolchainForFramework("tanstack-start")
      : selectThemeToolchain("astro", files);
    const locked = lockedThemeVersion(byPath, manifest, name);
    const baseline = toolchain.directDependencies[name]!;
    if (!locked || !compatibleThemeVersion(framework, name, baseline, locked)) {
      return refuse(
        `The project's lockfile installs ${name} ${locked ?? "(no version found)"}. Morph supports ${name} ${baseline.split(".")[0]}, tested on ${baseline}. Upgrade the project first.`,
      );
    }
    refuseHostSettings(byPath);
    const converted = isStart
      ? convertStart(configs[0]!, byPath, manifest, toolchain)
      : convertAstro(configs[0]!, byPath, toolchain);
    const packageJson = setManifestVersions(
      byPath.get("package.json")!,
      converted.versions,
    );
    if (packageJson === null) {
      return refuse(
        "package.json is written in a form Morph cannot edit safely.",
      );
    }
    const steps = planAuthorSteps(files, isStart ? "vite" : "astro");
    return {
      kind: "ready",
      framework,
      toolchain,
      edits: [
        ...converted.edits,
        { path: "package.json", content: packageJson, isNew: false },
      ],
      packages: Object.entries(converted.versions).map(([pkg, version]) => ({
        name: pkg,
        version,
        from: declared(manifest, pkg),
      })),
      removes: converted.removes,
      notices: [
        "Live Preview runs the site's development server. Look at a Build Preview before the first publish: code written for a Node.js server can behave differently on Cloudflare.",
        ...(steps.ok && steps.warning ? [steps.warning.message] : []),
        ...(steps.ok ? [] : [steps.message]),
        ...hostSwitches(
          configs[0]!,
          converted.edits.find((edit) => edit.path === configs[0])!.content,
        ),
        ...["vercel.json", "netlify.toml"]
          .filter((path) => byPath.has(path))
          .map(
            (path) =>
              `${path} stays in the project and is not read on Cloudflare.`,
          ),
      ],
    };
  } catch (error) {
    if (error instanceof Refusal) {
      return {
        kind: "refused",
        code: "CLOUDFLARE_SETUP_UNSUPPORTED",
        message: error.message,
      };
    }
    throw error;
  }
}
