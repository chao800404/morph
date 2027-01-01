import {
  GENERATED_SANDBOX_PLATFORM_TOOLS,
  GENERATED_SANDBOX_TOOLCHAINS,
} from "./theme-toolchains.generated";
import type { ThemeFrameworkId } from "./theme-framework.types";

/**
 * The toolchains the Sandbox image installs, as the image's own manifests
 * describe them (scripts/generate-sandbox-toolchains.mjs). This registry is the
 * only source of a toolchain's directory: a build names a toolchain by its
 * identity, and the directory comes from here, never from a Theme or a request.
 *
 * An identity is the SHA-256 of the toolchain's canonical manifest: exact
 * package set, lockfile, every installed position, Node, npm, base image and
 * platform. It is a compatibility and provenance check, made in the container
 * before Theme code runs; it is not tamper evidence (processes in the
 * container run as root).
 */
export type ThemeToolchain = Readonly<{
  id: string;
  framework: ThemeFrameworkId;
  /** Absolute directory in the Sandbox image. */
  root: string;
  /** Where its manifest is; its SHA-256 must equal `id`. */
  manifestPath: string;
  /** Its `package.json` dependencies, at the versions installed. */
  directDependencies: Readonly<Record<string, string>>;
}>;

const TOOLCHAINS: readonly ThemeToolchain[] = GENERATED_SANDBOX_TOOLCHAINS.map(
  (toolchain) => ({
    id: toolchain.id,
    framework: toolchain.framework as ThemeFrameworkId,
    root: toolchain.root,
    manifestPath: `${toolchain.root}/toolchain.manifest.json`,
    directDependencies: toolchain.directDependencies,
  }),
);

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The registered toolchain with this identity, or null. */
export function themeToolchainById(id: string): ThemeToolchain | null {
  if (!SHA256_HEX.test(id)) return null;
  return TOOLCHAINS.find((toolchain) => toolchain.id === id) ?? null;
}

/**
 * The toolchain a framework's Theme is built on when its own files name no
 * version (`selectThemeToolchain`, theme-toolchain-selection.ts): the one
 * every Theme of that framework was built on before a second was registered,
 * so a Theme that says nothing keeps the toolchain it had.
 *
 * Only for a framework with more than one registered toolchain; a framework
 * with one has that one.
 */
const BASELINE_TOOLCHAIN_ROOTS: Readonly<Partial<Record<ThemeFrameworkId, string>>> =
  {
    astro: "/opt/morph-toolchain/astro-7.4",
  };

/** Every registered toolchain of a framework, in the registry's order. */
export function themeToolchainsForFramework(
  framework: ThemeFrameworkId,
): readonly ThemeToolchain[] {
  return TOOLCHAINS.filter((toolchain) => toolchain.framework === framework);
}

/**
 * The registry's baseline toolchain for a framework: its only one, or, of
 * several, the one `BASELINE_TOOLCHAIN_ROOTS` names. A new build record and a
 * Live Preview choose by the Theme's own files first
 * (`selectThemeToolchain`); this is what they fall back to, and what code
 * that has no Theme at hand (tests, Start-only checks) asks for.
 */
export function themeToolchainForFramework(
  framework: ThemeFrameworkId,
): ThemeToolchain {
  const matches = themeToolchainsForFramework(framework);
  if (matches.length === 1) return matches[0];
  const baselineRoot = BASELINE_TOOLCHAIN_ROOTS[framework];
  const baseline = matches.filter((toolchain) => toolchain.root === baselineRoot);
  if (baseline.length !== 1) {
    throw new Error(
      `THEME_TOOLCHAIN_UNAVAILABLE: ${matches.length} registered toolchains for framework "${framework}" and no single baseline among them; a new build needs one.`,
    );
  }
  return baseline[0];
}

/**
 * How an Astro toolchain's Cloudflare adapter is configured and what it
 * writes. `@astrojs/cloudflare` 15 reads `cloudflare.config.ts` and writes the
 * Cloudflare Build Output (`.cloudflare/output/v1/`); earlier majors read
 * `wrangler.jsonc` and write `dist/` with `.wrangler/deploy/config.json`.
 */
export type AstroCloudflareSetup = "wrangler" | "cloudflare-config";

export function astroCloudflareSetup(
  toolchain: Pick<ThemeToolchain, "directDependencies">,
): AstroCloudflareSetup {
  const major = Number.parseInt(
    toolchain.directDependencies["@astrojs/cloudflare"] ?? "",
    10,
  );
  return Number.isFinite(major) && major >= 15 ? "cloudflare-config" : "wrangler";
}

/**
 * Toolchains that were registered once and are no longer installed: a move of
 * a toolchain's pins replaces it, and the identity it had is recorded here.
 *
 * A build record or a sealed release that names one stays what it is. Its
 * artifact was built and stored then, so the release is still served and can
 * be activated again (a rollback) without a rebuild. What is refused is
 * building on one: the image no longer holds it, so materializing such a
 * record answers `THEME_TOOLCHAIN_RETIRED` (theme-build-materializer.ts), and
 * a publish of a Start build made on one answers
 * `PUBLISH_BUILD_TOOLCHAIN_STALE` (`toolchainPublishProblem`). An identity in
 * neither list was never Morph's and answers `THEME_TOOLCHAIN_UNKNOWN`.
 *
 * Add the outgoing identity here in the change that replaces a toolchain.
 */
