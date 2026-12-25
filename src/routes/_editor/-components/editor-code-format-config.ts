/**
 * How a site formats its own code, read from its own files.
 *
 * Saving a file formats it only the way its site says to: the Prettier
 * configuration nearest the file, over its `.editorconfig`, minus
 * `.prettierignore`. A site that has no such configuration is saved as typed.
 * Nothing of the site runs here, so a configuration that only running it could
 * answer (a computed value, a shared package) is not followed on a save.
 */
import type { Options } from "prettier";

export type FormatConfigFile = Readonly<{ path: string; content: string }>;

export type SiteFormat =
  /** No Prettier configuration covers the file. */
  | Readonly<{ kind: "none"; options: Options }>
  /** The site keeps this file out of Prettier. */
  | Readonly<{ kind: "ignored" }>
  /** A configuration covers the file and could not be read here. */
  | Readonly<{ kind: "unreadable"; configPath: string }>
  | Readonly<{
      kind: "configured";
      options: Options;
      /** Plugins that would change this file and cannot run here. */
      missingPlugins: readonly string[];
    }>;

/** Prettier's own order, first match wins, in each folder. */
const CONFIG_NAMES = [
  "package.json",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierrc.json5",
  ...["js", "ts", "mjs", "mts", "cjs", "cts"].flatMap((extension) => [
    `.prettierrc.${extension}`,
    `prettier.config.${extension}`,
  ]),
  ".prettierrc.toml",
];

/** Plugins for languages Morph does not format: they change no file here. */
const OTHER_LANGUAGE_PLUGIN =
  /^(@[\w.-]+\/)?prettier-plugin-(astro|svelte|toml|sh|sql|prisma|java|php|ruby|xml|go-template|properties)$/;

const FORMATTABLE = /\.([cm]?[jt]s|[jt]sx|css|scss|less|json|html)$/i;

/** Whether Morph can format a file of this name. */
export function isFormattablePath(path: string): boolean {
  return FORMATTABLE.test(path);
}

const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");
const inFolder = (folder: string, name: string) =>
  folder ? `${folder}/${name}` : name;

/** The folder of `path` and every one above it, nearest first. */
function foldersAbove(path: string): string[] {
  const folders: string[] = [];
  for (let folder = folderOf(path); ; folder = folderOf(folder)) {
    folders.push(folder);
    if (!folder) return folders;
  }
}

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "{") depth += 1;
    else if (char === "," && depth === 1) {
      parts.push(pattern.slice(start, index));
      start = index + 1;
    } else if (char === "}" && --depth === 0) {
      parts.push(pattern.slice(start, index));
      const before = pattern.slice(0, open);
      const after = pattern.slice(index + 1);
      return parts.flatMap((part) => expandBraces(before + part + after));
    }
  }
  return [pattern];
}

