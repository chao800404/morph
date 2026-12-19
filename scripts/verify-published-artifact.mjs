import { artifactStorageKey } from "../src/lib/storefront/compiler/artifact-storage-key.mjs";
/**
 * Reads back what a publish actually produced, through the same local bindings
 * the Worker wrote it with.
 *
 * The end-to-end suite can see that the editor says "Published" and that the
 * history panel marks a release live. Neither statement is evidence that the
 * release points at a build, that the build's artifact is intact, or that the
 * artifact runs — and in local development it cannot be, because
 * `OperatorManagedThemeWorkerDeployer` reports every deployment as successful
 * without reading the request. Its own docblock is honest about why: this is not
 * a stub, it is a topology where deployment is the operator's step. So the
 * operator's step is what this file performs, and then checks.
 *
 * Read-only, and deliberately after the publish has settled. Wrangler's local
 * D1 has a history of `SQLITE_BUSY`/`SQLITE_LOCKED` under concurrent access, and
 * a second Miniflare instance opened while a build is still writing would be
 * inventing a race this run does not need.
 *
 * D1 is read through `queryLifecycleD1` (a read-only handle with a busy
 * timeout), not through the platform proxy's D1 binding. The proxy's workerd
 * opens the same sqlite file as the dev server with no busy timeout, so a
 * write the dev server is making at that instant fails the read at once:
 * workerd logs `database is locked: SQLITE_BUSY` and the binding reports only
 * `D1_ERROR: ... internal error; reference = ...` (1a red and green2 runs,
 * 2026-11-22, after a rollback with the editor open). The proxy still serves
 * R2, and is given no D1 binding, so it never opens the database.
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";

const HANDOFF_SCHEMA_VERSION = 2;

/**
 * Bindings declared on their own rather than read from `wrangler.jsonc`.
 *
 * `getPlatformProxy` refuses that file outright: it resolves container images
 * and asserts `Build ID should be set if containers are defined and enabled`,
 * and the app's config defines the Sandbox container. Passing
 * `environment: "local_preview_e2e"` does get past it — containers are not
 * inherited by named environments — but the publish slice runs the container
 * transport, which is the default environment, so that escape does not cover the
 * case this file exists for.
 *
 * Declaring the two bindings here reaches the same stored data, because local
 * storage is keyed by the database and bucket names, not by which config named
 * them. It also keeps this verifier from breaking every time the app's config
 * grows a binding it does not read.
 */
function verifierConfig({ d1 = true } = {}) {
  return {
    name: "morph-e2e-artifact-verifier",
    compatibility_date: "2026-03-24",
    ...(d1
      ? {
          d1_databases: [
            {
              binding: "DATABASE",
              database_name: "morph-d1-global",
              database_id: "43d5c881-bd19-4020-92cc-3945d8b5cb39",
            },
          ],
        }
      : {}),
    r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "morph-r2-global" }],
  };
}

/**
 * The published state, in one read.
 *
 * One JOIN rather than three lookups: the pointer, the release it names and the
 * build that release was cut from have to agree at a single instant, and three
 * sequential reads could each be right about a different one.
 *
 * `content_publication_id` comes back with it because the edit this run made is
 * published through a content publication, not baked into the artifact — see
 * below. `source_revision_id` is the theme's *source* revision, which is what the
 * build was cut from; it is reported for context and is deliberately not where
 * the edit is looked for.
 *
 * `isolation` is not here, and cannot be — no migration defines such a column.
 * Which build plane ran is reported by `theme-build.service.ts` on a
 * `storefront.theme.build.timings` line instead, and the runner asserts it from
 * there.
 */
const PUBLISHED_STATE_SQL = `
  SELECT
    s.active_release_id AS active_release_id,
    r.id                AS release_id,
    r.theme_id          AS theme_id,
    r.theme_build_id    AS theme_build_id,
    r.source_revision_id AS source_revision_id,
    r.content_publication_id AS content_publication_id,
    b.status            AS build_status,
    b.artifact_prefix   AS artifact_prefix
  FROM storefronts s
  JOIN storefront_releases r ON r.id = s.active_release_id
  JOIN storefront_theme_builds b ON b.id = r.theme_build_id
  WHERE s.id = ?1
`;

