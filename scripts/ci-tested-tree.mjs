// @ts-check
/**
 * Whether the files a push put on `main` already passed the whole of CI.
 *
 * A pull request's run tests the merge of its head with `main`, and records the
 * tree (every file, by content) it checked out as an artifact named
 * `tested-tree-<tree>`. When `main` did not move before the merge, the merge
 * commit has that same tree. main.yml asks here before running ci.yml again.
 *
 * "Yes" needs all of: a record of exactly this tree, made by a pull request run
 * of ci.yml from this repository (not a fork's), on a head this commit merged,
 * finished and green, in which every check the merge itself requires
 * (EXPECTED_CI_CHECKS) reported success. Everything else, an error included, is
 * "no", and "no" runs the suite.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXPECTED_CI_CHECKS } from "./ci-required-checks.mjs";

const PAGE = 100;
const REQUEST_TIMEOUT_MS = 20_000;

/** @param {string} tree */
export const testedTreeArtifactName = (tree) => `tested-tree-${tree}`;

/**
 * The tree and parents of a commit object as `git cat-file -p` prints it. Read
 * from the object itself: a shallow checkout hides the parents from `git log`.
 * @param {string} commit
 */
export function parseCommit(commit) {
  const header = commit.split("\n\n", 1)[0];
  const tree = /^tree ([0-9a-f]{40})$/m.exec(header)?.[1];
  if (!tree) throw new Error("the commit names no tree");
  return {
    tree,
    parents: [...header.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1]),
  };
}

/**
 * Why a run is not proof, or null when it is.
 * @param {any} run
 * @param {any[]} jobs
 * @param {{ head: string, expected: readonly string[] }} want
 */
export function refuseRun(run, jobs, { head, expected }) {
  if (run.event !== "pull_request") return `its event is ${run.event}`;
  if (String(run.path).split("@")[0] !== ".github/workflows/ci.yml")
    return `its workflow is ${run.path}`;
  if (run.head_sha !== head) return `its head is ${run.head_sha}`;
  if (run.status !== "completed" || run.conclusion !== "success")
    return `it is ${run.status}, ${run.conclusion}`;
  for (const name of expected) {
    const reported = jobs.filter((job) => job.name === name);
    if (reported.length !== 1)
      return `"${name}" reported ${reported.length} times`;
    if (reported[0].conclusion !== "success")
      return `"${name}" is ${reported[0].conclusion}`;
  }
  return null;
}

/**
 * The id of a run that passed on exactly `tree`, or null.
 * @param {{
 *   tree: string,
 *   parents: readonly string[],
 *   get: (path: string) => Promise<any>,
 *   expected?: readonly string[],
 *   log?: (line: string) => void,
 * }} args `get` answers a path below the repository's API address.
 * @returns {Promise<number | null>}
 */
export async function findTestedRun({
  tree,
  parents,
  get,
  expected = EXPECTED_CI_CHECKS,
  log = () => {},
}) {
  const name = testedTreeArtifactName(tree);
  const { artifacts } = await get(
    `actions/artifacts?name=${name}&per_page=${PAGE}`,
  );
  for (const artifact of artifacts) {
    const from = artifact.workflow_run;
    if (artifact.name !== name || !from) continue;
    if (from.repository_id !== from.head_repository_id) {
      log(`run ${from.id}: from a fork`);
      continue;
    }
    if (!parents.includes(from.head_sha)) {
      log(`run ${from.id}: ${from.head_sha} is not what was merged`);
      continue;
    }
    const run = await get(`actions/runs/${from.id}`);
    const jobs = [];
    for (let page = 1; ; page += 1) {
      const answer = await get(
        `actions/runs/${from.id}/jobs?filter=latest&per_page=${PAGE}&page=${page}`,
      );
      jobs.push(...answer.jobs);
      if (answer.jobs.length < PAGE) break;
    }
    const refused = refuseRun(run, jobs, { head: from.head_sha, expected });
    if (refused === null) return from.id;
    log(`run ${from.id}: ${refused}`);
  }
  return null;
}

/** @param {{ api: string, repository: string, token: string }} args */
function githubReader({ api, repository, token }) {
  return async (/** @type {string} */ path) => {
    const response = await fetch(`${api}/repos/${repository}/${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok)
      throw new Error(`GitHub answered ${response.status} for ${path}`);
    return response.json();
  };
}

async function main() {
  const {
    GITHUB_API_URL = "https://api.github.com",
    GITHUB_OUTPUT,
    GITHUB_REPOSITORY,
    GITHUB_TOKEN,
  } = process.env;
  /** @type {number | null} */
  let run = null;
  try {
    if (!GITHUB_REPOSITORY || !GITHUB_TOKEN)
      throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are needed");
    const { tree, parents } = parseCommit(
      execFileSync("git", ["cat-file", "-p", "HEAD"], { encoding: "utf8" }),
    );
    console.log(`Looking for a pull request run that passed on tree ${tree}.`);
    run = await findTestedRun({
      tree,
      parents,
      get: githubReader({
        api: GITHUB_API_URL,
        repository: GITHUB_REPOSITORY,
        token: GITHUB_TOKEN,
      }),
      log: console.log,
    });
  } catch (error) {
    console.log(
      `::warning::The lookup failed, so the suite runs: ${error instanceof Error ? error.message : error}`,
    );
  }
  console.log(
    run === null
      ? "None: the whole suite runs."
      : `Run ${run} passed every required check on exactly these files.`,
  );
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `proven=${run !== null}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