/** A glob as a whole-path expression; null for one this does not know. */
function globExpression(glob: string): RegExp | null {
  if (/[@!+?*]\(|\{|\}|\\/.test(glob)) return null;
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (glob.startsWith("**/", index)) {
      source += "(?:.*/)?";
      index += 2;
    } else if (glob.startsWith("**", index)) {
      source += ".*";
      index += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "[") {
      const end = glob.indexOf("]", index + 2);
      if (end < 0) return null;
      const set = glob.slice(index + 1, end).replace(/^!/, "^");
      source += `[${set}]`;
      index = end;
    } else source += char.replace(/[.+^$()|\]]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

/**
 * Whether `pattern` names `path` (relative to the configuration's folder).
 * One without a slash names a file at any depth. Null when not known.
 */
function globMatches(pattern: string, path: string): boolean | null {
  const target = pattern.includes("/") ? path : path.split("/").at(-1)!;
  let matched = false;
  for (const glob of expandBraces(pattern.replace(/^\.?\//, ""))) {
    const expression = globExpression(glob);
    if (!expression) return null;
    if (expression.test(target)) matched = true;
  }
  return matched;
}

function isIgnored(ignoreFile: string, path: string): boolean {
  const rules = ignoreFile.split(/\r?\n/).flatMap((line) => {
    const text = line.trim();
    if (!text || text.startsWith("#")) return [];
    const negated = text.startsWith("!");
    const rule = negated ? text.slice(1) : text;
    const pattern = rule.replace(/\/$/, "");
    return [{ negated, folderOnly: rule.endsWith("/"), pattern }];
  });
  const segments = path.split("/");
  // A folder that is left out takes everything in it along.
  return segments.some((_, index) => {
    const isFolder = index < segments.length - 1;
    const target = segments.slice(0, index + 1).join("/");
    let ignored = false;
    for (const rule of rules) {
      if (rule.folderOnly && !isFolder) continue;
      if (globMatches(rule.pattern, target)) ignored = !rule.negated;
    }
    return ignored;
  });
}

/** What `.editorconfig` says of the file, in Prettier's options. */
function editorConfigOptions(
  path: string,
  content: ReadonlyMap<string, string>,
): Options {
  const said: Record<string, string> = {};
  const files: Array<{ folder: string; sections: Array<[string, string]>[] }> =
    [];
  const headers = new Map<Array<[string, string]>, string>();
  for (const folder of foldersAbove(path)) {
    const text = content.get(inFolder(folder, ".editorconfig"));
    if (text === undefined) continue;
    const sections: Array<[string, string]>[] = [];
    let current: Array<[string, string]> | null = null;
    let isRoot = false;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^[#;]/.test(trimmed)) continue;
      const header = trimmed.match(/^\[(.+)\]$/);
      if (header) {
        current = [];
        headers.set(current, header[1]!);
        sections.push(current);
        continue;
      }
      const pair = trimmed.match(/^([\w-]+)\s*[=:]\s*(.*)$/);
      if (!pair) continue;
      const value = pair[2]!.toLowerCase();
      if (current) current.push([pair[1]!.toLowerCase(), value]);
      else if (pair[1]!.toLowerCase() === "root") isRoot = value === "true";
    }
    files.push({ folder, sections });
    if (isRoot) break;
  }
  for (const { folder, sections } of files.reverse()) {
    const relative = folder ? path.slice(folder.length + 1) : path;
    for (const section of sections) {
      if (!globMatches(headers.get(section)!, relative)) continue;
      for (const [key, value] of section) said[key] = value;
    }
  }
  const options: Options = {};
  const width = Number(
    said.indent_size && said.indent_size !== "tab"
      ? said.indent_size
      : said.tab_width,
  );
  if (said.indent_style === "tab" || said.indent_size === "tab") {
    options.useTabs = true;
  } else if (said.indent_style === "space") options.useTabs = false;
  if (Number.isInteger(width) && width > 0) options.tabWidth = width;
  if (said.max_line_length === "off") {
    options.printWidth = Number.POSITIVE_INFINITY;
  } else if (Number(said.max_line_length) > 0) {
    options.printWidth = Number(said.max_line_length);
  }
  if (/^(lf|crlf|cr)$/.test(said.end_of_line ?? "")) {
    options.endOfLine = said.end_of_line as Options["endOfLine"];
  }
  return options;
}

/** The object a JavaScript configuration exports, when it is written out. */
async function readModuleObject(source: string): Promise<unknown> {
  const { parseThemeDeclarationAst, readStaticLiteral } =
    await import("@/lib/storefront/ast/theme-content-fields-source");
  const body: any[] = parseThemeDeclarationAst(source).program.body;
  const constants = new Map<string, unknown>();
  let exported: any = null;
  for (const statement of body) {
    if (statement.type === "VariableDeclaration") {
      if (statement.kind !== "const") continue;
      for (const declarator of statement.declarations) {
        if (declarator.id?.type === "Identifier") {
          constants.set(declarator.id.name, declarator.init);
        }
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      exported = statement.declaration;
    } else if (statement.type === "TSExportAssignment") {
      exported = statement.expression;
    } else if (statement.type === "ExpressionStatement") {
      const { left, right, type } = statement.expression;
      if (
        type !== "AssignmentExpression" ||
        left.type !== "MemberExpression" ||
        left.object?.name !== "module" ||
        left.property?.name !== "exports"
      ) {
        // Anything else that runs may change what is exported.
        return undefined;
      }
      exported = right;
    }
  }
  const literal = readStaticLiteral(
    exported?.type === "Identifier" ? constants.get(exported.name) : exported,
  );
  return literal.ok ? literal.value : undefined;
}

/** A configuration's object; undefined when it cannot be read here. */
async function readConfig(name: string, content: string): Promise<unknown> {
  if (name === "package.json") {
    return (JSON.parse(content) as { prettier?: unknown }).prettier;
  }
  if (name.endsWith(".toml")) return undefined;
  if (/\.[cm]?[jt]s$/.test(name)) return readModuleObject(content);
  if (name.endsWith(".json5")) {
    return readModuleObject(`export default ${content}`);
  }
  if (name.endsWith(".json")) return JSON.parse(content);
  // `.prettierrc` too: Prettier reads it as YAML, JSON being most of that.
  const { load } = await import("js-yaml");
  return load(content);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** The options for one file, with the overrides that name it. */
function optionsFor(
  config: unknown,
  relativePath: string,
): Record<string, unknown> | null {
  if (!isObject(config)) return null;
  const { overrides, $schema: _schema, ...options } = config;
  for (const override of listOf(overrides)) {
    if (!isObject(override)) return null;
    const names = (patterns: unknown) => {
      const matches = listOf(patterns).map((pattern) =>
        typeof pattern === "string" && !pattern.startsWith("!")
          ? globMatches(pattern, relativePath)
          : null,
      );
      return matches.includes(null) ? null : matches.includes(true);
    };
    const included = names(override.files);
    const excluded = names(override.excludeFiles);
    if (included === null || excluded === null) return null;
    if (included && !excluded && isObject(override.options)) {
      Object.assign(options, override.options);
    }
  }
  return options;
}

/** How the site formats `path`. */
export async function readSiteFormat(
  path: string,
  files: readonly FormatConfigFile[],
): Promise<SiteFormat> {
  const content = new Map(files.map((file) => [file.path, file.content]));
  const ignoreFile = content.get(".prettierignore");
  if (ignoreFile !== undefined && isIgnored(ignoreFile, path)) {
    return { kind: "ignored" };
  }
  const editorConfig = editorConfigOptions(path, content);
  for (const folder of foldersAbove(path)) {
    for (const name of CONFIG_NAMES) {
      const configPath = inFolder(folder, name);
      const source = content.get(configPath);
      if (source === undefined) continue;
      if (name === "package.json" && !source.includes('"prettier"')) continue;
      let config: unknown;
      try {
        config = await readConfig(name, source);
      } catch {
        return { kind: "unreadable", configPath };
      }
      // A package that merely depends on Prettier configures nothing.
      if (name === "package.json" && config === undefined) continue;
      // An empty file is Prettier's defaults, chosen on purpose.
      const options = optionsFor(
        config ?? (source.trim() === "" ? {} : undefined),
        folder ? path.slice(folder.length + 1) : path,
      );
      if (!options) return { kind: "unreadable", configPath };
      const { plugins, parser, ...rest } = options;
      if (parser !== undefined) return { kind: "unreadable", configPath };
      return {
        kind: "configured",
        options: { ...editorConfig, ...rest },
        missingPlugins: listOf(plugins)
          .map((plugin) => (typeof plugin === "string" ? plugin : "a plugin"))
          .filter((plugin) => !OTHER_LANGUAGE_PLUGIN.test(plugin)),
      };
    }
  }
  return { kind: "none", options: editorConfig };
}
