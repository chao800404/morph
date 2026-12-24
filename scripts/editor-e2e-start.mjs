// @ts-check
/**
 * The editor specs CI runs a second time, against the full TanStack Start
 * preview, in the "Editor E2E full Start preview" job (ci.yml).
 *
 * The editor shards run the default, client-only preview, where every test
 * gated on `MORPH_E2E_PREVIEW_RUNTIME=start` skips itself. Before this job
 * those tests — case B of the content binding contract, the A6b-2 live canvas
 * refresh, the native Start compatibility checks — were proven by local runs
 * only. The job turns the Start runtime on the way a local run does: the
 * Worker reads `MORPH_THEME_PREVIEW_RUNTIME=start` from the run's
 * `.dev.vars.local_preview_e2e`, and the specs read
 * `MORPH_E2E_PREVIEW_RUNTIME=start` from the runner's environment. Same local
 * sidecar transport as the shards; no container.
 *
 * Every spec that reads `MORPH_E2E_PREVIEW_RUNTIME` is listed either here or
 * in `START_PREVIEW_EXCLUDED` with its reason; check-e2e-start fails on a spec
 * that is in neither, so a new Start-gated spec cannot stay CI-skipped by
 * omission. A spec listed here may instead take the runtime through an
 * `e2e/helpers/` module that reads it, or be a Start-only file of
 * `LANE_EXCLUSIVE_SPECS` (editor-e2e-shards.mjs), which runs nowhere else.
 */
/** The job's name, as GitHub reports the check. */
export const START_PREVIEW_JOB_NAME = "Editor E2E full Start preview";

/**
 * Whole-file shards (4 full Start jobs), allocated from each file's mean test
 * seconds in three green runs (51583541171, 51592999857, 51602955377), which
 * project 585 / 642 / 643 / 609 s of test bodies. component-style-rules has
 * its present five tests in run 51623724379 only (137 s on a slow runner), so
 * it counts as 100 s, scaled by loader-data-binding in the same job.
 * Projections, not a measured run: the same file takes up to 1.6 times as long
 * on a slow runner, and each job adds two to four minutes of fixed setup.
 * With three jobs, the first ran into Playwright's global timeout in run
 * 51623724379 (1234 s, three tests not run).
 *
 * Start only (LANE_EXCLUSIVE_SPECS in editor-e2e-shards.mjs):
 * - starter-upgrade-start: the Starter upgrades that apply the current Starter
 *   (D, B, Q, R, and an unrecorded Starter 31 Theme switched to Full Start
 *   then upgraded);
 * - content-module-restore-start: from Starter 32 the restore command writes a
 *   module that needs the full Start preview; the client lane checks the
 *   refusal in a file of its own.
 */
export const START_PREVIEW_SHARDS = [
  ["loader-data-binding.spec.ts", "code-controlled-field.spec.ts"],
  ["native-compat-preview.spec.ts", "selection-field-frame-navigated.spec.ts", "binding-acceptance-p-rest.spec.ts"],
  ["starter-upgrade-start.spec.ts", "binding-acceptance-c.spec.ts", "binding-acceptance-c-rest.spec.ts", "content-module-restore.spec.ts", "content-module-restore-start.spec.ts"],
  ["binding-acceptance-p.spec.ts", "component-style-rules.spec.ts", "spread-override-binding.spec.ts", "navigation-matrix.spec.ts", "starter-upgrade.spec.ts", "number-link-fields.spec.ts", "history-back-controlled-repro.spec.ts", "preview-start-bridge-interruption.spec.ts", "author-pick-supersedes-follow.spec.ts"],
];
export const START_PREVIEW_SHARD_COUNT = START_PREVIEW_SHARDS.length;

/** Spec files (relative to e2e/) the job runs under the full Start preview. */
export const START_PREVIEW_SPECS = START_PREVIEW_SHARDS.flat();

/** @param {number} shard */
export function startPreviewFilesForShard(shard) {
  if (
    !Number.isInteger(shard) ||
    shard < 1 ||
    shard > START_PREVIEW_SHARD_COUNT
  )
    throw new Error(
      `START_SHARD_INVALID: expected 1..${START_PREVIEW_SHARD_COUNT}`,
    );
  return START_PREVIEW_SHARDS[shard - 1];
}

/**
 * Specs that read `MORPH_E2E_PREVIEW_RUNTIME` but are not run by the job, and
 * why. Each still runs (or skips) on the shards as before.
 * @type {Record<string, string>}
 */
