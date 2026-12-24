import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  START_EXCLUSIVE_SPECS,
  verifyStartPlan,
  verifyStartReport,
  verifyStartWorkflow,
  verifyStartShardReports,
} from "./check-e2e-start.mjs";
import {
  START_PREVIEW_EXPECTED_SKIPS,
  START_PREVIEW_SHARDS,
  START_PREVIEW_SPECS,
  startPreviewFilesForShard,
} from "./editor-e2e-start.mjs";

const GATE = "process.env.MORPH_E2E_PREVIEW_RUNTIME";

test("the B1 binding acceptance suite is part of full Start verification", () => {
  for (const spec of [
    "binding-acceptance-c.spec.ts",
    "binding-acceptance-c-rest.spec.ts",
    "binding-acceptance-p.spec.ts",
    "binding-acceptance-p-rest.spec.ts",
  ])
    assert.ok(START_PREVIEW_SPECS.includes(spec), spec);
});

// The plan: every spec reading the gate is run or excluded with a reason.
const sources = {
  "a.spec.ts": `test.skip(${GATE} !== "start")`,
  "b.spec.ts": `if (${GATE} === "start") {}`,
  "c.spec.ts": "test('plain', () => {})",
};
test("a plan classifying every gated spec passes", () => {
  verifyStartPlan(sources, ["a.spec.ts"], { "b.spec.ts": "container only" }, {}, []);
});
test("a gated spec in neither list fails", () => {
  assert.throws(
    () => verifyStartPlan(sources, ["a.spec.ts"], {}, {}, []),
    /neither run .* nor excluded.*b\.spec\.ts/,
  );
});
test("an exclusion without a reason fails", () => {
  assert.throws(
    () => verifyStartPlan(sources, ["a.spec.ts"], { "b.spec.ts": " " }, {}, []),
    /without a reason/,
  );
});
test("a listed spec that is missing or not gated fails", () => {
  assert.throws(
    () =>
      verifyStartPlan(
        sources,
        ["a.spec.ts", "gone.spec.ts"],
        { "b.spec.ts": "x" },
        {},
        [],
      ),
    /does not exist/,
  );
  assert.throws(
    () =>
      verifyStartPlan(
        sources,
        ["a.spec.ts", "c.spec.ts"],
        { "b.spec.ts": "x" },
        {},
        [],
      ),
    /does not read/,
  );
});
test("a run spec may take the gate through a helper, transitively, or by being Start-only", () => {
  const plan = {
    ...sources,
    "h.spec.ts": 'import { x } from "./helpers/outer";',
    "s.spec.ts": "test('start only', () => {})",
  };
  const helpers = {
    "outer.ts": 'import { y } from "./inner";',
    "inner.ts": `export const y = ${GATE} === "start";`,
  };
  const startOnly = [{ file: "s.spec.ts", lane: "start", titles: ["start only"] }];
  verifyStartPlan(plan, ["a.spec.ts", "h.spec.ts", "s.spec.ts"], { "b.spec.ts": "x" }, helpers, startOnly);
  // Without the helper that reads it, or without the registry entry, it fails.
  assert.throws(
    () =>
      verifyStartPlan(plan, ["a.spec.ts", "h.spec.ts"], { "b.spec.ts": "x" }, { "outer.ts": helpers["outer.ts"] }, []),
    /h\.spec\.ts is listed but does not read/,
  );
  assert.throws(
    () => verifyStartPlan(plan, ["a.spec.ts", "s.spec.ts"], { "b.spec.ts": "x" }, helpers, []),
    /s\.spec\.ts is listed but does not read/,
  );
  // An excluded spec must read the gate itself; a helper does not count.
  assert.throws(
    () => verifyStartPlan(plan, ["a.spec.ts"], { "b.spec.ts": "x", "h.spec.ts": "x" }, helpers, []),
    /h\.spec\.ts is listed but does not read/,
  );
});
test("a Start-only file missing from the plan fails", () => {
  assert.throws(
    () =>
      verifyStartPlan(sources, ["a.spec.ts"], { "b.spec.ts": "x" }, {}, [
        { file: "c.spec.ts", lane: "start", titles: ["plain"] },
      ]),
    /START_EXCLUSIVE_UNPLANNED: c\.spec\.ts/,
  );
});
test("the real plan, helpers and registry pass", () => {
  assert.ok(START_EXCLUSIVE_SPECS.length > 0);
  for (const entry of START_EXCLUSIVE_SPECS)
    assert.ok(START_PREVIEW_SPECS.includes(entry.file), entry.file);
});
test("a spec both run and excluded fails", () => {
  assert.throws(
    () => verifyStartPlan(sources, ["a.spec.ts"], { "a.spec.ts": "x" }, {}, []),
    /both run and excluded/,
  );
});

