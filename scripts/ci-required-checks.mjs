// @ts-check
/**
 * Every check a pull request's CI run must report before `pnpm ship` merges.
 *
 * One list, read by `decide()` in ship.mjs and compared with ci.yml's job names
 * by check-e2e-shards.mjs (verifyCheckNameContract). Without it, ship waited
 * only for the checks already in the rollup: a job renamed, removed or never
 * created simply stopped being waited for, and a green partial rollup merged.
 *
 * Adding, renaming or removing a CI job means changing this list in the same
 * pull request; the name contract fails otherwise.
 */
import { VITEST_SHARD_CHECKS } from "./check-vitest-shards.mjs";
import { EDITOR_SHARD_COUNT } from "./editor-e2e-shards.mjs";
import {
  START_PREVIEW_JOB_NAME,
  START_PREVIEW_SHARD_COUNT,
} from "./editor-e2e-start.mjs";

/**
 * The one check `main`'s branch protection requires, spelled the way GitHub
 * reports it. See the note above `name: Architecture guards` in ci.yml: the
 * branch protection rule holds another copy that nothing here can check.
 */
export const REQUIRED_CHECK = "Architecture guards";

export const VALIDATE_CHECK = "Typecheck, test, build";
/** The short jobs wait for this one (`needs:`), so the long ones start first. */
export const VALIDATION_TYPECHECK_CHECK = "Validation typecheck";
export const VALIDATION_BUILD_CHECK = "Validation build";
export const VALIDATION_CHECKS = [
  VALIDATION_TYPECHECK_CHECK,
  "Validation tests",
  VALIDATION_BUILD_CHECK,
];

/**
 * `Validation tests` is the aggregate of these (`needs:` the shard matrix);
 * each shard reports its own check too, and ship waits for every one.
 */
export const VALIDATION_TEST_CHECK = "Validation tests";
export { VITEST_SHARD_CHECKS };

/** The aggregate job that says every shard ran (`needs:` the shard matrix). */
export const E2E_ACCEPTANCE_CHECK =
  "Editor end-to-end (local preview transport)";

export const CONTAINER_ACCEPTANCE_CHECK =
  "Editor E2E container lifecycle acceptance";

export const CONTAINER_PRESENTATION_ACK_CHECK =
  "Editor E2E container presentation-ack acceptance";

/** Stage 3's other container targets (M1 1d), one job per group. */
export const CONTAINER_STAGE3_CHECKS = [
  "Editor E2E container publish acceptance",
  "Editor E2E container Starter upgrade publish acceptance",
  "Editor E2E container Start render modes acceptance",
  "Editor E2E container socket, content sync and case E acceptance",
];

export const ASTRO_CONTAINER_CHECKS = [
  "Editor E2E container astro-basis-ack",
  "Editor E2E container astro-collections",
  "Editor E2E container astro-design-release",
  "Editor E2E container astro-hide",
  "Editor E2E container astro-inspector-write",
  "Editor E2E container astro-island-hmr",
  "Editor E2E container astro-layout-inline",
  "Editor E2E container astro-list-parity",
  "Editor E2E container astro-preview-container",
  "Editor E2E container astro-publish-acceptance",
  "Editor E2E container astro-render-modes",
  "Editor E2E container astro-static-output",
];

/** The real-image Sandbox prerender smoke: one job, no shards. */
export const SANDBOX_PRERENDER_SMOKE_CHECK = "Sandbox prerender smoke";

/** @param {number} shard @param {number} [count] */
export const editorShardCheckName = (shard, count = EDITOR_SHARD_COUNT) =>
  `Editor E2E shard ${shard}/${count}`;

/** One name per planned shard, derived from the plan rather than written out. */
export const EDITOR_SHARD_CHECKS = Array.from(
  { length: EDITOR_SHARD_COUNT },
  (_, index) => editorShardCheckName(index + 1),
);

export const START_PREVIEW_SHARD_CHECKS = Array.from(
  { length: START_PREVIEW_SHARD_COUNT },
  (_, index) =>
    `Editor E2E full Start shard ${index + 1}/${START_PREVIEW_SHARD_COUNT}`,
);

/** Every one of these must be present and report SUCCESS itself. */
export const EXPECTED_CI_CHECKS = [
  REQUIRED_CHECK,
  VALIDATE_CHECK,
  ...VALIDATION_CHECKS,
  ...VITEST_SHARD_CHECKS,
  START_PREVIEW_JOB_NAME,
  ...START_PREVIEW_SHARD_CHECKS,
  ...EDITOR_SHARD_CHECKS,
  E2E_ACCEPTANCE_CHECK,
  CONTAINER_ACCEPTANCE_CHECK,
  CONTAINER_PRESENTATION_ACK_CHECK,
  ...CONTAINER_STAGE3_CHECKS,
  ...ASTRO_CONTAINER_CHECKS,
  SANDBOX_PRERENDER_SMOKE_CHECK,
];

/**
 * A check GitHub creates only once the checks it `needs:` have finished. While
 * those are all present and green, its absence means "not created yet" rather
 * than "gone", so ship waits for it (bounded by ship's deadline) instead of
 * refusing in the seconds between the last shard and the acceptance job.
 * @type {Record<string, string[]>}
 */
export const CHECK_DEPENDENCIES = {
  ...Object.fromEntries(
    [
      VALIDATION_BUILD_CHECK,
      ...ASTRO_CONTAINER_CHECKS,
      CONTAINER_PRESENTATION_ACK_CHECK,
      SANDBOX_PRERENDER_SMOKE_CHECK,
    ].map((name) => [name, [VALIDATION_TYPECHECK_CHECK]]),
  ),
  [VALIDATE_CHECK]: VALIDATION_CHECKS,
  [VALIDATION_TEST_CHECK]: VITEST_SHARD_CHECKS,
  [E2E_ACCEPTANCE_CHECK]: EDITOR_SHARD_CHECKS,
  [START_PREVIEW_JOB_NAME]: START_PREVIEW_SHARD_CHECKS,
};
