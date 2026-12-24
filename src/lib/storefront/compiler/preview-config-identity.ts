import { THEME_LOCKFILE_PATHS } from "../theme-framework/theme-package-files";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import {
  isThemePreviewRestartPath,
  isThemeStartConfigPath,
} from "./theme-start-toolchain";

/**
 * Which build configuration a Live Preview's running instance was planned
 * for, as Core states it (Codex A-1 review P1, "a refused restart leaves the
 * old server live").
 *
 * A saved `vite.config.*` or `wrangler.*` is never synced: it restarts the
 * preview through a new start (`isThemePreviewRestartPath`). Until that
 * start lands, and when it is refused (a forbidden binding, the native
 * build switched off), the instance already running still serves what an
 * older config planned. So every start records this identity with the
 * workspace it lays out (in the fence ledger, under the same lock), and
 * every file sync and draft content sync carries the identity of the saved
 * source it was checked against. A transport writes a sync only into an
 * instance planned for that identity; any other answer is
 * `PREVIEW_CONFIG_STALE`, and the editor reconnects, which starts again
 * from the saved source.
 *
 * The identity is a digest of the Theme's restart files (their paths and
 * bytes, not their versions: a deleted and re-created file starts its
 * versions over) and, for a Theme with its own Start configuration, whether
 * the native build is on. A Theme without one (every Starter) is the same
 * identity whatever the switch says, so turning it off or on never refuses
 * a Starter's sync.
 *
 * For files that choose an Astro toolchain other than the baseline (their
 * package-lock.json, package.json or cloudflare.config.ts), the identity
 * also names that toolchain. The preview server lays its toolchain out at
 * start, and a sync plans with the `.astro` parser of the toolchain its
 * files choose: a save that moves the Theme to another toolchain is then a
 * different identity, refused by the running instance, never planned with
 * one compiler and served by another. Files on the baseline toolchain (a
 * Start Theme among them) keep the identity they had.
 *
 * Integrity, not a boundary: the ledger lives in the container (or the
 * sidecar), and nothing Core authorizes is decided by it.
 */

/** What a transport answers a sync written for another identity with. */
export const PREVIEW_CONFIG_STALE = "PREVIEW_CONFIG_STALE";

/**
 * The identity a start that was refused at planning leaves behind: no sync
 * names it, so none is written until a later start lays a workspace out.
 */
export const PREVIEW_CONFIG_RETIRED = "retired";

export function previewConfigStaleMessage(): string {
  return `${PREVIEW_CONFIG_STALE}: The running Live Preview was started for another build configuration (or the native build switch changed since); reconnect to start it from the saved source.`;
}

/**
 * Whether a sync carrying `requested` may be written into an instance
 * recorded as `recorded`. A sync that names none (an older caller) is not
 * judged. An instance recorded with none is stale to any sync that names
 * one: a start path that forgot its identity then fails loudly
 * (`PREVIEW_CONFIG_STALE`, and the editor reconnects from the saved source)
 * instead of silently turning the stale-config check off.
 */
export function previewConfigAdmits(
  recorded: string | null | undefined,
  requested: string | null | undefined,
): boolean {
  if (typeof requested !== "string") return true;
  return recorded === requested;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * The identity of `files` (a whole Theme snapshot, or just its restart
 * files) under the native build switch `nativeStartBuild`. Files without
 * text content (binary references) are not configuration.
 */
export async function previewConfigIdentity(
  files: Iterable<Readonly<{ path: string; content?: unknown }>>,
  nativeStartBuild: boolean,
): Promise<string> {
  const all = [...files].map((file) => ({
    path: file.path.replace(/\\/g, "/"),
    content: file.content,
  }));
  const config = all
    .filter(
      (file): file is { path: string; content: string } =>
        isThemePreviewRestartPath(file.path) && typeof file.content === "string",
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const toolchain = astroToolchainSuffix(all);
  if (config.length === 0) return `managed:none${toolchain}`;
  const ownConfig = config.some((file) => isThemeStartConfigPath(file.path));
  const mode = ownConfig ? (nativeStartBuild ? "native" : "refused") : "managed";
  const digest = await sha256Hex(
    JSON.stringify(config.map((file) => [file.path, file.content])),
  );
  return `${mode}:${digest}${toolchain}`;
}

/** The files that choose an Astro toolchain (theme-toolchain-selection.ts). */
const ASTRO_TOOLCHAIN_PATHS = [
  "package.json",
  ...THEME_LOCKFILE_PATHS,
  "cloudflare.config.ts",
] as const;

/** `:astro-7.5…` for files choosing a non-baseline Astro toolchain, else "". */
function astroToolchainSuffix(
  files: readonly Readonly<{ path: string; content: unknown }>[],
): string {
  const chosen = selectThemeToolchain("astro", files);
  return chosen.id === themeToolchainForFramework("astro").id
    ? ""
    : `:${chosen.id}`;
}

/**
 * The files a content sync reads to state its identity: the restart files
 * and the files that choose the Astro toolchain.
 */
export const PREVIEW_CONFIG_PATHS: readonly string[] = [
  ...ASTRO_TOOLCHAIN_PATHS,
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "wrangler.json",
  "wrangler.jsonc",
  "wrangler.toml",
];