// The workflow: the real ci.yml, and the edits that would quietly turn the
// job into one that runs nothing under Start.
const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
test("the CI workflow's full Start job follows the plan", () => {
  verifyStartWorkflow(workflow);
});
test("a job without the Worker's Start runtime fails", () => {
  assert.throws(
    () =>
      verifyStartWorkflow(
        workflow.replace(/^\s+MORPH_THEME_PREVIEW_RUNTIME=start\n/m, "\n"),
      ),
    /MORPH_THEME_PREVIEW_RUNTIME=start/,
  );
});
test("a job without the specs' Start variable fails", () => {
  assert.throws(
    () =>
      verifyStartWorkflow(
        workflow.replace("MORPH_E2E_PREVIEW_RUNTIME: start", "FOO: start"),
      ),
    /MORPH_E2E_PREVIEW_RUNTIME=start/,
  );
});
test("a job running other files, or not checking its report, fails", () => {
  assert.throws(
    () =>
      verifyStartWorkflow(
        workflow.replace(
          "run: exec node scripts/run-start-preview-shard.mjs ${{ matrix.shard }}",
          "run: pnpm test:e2e:local-preview -- e2e/loader-data-binding.spec.ts",
        ),
      ),
    /exact file plan/,
  );
  assert.throws(
    () =>
      verifyStartWorkflow(
        workflow.replace(
          "run: node scripts/check-e2e-start.mjs test-results/full-start-${{ matrix.shard }}.json ${{ matrix.shard }}",
          "run: true",
        ),
      ),
    /check its report/,
  );
});
test("Start shards allocate every file once and keep a separate aggregate gate", () => {
  assert.deepEqual(START_PREVIEW_SHARDS.flat(), START_PREVIEW_SPECS);
  assert.equal(new Set(START_PREVIEW_SPECS).size, START_PREVIEW_SPECS.length);
  assert.ok(START_PREVIEW_SHARDS.every((shard) => shard.length > 0));
  assert.deepEqual(startPreviewFilesForShard(2), START_PREVIEW_SHARDS[1]);
  assert.throws(
    () => startPreviewFilesForShard(START_PREVIEW_SHARDS.length + 1),
    /START_SHARD_INVALID/,
  );
  assert.throws(
    () =>
      verifyStartWorkflow(
        workflow.replace(
          "needs: editor-e2e-full-start",
          "needs: editor-e2e-local-preview",
        ),
      ),
    /Missing Start acceptance wiring/,
  );
});
test("the Start settings in a shard job do not count for the full Start job", () => {
  const withoutJob = workflow.slice(
    0,
    workflow.indexOf("\n  editor-e2e-full-start:\n"),
  );
  assert.throws(() => verifyStartWorkflow(withoutJob), /editor-e2e-full-start/);
});

// The report: Playwright's JSON shape, reduced to what is read.
const spec = (file, title, statuses, project = "editor") => ({
  file,
  specs: [
    {
      file,
      title,
      tests: [
        {
          projectName: project,
          results: statuses.map((status) => ({ status })),
        },
      ],
    },
  ],
});
const passingReport = () => ({
  suites: [
    spec("auth.setup.ts", "authenticate", ["passed"], "setup"),
    spec(
      "preview-transport.spec.ts",
      "transport",
      ["passed"],
      "preview-transport",
    ),
    ...START_PREVIEW_SPECS.flatMap((file) =>
      titlesOf(file).map((title) => spec(file, title, ["passed"])),
    ),
    ...START_PREVIEW_EXPECTED_SKIPS.map(({ file, title }) =>
      spec(file, title, ["skipped"]),
    ),
  ],
});
/** A Start-only file's registered titles, or one passing test for any other. */
const titlesOf = (file) =>
  START_EXCLUSIVE_SPECS.find((entry) => entry.file === file)?.titles ?? [
    `${file} runs`,
  ];
const passedIn = (files) =>
  files.reduce((sum, file) => sum + titlesOf(file).length, 0);