export const START_PREVIEW_EXCLUDED = {
  "b1-publish-rollback-acceptance.spec.ts":
    "The B1 publish and rollback acceptance publishes, which builds in the Sandbox container (MORPH_E2E_TRANSPORT=cloudflare-sandbox); the full Start job runs on the local-sidecar transport. Its container run (full Start preview, exact titles in container-acceptance-targets/b1-publish-rollback.mjs) is the editor-e2e-container-publish job's.",
  "b1-route-publish-rollback-acceptance.spec.ts":
    "The M1 1a A3/A4 route-Document publish and rollback acceptance publishes, which builds in the Sandbox container (MORPH_E2E_TRANSPORT=cloudflare-sandbox); the full Start job runs on the local-sidecar transport. Its container run (full Start preview, exact titles in container-acceptance-targets/b1-route-publish-rollback.mjs) is not wired into CI yet.",
  "m1-container-lifecycle-acceptance.spec.ts":
    "The M1 container lifecycle acceptance runs under the container transport (MORPH_E2E_TRANSPORT=cloudflare-sandbox); the full Start job runs on the local-sidecar transport.",
  "start-container-content-sync.spec.ts":
    "The Start content sync check runs under the container transport (MORPH_E2E_TRANSPORT=cloudflare-sandbox); the full Start job runs on the local-sidecar transport.",
  "preview-revocation-timeline.spec.ts":
    "The M1 1c revocation timeline runs under the container transport (MORPH_E2E_TRANSPORT=cloudflare-sandbox), on the pv- host only a container fronts; the full Start job runs on the local-sidecar transport. Its exact titles are in container-acceptance-targets/preview-revocation-timeline.mjs; no CI step runs that check yet.",
  "preview-start-failure-diagnostics.spec.ts":
    "Injects a Vite that exits or never serves into the Sandbox container (MORPH_E2E_TRANSPORT=cloudflare-sandbox) to check the start's failure evidence; the full Start job runs on the local-sidecar transport. Its exact titles are in container-acceptance-targets/preview-start-failure-diagnostics.mjs; the editor-e2e-container-preview job runs that check.",
  "native-official-acceptance.spec.ts":
    "The shared Start sidecar must not run author configs. Verify with the native Start build in an isolated container using container-acceptance-targets/native-official-acceptance.mjs.",
  "preview-start-two-tab-race.spec.ts":
    "Auto-retry v2's two-tab start race runs under the container transport (MORPH_E2E_TRANSPORT=cloudflare-sandbox), where the current-start guard and the fence ledger it meets in live; the full Start job runs on the local-sidecar transport. Its exact titles are in container-acceptance-targets/preview-start-two-tab-race.mjs; the editor-e2e-container-preview job runs that check.",
  "starter-v32-full-start-acceptance.spec.ts":
    "Lane B, the shipped Starter 32 on the full Start runtime, publishes, which builds in the Sandbox container (MORPH_E2E_TRANSPORT=cloudflare-sandbox), and reads the pv- host only a container fronts; the full Start job runs on the local-sidecar transport. Its exact titles are in container-acceptance-targets/starter-v32-full-start.mjs; the editor-e2e-container-starter-publish job runs that check.",
  "start-render-modes-hidden.spec.ts":
    "The render-mode evidence's Live Preview and editor cases read the pv- host only a container fronts (MORPH_E2E_TRANSPORT=cloudflare-sandbox); the full Start job runs on the local-sidecar transport. Its exact titles are in container-acceptance-targets/start-render-modes-hidden.mjs; the editor-e2e-container-render-modes job runs that check.",
  "start-render-modes-release.spec.ts":
    "The render-mode evidence's Build Preview and published-site cases publish, which builds in the Sandbox container (MORPH_E2E_TRANSPORT=cloudflare-sandbox), and read the pv- and bp- hosts only containers front; the full Start job runs on the local-sidecar transport. Its exact titles are in container-acceptance-targets/start-render-modes-release.mjs; the editor-e2e-container-render-modes job runs that check.",
  "astro-basis-ack.spec.ts":
    "The Astro M2 basis acknowledgement runs under the container transport (MORPH_E2E_TRANSPORT=cloudflare-sandbox) with MORPH_ASTRO_THEMES=1 and MORPH_E2E_ASTRO_PARSER=1 (file gates); the full Start job runs on the local-sidecar transport. It reads the variable only to annotate its Start-frame case. Its exact titles are in container-acceptance-targets/astro-basis-ack.mjs; no CI step runs that check yet (Astro container E2E is local only for M2, owner decision D4).",
  "public-svg.spec.ts":
    "Reads the variable only inside a test that plants a file in a Sandbox container (MORPH_E2E_TRANSPORT=cloudflare-sandbox); the rest of the file is not Start-gated and runs on the shards.",
};

/**
 * Tests in `START_PREVIEW_SPECS` that skip themselves under the Start preview
 * by design: the client-only gaps the Start preview closes, asserted as
 * ordinary tests in the same file and as KNOWN GAPs on the shards. Any other
 * skip fails the job, and so does an entry here that no longer skips.
 */
export const START_PREVIEW_EXPECTED_SKIPS = [
  {
    file: "native-compat-preview.spec.ts",
    title: "KNOWN GAP: a loader calling a server function crashes the page",
  },
  {
    file: "native-compat-preview.spec.ts",
    title: "KNOWN GAP: a cookie helper is refused when called, saying so",
  },
  {
    file: "native-compat-preview.spec.ts",
    title: "KNOWN GAP: server routes do not exist",
  },
  // Not a client-only gap: case E needs the container transport, which this
  // job does not run, so it skips here as it does on the shards. A skip here
  // is not container acceptance; E is proven only where containers run.
  {
    file: "starter-upgrade.spec.ts",
    title:
      "E. a toolchain pin an earlier Starter wrote: refused by the build, built once the reviewed upgrade is applied",
  },
];