/**
 * Resolves a manifest path inside the reconstruction root, or refuses.
 *
 * The manifest decides which files get written and where, so it decides what
 * this process overwrites. An absolute path, or one that climbs out with `..`,
 * would land outside the run's temporary directory — and the artifact store
 * already guards the other direction of this (`ARTIFACT_CONTAINMENT_BREACH` on
 * the way in), so the same containment is owed on the way out.
 */
function isAbsoluteArtifactPath(value) {
  const normalized = String(value).replace(/\\/g, "/");
  return (
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    /^[A-Za-z]:/.test(normalized)
  );
}

export function containedPath(root, relative) {
  if (isAbsoluteArtifactPath(relative)) {
    throw new Error(`ARTIFACT_PATH_ABSOLUTE: ${relative}`);
  }
  const resolvedRoot = path.resolve(root);
  const normalizedRelative = String(relative).replace(/\\/g, "/");
  const resolved = path.resolve(resolvedRoot, normalizedRelative);
  const boundary = `${resolvedRoot}${path.sep}`;
  if (resolved !== resolvedRoot && !resolved.startsWith(boundary)) {
    throw new Error(`ARTIFACT_PATH_ESCAPES_ROOT: ${relative}`);
  }
  return resolved;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Writes the wrangler config a reconstructed artifact needs to run.
 *
 * The artifact carries none. That was a surprise worth recording: it holds
 * `runtime/server/index.js`, `runtime/client/...` and a preview bundle, and no
 * wrangler config anywhere — because the real deployer composes one in the
 * sandbox from its deployment plan and writes it beside the server entry before
 * calling `wrangler deploy`. So the harness has to do the same thing to start it.
 *
 * The parts that describe the artifact are taken from the artifact's own
 * manifest, which is where `planThemeWorkerDeployment` takes them from too:
 * `runtime.workerEntry` and `runtime.clientAssetsDirectory`. The layout is
 * therefore the build's, not this file's guess.
 *
 * The compatibility date and flags are this file's own, and that is the one place
 * the harness's config is not the deployer's. A real deployment reads them from
 * the theme's wrangler config, which the artifact does not contain. So a theme
 * that needed some other flag could run here and fail on a real deploy; what this
 * establishes is that the published bytes execute and render, not that they would
 * deploy under the theme's own compatibility settings.
 */
async function writeWorkerConfig(root, manifest, scriptName) {
  const runtime = manifest.runtime;
  if (!runtime || runtime.kind !== "cloudflare-worker") {
    throw new Error(
      `ARTIFACT_NOT_A_WORKER: the manifest declares runtime kind "${runtime?.kind ?? "none"}", so this artifact is not a Theme runtime that can be started.`,
    );
  }
  const workerEntry = runtime.workerEntry?.replace(/\\/g, "/");
  if (!workerEntry) {
    // The same precondition `planThemeWorkerDeployment` fails on, checked here so
    // the harness refuses for the deployer's reason rather than a missing file.
    throw new Error(
      "MISSING_WORKER_ENTRY: the build manifest declares no Worker entry, so this artifact is not deployable.",
    );
  }
  if (!manifest.files.some((file) => file.path === workerEntry)) {
    throw new Error(
      `MISSING_WORKER_ENTRY: the manifest names "${workerEntry}" as the Worker entry and does not list it among its files.`,
    );
  }

  const serverDirectory = path.posix.dirname(workerEntry);
  const clientDirectory = (runtime.clientAssetsDirectory ?? "runtime/client")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  const configPath = containedPath(
    root,
    path.posix.join(serverDirectory, "wrangler.json"),
  );
  // The one part taken from the artifact's own Worker config, as
  // `planThemeWorkerDeployment` takes it: the name the Worker reads its own
  // assets through (Astro's entry falls back to `env.ASSETS`).
  const own = await readFile(configPath, "utf8").then(
    (text) => JSON.parse(text),
    () => null,
  );
  const assetsBinding =
    typeof own?.assets?.binding === "string" ? own.assets.binding : undefined;

  await writeFile(
    configPath,
    JSON.stringify(
      {
        name: scriptName,
        main: path.posix.basename(workerEntry),
        compatibility_date: "2026-03-24",
        compatibility_flags: ["nodejs_compat"],
        // Relative to the config's own directory, the way the deployer writes it.
        assets: {
          directory: path.posix.relative(serverDirectory, clientDirectory),
          ...(assetsBinding ? { binding: assetsBinding } : {}),
        },
      },
      null,
      2,
    ),
  );
  return configPath;
}

/**
 * Reads this run's local D1 with one query, the way the verifier below does:
 * through the same bindings, the same `v3` store and no remote bindings. For
 * a spec that has to state what a refused write left behind.
 */
export async function queryRunD1({ persistTo, workDir }, sql, ...params) {
  const { getPlatformProxy } = await import("wrangler");
  await mkdir(workDir, { recursive: true });
  const configPath = path.join(workDir, "d1-reader.wrangler.json");
  await writeFile(configPath, JSON.stringify(verifierConfig()));
  const platform = await getPlatformProxy({
    configPath,
    persist: { path: path.join(persistTo, "v3") },
    remoteBindings: false,
  });
  try {
    return await readRunD1WithBusyRetry(sql, async () => {
      const { results } = await platform.env.DATABASE.prepare(sql)
        .bind(...params)
        .all();
      return results;
    });
  } finally {
    await platform.dispose();
    await rm(configPath, { force: true });
  }
}

/**
 * The run's Worker can hold the D1 write lock when this proxy reads, and
 * workerd sets no busy timeout on it, so a read is refused as a bare "internal
 * error" (seen in CI on the B1 publish acceptance). A read is asked again a
 * few times; anything that is not a plain read is sent once only, so a retry
 * can never apply a write twice.
 */
export async function readRunD1WithBusyRetry(
  sql,
  run,
  { attempts = 5, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  const read = /^\s*(select|with)\b/i.test(sql) && !/\b(insert|update|delete|replace)\b/i.test(sql);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const message = `${error?.message ?? error} ${String(error?.cause ?? "")}`;
      const busy = /SQLITE_BUSY|SQLITE_LOCKED|database is locked|D1_ERROR.*internal error/i.test(message);
      if (!read || !busy || attempt >= attempts) throw error;
      await sleep(500 * attempt);
    }
  }
}

