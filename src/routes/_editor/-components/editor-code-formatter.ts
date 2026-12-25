import type { Options, Plugin } from "prettier";

import {
  readSiteFormat,
  type FormatConfigFile,
} from "./editor-code-format-config";

type FormatterConfig = {
  parser:
    | "typescript"
    | "babel"
    | "css"
    | "scss"
    | "less"
    | "json"
    | "json-stringify"
    | "html";
  loadPlugins: () => Promise<Plugin[]>;
};

const pluginLoaders: Record<
  string,
  () => Promise<{ default?: Plugin } & Record<string, unknown>>
> = {
  babel: () => import("prettier/plugins/babel"),
  estree: () => import("prettier/plugins/estree"),
  html: () => import("prettier/plugins/html"),
  postcss: () => import("prettier/plugins/postcss"),
  typescript: () => import("prettier/plugins/typescript"),
};

let prettierPromise: Promise<typeof import("prettier/standalone")> | null =
  null;

const loadPrettier = () => (prettierPromise ??= import("prettier/standalone"));

const plugin = async (name: string): Promise<Plugin> => {
  const module = await pluginLoaders[name]();
  return (module.default ?? module) as Plugin;
};

const formatterConfigs: Record<string, FormatterConfig> = {
  ts: {
    parser: "typescript",
    loadPlugins: async () =>
      Promise.all([plugin("typescript"), plugin("estree")]),
  },
  tsx: {
    parser: "typescript",
    loadPlugins: async () =>
      Promise.all([plugin("typescript"), plugin("estree")]),
  },
  js: {
    parser: "babel",
    loadPlugins: async () => [await plugin("babel"), await plugin("estree")],
  },
  jsx: {
    parser: "babel",
    loadPlugins: async () => [await plugin("babel"), await plugin("estree")],
  },
  css: {
    parser: "css",
    loadPlugins: async () => [await plugin("postcss")],
  },
  json: {
    parser: "json",
    loadPlugins: async () => [await plugin("babel"), await plugin("estree")],
  },
  html: {
    parser: "html",
    loadPlugins: async () => [await plugin("html")],
  },
};

const postcss = async () => [await plugin("postcss")];
formatterConfigs.scss = { parser: "scss", loadPlugins: postcss };
formatterConfigs.less = { parser: "less", loadPlugins: postcss };
for (const module of ["mjs", "cjs"])
  formatterConfigs[module] = formatterConfigs.js;
for (const module of ["mts", "cts"])
  formatterConfigs[module] = formatterConfigs.ts;

/** The JSON files npm writes, which Prettier prints as npm does. */
const NPM_JSON = /(^|\/)(package|package-lock|composer)\.json$/;

function getFormatterConfig(filePath: string): FormatterConfig | null {
  const extension = filePath.split(".").pop()?.toLowerCase();
  return extension ? (formatterConfigs[extension] ?? null) : null;
}

async function format(content: string, filePath: string, options: Options) {
  const config = getFormatterConfig(filePath);
  if (!config) return content;

  const [prettier, plugins] = await Promise.all([
    loadPrettier(),
    config.loadPlugins(),
  ]);
  return prettier.format(content, {
    ...options,
    parser: NPM_JSON.test(filePath) ? "json-stringify" : config.parser,
    plugins,
  });
}

/**
 * The text a save writes: formatted only when the site configures Prettier
 * and that configuration can be followed exactly, else as typed.
 */
export async function formatEditorCode(
  content: string,
  filePath: string,
  files: readonly FormatConfigFile[],
): Promise<string> {
  if (!getFormatterConfig(filePath)) return content;
  const site = await readSiteFormat(filePath, files);
  return site.kind === "configured" && site.missingPlugins.length === 0
    ? format(content, filePath, site.options)
    : content;
}

/**
 * The Format command: the author asked, so a site with no configuration gets
 * Prettier's defaults. `note` says what was not done, or null.
 */
export async function formatEditorCodeNow(
  content: string,
  filePath: string,
  files: readonly FormatConfigFile[],
): Promise<{ content: string; note: string | null }> {
  const site = await readSiteFormat(filePath, files);
  if (site.kind === "ignored") {
    return { content, note: "Not formatted: .prettierignore lists this file." };
  }
  if (site.kind === "unreadable") {
    return {
      content,
      note: `Not formatted: ${site.configPath} cannot be read in the editor.`,
    };
  }
  const missing = site.kind === "configured" ? site.missingPlugins : [];
  return {
    content: await format(content, filePath, site.options),
    note:
      missing.length > 0 ? `Formatted without ${missing.join(", ")}.` : null,
  };
}