export const RETIRED_THEME_TOOLCHAINS: readonly Readonly<{
  id: string;
  framework: ThemeFrameworkId;
  /** What it installed, for a message a person reads. */
  description: string;
}>[] = [
  {
    id: "333ad450c68132f601b8e1995e86a740fe3d3a4d86e971594e2012767c6d2922",
    framework: "tanstack-start",
    description: "react-start 1.168.32 on Vite 7.3.5, retired 2026-12-02",
  },
  {
    id: "11e23388f3c8313ba5a36d8856c27629071a8e211b032f0e2ec378dca49a34a7",
    framework: "tanstack-start",
    description: "react-start 1.168.61 on Vite 7.3.5, retired 2026-12-10",
  },
  {
    id: "4fcc4dcf91da2bb407a33f21b0d39b43c8f3c0a4b1f6dac3b9a871e59857a509",
    framework: "astro",
    description:
      "Astro 7.3.5 with @astrojs/cloudflare 14.3.4 on Vite 8.3.3, retired 2026-12-15",
  },
  {
    id: "fb2f7379616a20b08f4dd4746f5787abe12e77e5a1c8fbd6d90824cb47299ab2",
    framework: "tanstack-start",
    description: "react-start 1.170.0 on Vite 8.3.3, retired 2026-12-25",
  },
  {
    id: "2dcba74a2784e2f4e178698b1032067e95b6c73142d5c4863201952ac88ac2e7",
    framework: "astro",
    description:
      "Astro 7.4.4 with @astrojs/cloudflare 14.4.5 on Vite 8.3.5, retired 2026-12-25",
  },
];

export const RETIRED_THEME_TOOLCHAIN_IDS: readonly string[] =
  RETIRED_THEME_TOOLCHAINS.map((toolchain) => toolchain.id);

/** The retired toolchain with this identity, or null. */
export function retiredThemeToolchain(
  id: string,
): (typeof RETIRED_THEME_TOOLCHAINS)[number] | null {
  return RETIRED_THEME_TOOLCHAINS.find((toolchain) => toolchain.id === id) ?? null;
}

/**
 * Why a recorded toolchain cannot be built on: retired, or never registered.
 * Only for an identity `themeToolchainById` does not find.
 */
export function unregisteredToolchainRefusal(id: string): {
  code: "THEME_TOOLCHAIN_RETIRED" | "THEME_TOOLCHAIN_UNKNOWN";
  detail: string;
} {
  const retired = retiredThemeToolchain(id);
  return retired
    ? {
        code: "THEME_TOOLCHAIN_RETIRED",
        detail: `toolchain ${id} (${retired.description}) is retired: this Morph no longer installs it. A release already built on it is still served and can be rolled back to; a new build needs a new Build Preview on the current toolchain.`,
      }
    : {
        code: "THEME_TOOLCHAIN_UNKNOWN",
        detail: `toolchain ${id} is not in this Morph's toolchain registry.`,
      };
}

/** A short form for logs and screens; never stored or compared. */
export function shortToolchainId(id: string): string {
  return id.slice(0, 12);
}

/**
 * Why a build may not be published on the toolchain it records, or null when
 * it may.
 *
 * A TanStack Start build is published only from the current Start toolchain.
 * The toolchain is where a Theme's copy of Start comes from, so a build made
 * on an earlier one keeps whatever that Start had: the 2026-12-02 move to
 * react-start 1.168.61 fixed GHSA-qx66-fv34-fjm8 (reflected XSS in server
 * function responses), and a build from before it still serves the affected
 * code. A record that names no toolchain predates every registered one. The
 * record itself stays as it was frozen; only a new Build Preview is on the
 * current toolchain.
 *
 * Asked by a publish, named or implicit. Activating a release that already
 * exists puts back an artifact that was already published and is not asked.
 * Other frameworks' builds are not judged here.
 */
export function toolchainPublishProblem(build: {
  framework: string | null | undefined;
  toolchainId: string | null | undefined;
}): string | null {
  // A record from before builds named their framework is a Start build.
  if ((build.framework ?? "tanstack-start") !== "tanstack-start") return null;
  if (!build.toolchainId) return "it records no toolchain";
  const current = themeToolchainForFramework("tanstack-start").id;
  if (build.toolchainId === current) return null;
  return `it was built with Start toolchain ${shortToolchainId(build.toolchainId)}, not the current ${shortToolchainId(current)}`;
}

/**
 * Platform tools: the Wrangler that deploys a release and serves a Build
 * Preview. Fixed by the platform, never switched by a Theme's framework. A
 * separation of tool versions, not a security boundary inside one container.
 */
export const SANDBOX_PLATFORM_ROOT = GENERATED_SANDBOX_PLATFORM_TOOLS.root;
export const SANDBOX_PLATFORM_WRANGLER_BIN = `${SANDBOX_PLATFORM_ROOT}/node_modules/.bin/wrangler`;

/**
 * Stops what Cloudflare's tools look up for themselves: Wrangler's newest
 * version on npm's registry and Miniflare's sample `request.cf`. A container
 * step without these has the admin asked to allow those hosts, as if the
 * site had asked for them.
 */
export const QUIET_CLOUDFLARE_TOOLS_ENV = {
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  WRANGLER_HIDE_BANNER: "true",
  WRANGLER_SEND_METRICS: "false",
} as const;

/** Every registered toolchain, for tests and the registry's own checks. */
export function registeredThemeToolchains(): readonly ThemeToolchain[] {
  return TOOLCHAINS;
}