// The local R2 proxy shares SQLite with the dev server. On SQLITE_BUSY
// workerd sometimes exposes only an opaque reference. Bound retries to
// this immutable GET. Missing objects and all integrity checks stay final.
export async function getRunArtifact(
  bucket,
  key,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await bucket.get(key);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (attempt >= 3 || !/SQLITE_BUSY|SQLITE_LOCKED|database is locked|^internal error; reference = [a-z0-9]+$/i.test(message)) throw error;
      await sleep(500 * attempt);
    }
  }
}

/**
 * Whether `sql` binds D1's numbered placeholders (`?1`, `?2`, ...) rather
 * than positional `?`. Judged on the statement's code only: a `?1` inside a
 * string literal, quoted identifier or comment is not a placeholder. A
 * statement that mixes both is refused rather than bound by a guess.
 */
export function usesNumberedPlaceholders(sql) {
  const code = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/`[^`]*`/g, "``")
    .replace(/\[[^\]]*\]/g, "[]")
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const numbered = /\?[1-9]/.test(code);
  const positional = /\?(?![0-9])/.test(code);
  if (numbered && positional) {
    throw new Error("A fixture statement mixes numbered and positional placeholders");
  }
  return numbered;
}

/** Share the run's exact SQLite file and lock timeout for fixture reads and writes.
 * A second workerd has no busy timeout and can race the editor's own writes. */
function withRunStatement(persistTo, sql, params, readonly, execute) {
  if (!persistTo) throw new Error("Lifecycle D1 state directory is required");
  const directory = path.join(persistTo, "v3/d1/miniflare-D1DatabaseObject");
  const files = readdirSync(directory).filter(
    (name) => name.endsWith(".sqlite") && name !== "metadata.sqlite",
  );
  if (files.length !== 1) {
    throw new Error(
      `Expected one lifecycle D1 database, found ${files.length}`,
    );
  }
  const db = new Database(path.join(directory, files[0]), {
    readonly,
    fileMustExist: true,
    timeout: 10_000,
  });
  try {
    const statement = db.prepare(sql);
    // better-sqlite3 treats D1's numbered placeholders as named bindings.
    if (params.length && usesNumberedPlaceholders(sql)) {
      statement.bind(Object.fromEntries(
        params.map((value, index) => [String(index + 1), value]),
      ));
    } else if (params.length) {
      statement.bind(...params);
    }
    return execute(statement);
  } finally {
    db.close();
  }
}

/** Read the lifecycle run's own D1 without starting a second workerd. */
export function queryLifecycleD1(persistTo, sql, ...params) {
  return withRunStatement(persistTo, sql, params, true, (statement) => statement.all());
}

/** Execute one local fixture statement once. SQLite waits for the write lock
 * before modifying rows. Never replay a write after an ambiguous failure.
 *
 * Assumption: this writes the SQLite file the running workerd's D1 Durable
 * Object owns, outside workerd. It relies on workerd's SQLite honouring the
 * file's locks and re-reading pages another connection committed, which
 * holds today (the lock test below and every E2E read-after-seed). If a
 * workerd upgrade breaks it, a seed would look written here yet be missing
 * or stale to the editor: suspect this first when an E2E fails that way. */
export async function writeRunD1({ persistTo }, sql, ...params) {
  return withRunStatement(persistTo, sql, params, false, (statement) => statement.run().changes);
}

/**
 * Reads one build's objects from this run's local R2, through the same
 * binding the verifier below reads a released artifact with: every key under
 * `prefix`, and the bytes of each of `paths` under it (null when absent).
 * For a spec that has to state what a build wrote, or did not write, without
 * a release pointing at it. Read-only.
 */
export async function readRunR2({ persistTo, workDir }, prefix, paths = []) {
  const { getPlatformProxy } = await import("wrangler");
  await mkdir(workDir, { recursive: true });
  const configPath = path.join(workDir, "r2-reader.wrangler.json");
  await writeFile(configPath, JSON.stringify(verifierConfig({ d1: false })));
  const platform = await getPlatformProxy({
    configPath,
    persist: { path: path.join(persistTo, "v3") },
    remoteBindings: false,
  });
  try {
    const bucket = platform.env.R2_BUCKET;
    const keys = [];
    let cursor;
    do {
      const listed = await bucket.list({ prefix: `${prefix}/`, cursor });
      for (const object of listed.objects) keys.push(object.key);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    const objects = {};
    for (const relative of paths) {
      const object = await bucket.get(`${prefix}/${relative}`);
      objects[relative] = object
        ? new Uint8Array(await object.arrayBuffer())
        : null;
    }
    return { keys, objects };
  } finally {
    await platform.dispose();
    await rm(configPath, { force: true });
  }
}

export async function verifyPublishedArtifact({ handoffPath, persistTo, outDir }) {
  const handoff = JSON.parse(await readFile(handoffPath, "utf8"));
  if (handoff.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    throw new Error(
      `HANDOFF_SCHEMA_MISMATCH: expected ${HANDOFF_SCHEMA_VERSION}, found ${handoff.schemaVersion}. The spec and this verifier are out of step.`,
    );
  }
  for (const field of ["marker", "releaseLabel", "storefrontId", "themeId"]) {
    if (typeof handoff[field] !== "string" || handoff[field].trim() === "") {
      throw new Error(`HANDOFF_INCOMPLETE: ${field} is missing.`);
    }
  }
  // Null when the spec ran without the runner's upload entry; present, it is
  // held to the same standard as the rest.
  const image = handoff.image ?? null;
  if (image !== null) {
    for (const field of ["path", "urlPath", "sha256", "mimeType"]) {
      if (typeof image[field] !== "string" || image[field] === "") {
        throw new Error(`HANDOFF_INCOMPLETE: image.${field} is missing.`);
      }
    }
    if (!Number.isInteger(image.sizeBytes) || image.sizeBytes <= 0) {
      throw new Error("HANDOFF_INCOMPLETE: image.sizeBytes is missing.");
    }
  }

  const { getPlatformProxy } = await import("wrangler");
  const configPath = path.join(outDir, "..", "verifier.wrangler.json");
  await mkdir(path.dirname(configPath), { recursive: true });
  // R2 only: D1 is read through `queryLifecycleD1` (see the file's docblock).
  await writeFile(configPath, JSON.stringify(verifierConfig({ d1: false })));

  const platform = await getPlatformProxy({
    configPath,
    // Wrangler's CLI appends `v3` to `--persist-to`; this option does not, and
    // Cloudflare has confirmed the two are inconsistent. Pointing at the parent
    // would open an empty store and every assertion below would fail for the
    // wrong reason.
    persist: { path: path.join(persistTo, "v3") },
    // Defaults to true. A verification of local state has no business reaching
    // a remote binding, and if it ever did the failure would be silent.
    remoteBindings: false,
  });

  try {
    const state =
      queryLifecycleD1(persistTo, PUBLISHED_STATE_SQL, handoff.storefrontId)[0] ??
      null;

    if (!state) {
      throw new Error(
        `NO_ACTIVE_RELEASE: storefront ${handoff.storefrontId} has no row joining an active release to a build. The publish did not move the pointer, or moved it to a release whose build is gone.`,
      );
    }
    // Compared by prefix because a prefix is all the UI has. The release history
    // panel renders the first eight characters of a release id, so what the spec
    // can report as "the release the editor showed as live" is that much and no
    // more. The assertion still does its job: D1's pointer and what a person
    // would have read off the screen have to be the same release.
    if (!state.active_release_id.startsWith(handoff.releaseLabel)) {
      throw new Error(
        `POINTER_MISMATCH: active_release_id is ${state.active_release_id}, the editor showed ${handoff.releaseLabel} as live.`,
      );
    }
    if (state.theme_id !== handoff.themeId) {
      throw new Error(
        `THEME_MISMATCH: the active release belongs to theme ${state.theme_id}, the spec edited ${handoff.themeId}.`,
      );
    }
    if (state.build_status !== "succeeded") {
      throw new Error(
        `BUILD_NOT_SUCCEEDED: the active release points at build ${state.theme_build_id}, whose status is ${state.build_status}.`,
      );
    }
    if (!state.artifact_prefix) {
      throw new Error(
        `NO_ARTIFACT_PREFIX: build ${state.theme_build_id} succeeded without recording where its artifact went.`,
      );
    }

    // The edit this run made, in the release that is live.
    //
    // Asserted here rather than by looking for the marker in the page the
    // artifact renders, because it is not there and cannot be. Morph publishes
    // code and content separately: the artifact is the Theme Worker, and the
    // content it renders is fetched at runtime as JSON from
    // `StorefrontProductionService`, scoped to the release's
    // `content_publication_id`. An artifact started on its own — which is what
    // this harness does — has no route to that endpoint, so it serves the theme
    // shell and no authored content. An earlier version of this check asserted
    // the marker in the rendered bytes and failed for that reason, which was the
    // design being wrong rather than the publish.
    //
    // What can be established, and is: the live release was cut from the
    // revision carrying this run's edit. That ties the pointer to the content
    // instead of inferring it from a render.
    // Reached through the content publication, which is where an authored edit
    // actually goes. A release binds three things: a theme *source* revision, a
    // build, and a content publication — and the marker is in none of the first
    // two. `source_revision_id` points into `storefront_theme_revisions`, the
    // theme's code; the edit lands in a theme template document, which is
    // published as a content publication item.
    //
    // Both wrong turns are worth recording, because each looked right. Asserting
    // the marker in the rendered response failed because content is fetched at
    // runtime from `StorefrontProductionService` and a standalone artifact has no
    // route to it. Asserting it against `source_revision_id` then failed for a
    // different reason: that id is not even in the template revisions table, so
    // the query could only ever return zero.
    if (!state.content_publication_id) {
      throw new Error(
        `NO_CONTENT_PUBLICATION: release ${state.release_id} is live without a content publication, so nothing it publishes can carry an authored edit.`,
      );
    }
    // `instr`, not `LIKE`. D1 refuses a LIKE pattern past a length it does not
    // document — `LIKE or GLOB pattern too complex: SQLITE_ERROR` — and the
    // marker is already close to it: `%morph-e2e-<uuid>%` is 47 characters and
    // passes, while the same pattern with sixteen more fails. That failure names
    // the pattern, not the marker, so it reads as a broken query rather than a
    // longer string. `instr` takes a plain substring and has no pattern to be too
    // complex. The same limit was met once before, in
    // `0054_normalize_sales_channel_timestamps.sql`, where a GLOB had to become
    // length/instr arithmetic.
    const edited =
      queryLifecycleD1(
        persistTo,
        `SELECT count(*) AS carries
           FROM storefront_content_publication_items i
           JOIN storefront_theme_template_revisions t ON t.id = i.revision_id
          WHERE i.publication_id = ?1 AND instr(t.document, ?2) > 0`,
        state.content_publication_id,
        handoff.marker,
      )[0] ?? null;
    if (!edited || edited.carries === 0) {
      throw new Error(
        `EDIT_NOT_PUBLISHED: the live release's content publication ${state.content_publication_id} includes no template revision containing "${handoff.marker}". A release was published, but not this run's edit.`,
      );
    }

    const bucket = platform.env.R2_BUCKET;
    const manifestKey = `${state.artifact_prefix}/manifest.json`;
    const manifestObject = await getRunArtifact(bucket, manifestKey);
    if (!manifestObject) {
      throw new Error(`MANIFEST_MISSING: ${manifestKey} is not in the bucket.`);
    }
    const manifest = JSON.parse(await manifestObject.text());
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw new Error(`MANIFEST_EMPTY: ${manifestKey} declares no files.`);
    }

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });

    // Fetched together. These are binding calls against one already-running
    // Miniflare instance, so the cost of a file is a read, not a process.
    await Promise.all(
      manifest.files.map(async (entry) => {
        const destination = containedPath(outDir, entry.path);
        const object = await getRunArtifact(bucket, artifactStorageKey(state.artifact_prefix, entry.path, entry.storedBuildId));
        if (!object) {
          throw new Error(
            `ARTIFACT_OBJECT_MISSING: the manifest declares ${entry.path} and the bucket does not have it.`,
          );
        }
        const bytes = new Uint8Array(await object.arrayBuffer());

        // The manifest is the build's own provenance record, so it can be held
        // to it. Checking both catches a truncated upload and a corrupted one,
        // which a file count would report as a complete artifact.
        if (bytes.byteLength !== entry.sizeBytes) {
          throw new Error(
            `ARTIFACT_SIZE_MISMATCH: ${entry.path} is ${bytes.byteLength} bytes, the manifest says ${entry.sizeBytes}.`,
          );
        }
        const digest = sha256(bytes);
        if (digest !== entry.sha256) {
          throw new Error(
            `ARTIFACT_DIGEST_MISMATCH: ${entry.path} hashes to ${digest}, the manifest says ${entry.sha256}.`,
          );
        }

        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, bytes);
      }),
    );

    // The uploaded image, where a storefront serves it from: the runtime's
    // client assets. Only there — a copy in the preview output alone would
    // leave the published site without it.
    if (image !== null) {
      const clientDirectory = (
        manifest.runtime?.clientAssetsDirectory ?? "runtime/client"
      ).replace(/^\/+|\/+$/g, "");
      const expected = `${clientDirectory}${image.urlPath}`;
      const entry = manifest.files.find((file) => file.path === expected);
      if (!entry) {
        throw new Error(
          `IMAGE_NOT_IN_RUNTIME: the manifest has no ${expected}. Found: ${manifest.files
            .filter((file) => file.path.endsWith(image.urlPath))
            .map((file) => file.path)
            .join(", ") || "nowhere"}.`,
        );
      }
      if (entry.sha256 !== image.sha256 || entry.sizeBytes !== image.sizeBytes) {
        throw new Error(
          `IMAGE_CHANGED_IN_BUILD: ${expected} is ${entry.sizeBytes} bytes hashing to ${entry.sha256}; the upload was ${image.sizeBytes} bytes hashing to ${image.sha256}.`,
        );
      }
    }

    const workerConfig = await writeWorkerConfig(
      outDir,
      manifest,
      `morph-e2e-theme-${state.theme_build_id.slice(0, 8)}`,
    );

    const files = manifest.files.map((entry) => entry.path);
    return {
      marker: handoff.marker,
      releaseId: state.release_id,
      buildId: state.theme_build_id,
      artifactPrefix: state.artifact_prefix,
      sourceRevisionId: state.source_revision_id,
      contentPublicationId: state.content_publication_id,
      artifactDir: outDir,
      workerConfig,
      fileCount: files.length,
      image,
    };
  } finally {
    await platform.dispose();
    await rm(configPath, { force: true });
  }
}
