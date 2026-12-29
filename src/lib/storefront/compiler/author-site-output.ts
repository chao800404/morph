import { CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY } from "../theme-framework/cloudflare-build-output";

/**
 * Where the build put the files of a site that names no adapter. Written by
 * Morph's build integration (astro-native-prerender.ts), and only then: with
 * the adapter Morph adds, those files are not in `dist/`, where the author's
 * own steps after `astro build` (`pagefind --site dist`) read and write.
 */
export const AUTHOR_SITE_OUTPUT_PATH = ".morph/author-site-output";

const ASIDE = ".morph/author-dist";
/** Where each adapter Morph adds puts them, and where that is once `dist` is aside. */
const PLACES: Readonly<Record<string, string>> = {
  "dist/client": `${ASIDE}/client`,
  [CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY]: CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY,
};

type StepsResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;

/**
 * Runs the author's steps with the site's files in `dist/`, as they are
 * outside Morph, then puts them back where the build's output is read. `run`
 * runs a shell command in the project's root.
 */
export async function withAuthorSiteOutput(
  run: (command: string) => Promise<Readonly<{ ok: boolean; stdout?: string }>>,
  steps: () => Promise<StepsResult>,
): Promise<StepsResult> {
  const record = await run(`cat ${AUTHOR_SITE_OUTPUT_PATH} 2>/dev/null || true`);
  const written = record.stdout?.trim() ?? "";
  const place = Object.hasOwn(PLACES, written) ? PLACES[written] : undefined;
  if (!place) return steps();
  const moved = await run(
    `rm -rf ${ASIDE} && { [ ! -e dist ] || mv dist ${ASIDE}; } && mv ${place} dist`,
  );
  if (!moved.ok) return { ok: false, reason: "the built site could not be placed in dist/" };
  const result = await steps();
  if (!result.ok) return result;
  const back = await run(
    `[ -d dist ] && [ ! -L dist ] && mv dist ${place} && { [ ! -e ${ASIDE} ] || mv ${ASIDE} dist; }`,
  );
  return back.ok
    ? result
    : { ok: false, reason: "the steps after the build left no dist/ directory" };
}