test("a report with every Start test passed and only the listed skips passes", () => {
  assert.deepEqual(verifyStartReport(passingReport()), {
    passed: passedIn(START_PREVIEW_SPECS),
    skipped: START_PREVIEW_EXPECTED_SKIPS.length,
  });
});
test("a Start test skipped instead of run fails the job", () => {
  const report = passingReport();
  report.suites[2] = spec(START_PREVIEW_SPECS[0], "gated", ["skipped"]);
  report.suites.push(spec(START_PREVIEW_SPECS[0], "another", ["passed"]));
  assert.throws(() => verifyStartReport(report), /START_TEST_SKIPPED/);
});
test("a run where the Start runtime reached nothing fails", () => {
  const report = passingReport();
  report.suites = report.suites.map((suite) =>
    suite.specs[0].tests[0].projectName === "editor"
      ? spec(suite.file, suite.specs[0].title, ["skipped"])
      : suite,
  );
  assert.throws(() => verifyStartReport(report), /START_TEST_SKIPPED/);
});
test("a failed or result-less Start test fails", () => {
  const failed = passingReport();
  failed.suites[2] = spec(START_PREVIEW_SPECS[0], "x", ["failed"]);
  failed.suites.push(spec(START_PREVIEW_SPECS[0], "y", ["passed"]));
  assert.throws(() => verifyStartReport(failed), /START_TEST_NOT_PASSED/);
  const empty = passingReport();
  empty.suites[2] = spec(START_PREVIEW_SPECS[0], "x", []);
  empty.suites.push(spec(START_PREVIEW_SPECS[0], "y", ["passed"]));
  assert.throws(() => verifyStartReport(empty), /START_TEST_NOT_PASSED/);
});
test("a listed skip that ran, or no longer exists, fails", () => {
  const ran = passingReport();
  const { file, title } = START_PREVIEW_EXPECTED_SKIPS[0];
  ran.suites = ran.suites.map((suite) =>
    suite.specs[0].title === title ? spec(file, title, ["passed"]) : suite,
  );
  assert.throws(() => verifyStartReport(ran), /START_SKIP_RAN/);
  const gone = passingReport();
  gone.suites = gone.suites.filter((suite) => suite.specs[0].title !== title);
  assert.throws(() => verifyStartReport(gone), /stale entry/);
});
// A Start-only file's tests run nowhere else, so each must be there once and pass.
const [startOnly] = START_EXCLUSIVE_SPECS;
const withStartOnly = (change) => {
  const report = passingReport();
  report.suites = change(report.suites);
  return report;
};
test("a Start-only title missing from a file that still has passing cases fails", () => {
  const [first] = startOnly.titles;
  const report = withStartOnly((suites) => [
    ...suites.filter((suite) => suite.specs[0].title !== first),
    // The file still reports a passing test, so START_SPEC_MISSING cannot catch it.
    spec(startOnly.file, "some other case", ["passed"]),
  ]);
  assert.throws(() => verifyStartReport(report), /START_EXCLUSIVE_NOT_ONCE.*found 0/);
});
test("a Start-only title reported twice fails", () => {
  const [first] = startOnly.titles;
  const report = withStartOnly((suites) => [
    ...suites,
    spec(startOnly.file, first, ["passed"]),
  ]);
  assert.throws(() => verifyStartReport(report), /START_EXCLUSIVE_NOT_ONCE.*found 2/);
});
test("a skipped Start-only title fails", () => {
  const [first] = startOnly.titles;
  const report = withStartOnly((suites) =>
    suites.map((suite) =>
      suite.specs[0].title === first ? spec(startOnly.file, first, ["skipped"]) : suite,
    ),
  );
  assert.throws(() => verifyStartReport(report), /START_EXCLUSIVE_NOT_PASSED/);
});
test("the aggregate requires each Start-only title on its own shard", () => {
  const shard = START_PREVIEW_SHARDS.findIndex((files) => files.includes(startOnly.file)) + 1;
  assert.ok(shard > 0);
  const [first] = startOnly.titles;
  const report = {
    suites: [
      spec("auth.setup.ts", "authenticate", ["passed"], "setup"),
      spec("preview-transport.spec.ts", "transport", ["passed"], "preview-transport"),
      ...startPreviewFilesForShard(shard).flatMap((file) =>
        titlesOf(file)
          .filter((title) => title !== first)
          .map((title) => spec(file, title, ["passed"])),
      ),
      spec(startOnly.file, "some other case", ["passed"]),
      ...START_PREVIEW_EXPECTED_SKIPS.filter((skip) =>
        startPreviewFilesForShard(shard).includes(skip.file),
      ).map(({ file, title }) => spec(file, title, ["skipped"])),
    ],
  };
  const directory = mkdtempSync(path.join(tmpdir(), "morph-start-only-"));
  try {
    for (let index = 1; index <= START_PREVIEW_SHARDS.length; index += 1) {
      const folder = path.join(directory, `editor-e2e-full-start-${index}-attempt-1`);
      mkdirSync(folder);
      const good = {
        suites: [
          spec("auth.setup.ts", "authenticate", ["passed"], "setup"),
          spec("preview-transport.spec.ts", "transport", ["passed"], "preview-transport"),
          ...startPreviewFilesForShard(index).flatMap((file) =>
            titlesOf(file).map((title) => spec(file, title, ["passed"])),
          ),
          ...START_PREVIEW_EXPECTED_SKIPS.filter((skip) =>
            startPreviewFilesForShard(index).includes(skip.file),
          ).map(({ file, title }) => spec(file, title, ["skipped"])),
        ],
      };
      writeFileSync(
        path.join(folder, `full-start-${index}.json`),
        JSON.stringify(index === shard ? report : good),
      );
    }
    assert.throws(() => verifyStartShardReports(directory), /START_EXCLUSIVE_NOT_ONCE/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("a plan spec absent from the report fails", () => {
  const report = passingReport();
  report.suites = report.suites.filter(
    (suite) => suite.file !== START_PREVIEW_SPECS[0],
  );
  assert.throws(() => verifyStartReport(report), /START_SPEC_MISSING/);
});
test("a test from outside the plan fails", () => {
  const report = passingReport();
  report.suites.push(spec("editor.spec.ts", "other", ["passed"]));
  assert.throws(() => verifyStartReport(report), /outside the full Start plan/);
});
test("a skipped or missing precondition fails", () => {
  const skipped = passingReport();
  skipped.suites[1] = spec(
    "preview-transport.spec.ts",
    "transport",
    ["skipped"],
    "preview-transport",
  );
  assert.throws(() => verifyStartReport(skipped), /actually pass/);
  const missing = passingReport();
  missing.suites.shift();
  assert.throws(() => verifyStartReport(missing), /setup precondition/);
});

test("aggregate reads every Start shard's latest attempt and rejects missing or failed coverage", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "morph-start-shards-"));
  const reportFor = (shard) => ({
    suites: [
      spec("auth.setup.ts", "authenticate", ["passed"], "setup"),
      spec(
        "preview-transport.spec.ts",
        "transport",
        ["passed"],
        "preview-transport",
      ),
      ...startPreviewFilesForShard(shard).flatMap((file) =>
        titlesOf(file).map((title) => spec(file, title, ["passed"])),
      ),
      ...START_PREVIEW_EXPECTED_SKIPS.filter((skip) =>
        startPreviewFilesForShard(shard).includes(skip.file),
      ).map(({ file, title }) => spec(file, title, ["skipped"])),
    ],
  });
  const put = (shard, attempt, report) => {
    const folder = path.join(
      directory,
      `editor-e2e-full-start-${shard}-attempt-${attempt}`,
    );
    mkdirSync(folder);
    writeFileSync(
      path.join(folder, `full-start-${shard}.json`),
      JSON.stringify(report),
    );
  };
  try {
    put(1, 1, reportFor(1));
    assert.throws(
      () => verifyStartShardReports(directory),
      /Missing report for Start shard 2/,
    );
    put(2, 1, reportFor(2));
    assert.throws(
      () => verifyStartShardReports(directory),
      /Missing report for Start shard 3/,
    );
    put(3, 1, reportFor(3));
    assert.throws(
      () => verifyStartShardReports(directory),
      /Missing report for Start shard 4/,
    );
    put(4, 1, reportFor(4));
    assert.deepEqual(
      verifyStartShardReports(directory).map((result) => result.passed),
      // One passing test per planned spec: derived from the plan, so moving
      // specs between shards does not change what this asserts.
      START_PREVIEW_SHARDS.map((files) => passedIn(files)),
    );
    const bad = reportFor(2);
    bad.suites[2] = spec(startPreviewFilesForShard(2)[0], "failed", ["failed"]);
    put(2, 2, bad);
    assert.throws(
      () => verifyStartShardReports(directory),
      /START_TEST_NOT_PASSED/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
