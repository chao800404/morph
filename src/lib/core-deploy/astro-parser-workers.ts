import {
  astroParserBindingName,
  astroParserWorkerName,
} from "../../../packages/astro-parser-worker/src/contract";
import { registeredAstroCompilerVersions } from "../storefront/source-language/astro-compiler-version";
import { CloudflareReadError, type InventoryApi } from "./cloudflare-api";

/**
 * The `.astro` parser Workers a Core deploy binds (packages/astro-parser-worker,
 * one Worker per `@astrojs/compiler-rs` version, DEPLOY.md "The .astro parser
 * Workers").
 *
 * A service binding to a Worker that does not exist is accepted by the
 * upload; every parse through it then fails at run time. So a deploy that
 * binds a parser checks first that its Worker is in the account, and refuses
 * when it is not, or when that cannot be read. Only these bindings are
 * checked: Core's other services are not this check's business.
 *
 * The config rules, for the source and the built artifact alike:
 *
 * - a binding named `ASTRO_PARSER…` is one of the registered compilers'
 *   (`ASTRO_PARSER_0_6_0`) and names that compiler's Worker
 *   (`morph-astro-parser-0-6-0`); the unversioned `ASTRO_PARSER` of the
 *   single-parser design is refused;
 * - a config that turns Astro Themes on (`MORPH_ASTRO_THEMES` = "1") binds
 *   every registered compiler's parser at the top level, because any
 *   registered Astro toolchain can be chosen for a Theme, and one without its
 *   parser gets no Design.
 */

type Config = Record<string, unknown>;

const PARSER_BINDING = /^ASTRO_PARSER(?:_|$)/;

function isObject(value: unknown): value is Config {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sections(config: Config): Array<{ where: string; section: Config }> {
  const out = [{ where: "top level", section: config }];
  if (isObject(config.env)) {
    for (const [name, section] of Object.entries(config.env)) {
      if (isObject(section)) out.push({ where: `env.${name}`, section });
    }
  }
  return out;
}

type ParserService = Readonly<{ binding: string; service: string }>;

function parserServices(section: Config): {
  services: ParserService[];
  problems: string[];
} {
  const services: ParserService[] = [];
  const problems: string[] = [];
  if (!Array.isArray(section.services)) return { services, problems };
  for (const entry of section.services) {
    if (!isObject(entry) || typeof entry.binding !== "string") continue;
    if (!PARSER_BINDING.test(entry.binding)) continue;
    if (typeof entry.service !== "string") {
      problems.push(`the ${entry.binding} service binding names no Worker.`);
      continue;
    }
    services.push({ binding: entry.binding, service: entry.service });
  }
  return { services, problems };
}

/** Every registered compiler's binding and Worker. */
export function registeredAstroParsers(): ParserService[] {
  return registeredAstroCompilerVersions().map((version) => ({
    binding: astroParserBindingName(version),
    service: astroParserWorkerName(version),
  }));
}

/** The config rules above, every section; `label` names the file. */
export function checkAstroParserBindings(config: unknown, label: string): string[] {
  if (!isObject(config)) return [];
  const registered = new Map(
    registeredAstroParsers().map((parser) => [parser.binding, parser.service]),
  );
  const problems: string[] = [];
  for (const { where, section } of sections(config)) {
    const read = parserServices(section);
    problems.push(...read.problems.map((problem) => `${label}: ${where}: ${problem}`));
    for (const { binding, service } of read.services) {
      const expected = registered.get(binding);
      if (expected === undefined) {
        problems.push(
          `${label}: ${where} binds ${binding}, which is no registered compiler's .astro parser (registered: ${[...registered.keys()].join(", ")}). Bind each parser under its versioned name.`,
        );
      } else if (service !== expected) {
        problems.push(
          `${label}: ${where} binds ${binding} to the Worker "${service}"; that compiler's parser Worker is "${expected}".`,
        );
      }
    }
  }
  const vars = isObject(config.vars) ? config.vars : {};
  if (vars.MORPH_ASTRO_THEMES === "1") {
    const bound = new Set(parserServices(config).services.map((entry) => entry.binding));
    const missing = [...registered.keys()].filter((binding) => !bound.has(binding));
    if (missing.length > 0) {
      problems.push(
        `${label}: MORPH_ASTRO_THEMES is "1" and the top level does not bind ${missing.join(", ")}; every registered compiler's .astro parser must be bound (DEPLOY.md, "The .astro parser Workers").`,
      );
    }
  }
  return problems;
}

/** The parser Workers the top level binds: what this deploy needs to exist. */
export function boundAstroParserWorkers(config: unknown): string[] {
  if (!isObject(config)) return [];
  return [...new Set(parserServices(config).services.map((entry) => entry.service))].sort();
}

/**
 * Whether every Worker in `workers` exists in the account. Not ok when one is
 * missing or when the answer cannot be read: a deploy binds only parsers it
 * has seen.
 */
export async function checkAstroParserWorkers(input: {
  api: InventoryApi;
  workers: readonly string[];
}): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  let ok = true;
  for (const worker of input.workers) {
    try {
      if (await input.api.workerScriptExists(worker)) {
        lines.push(`${worker}: present.`);
      } else {
        ok = false;
        lines.push(
          `${worker}: not in this account. Deploy the .astro parser Workers before Core (DEPLOY.md, "The .astro parser Workers").`,
        );
      }
    } catch (error) {
      ok = false;
      lines.push(
        `${worker}: could not be read (${error instanceof CloudflareReadError || error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
  return { ok, lines };
}
