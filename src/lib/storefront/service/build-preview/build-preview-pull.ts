/**
 * How a Build Preview container gets its build's static files: it fetches
 * them itself, many at once.
 *
 * Core used to read each file and write it into the container through the
 * sandbox's own call, base64 in JSON, one stream of packs after another: 308
 * MB of pictures took over a minute and a half, all of it through one isolate.
 * The container can already ask Core for its content, through the one way out
 * it has (`build-preview-egress.ts`), and a file is asked for the same way:
 * `GET <preview host>/_morph/file?path=<served path>`, answered as a stream
 * from storage, only for a file of the build this very container previews.
 *
 * Nothing is taken on trust. The list (path, size, SHA-256) is Core's, from
 * the build's manifest, and each file is hashed as it is written; one that is
 * not the manifest's fails the restore, and an unfinished restore is never
 * the tree that is served.
 */

/** Where a container asks for one of its build's static files. */
export const BUILD_PREVIEW_FILE_PATH = "/_morph/file";

/** Files one restore has under way at once. */
export const BUILD_PREVIEW_PULL_AT_ONCE = 24;

export type BuildPreviewPullList = Readonly<{
  /** The preview's own host, over plain HTTP: no network is involved. */
  origin: string;
  /** The directory the served paths are laid out under; its folders exist. */
  root: string;
  files: ReadonlyArray<
    Readonly<{ path: string; sizeBytes: number; sha256: string }>
  >;
}>;

/**
 * `node pull.mjs files.json`. Node's own modules only. Exits 1 with one line
 * on stderr, `<reason>: <path>`, when a file cannot be had: at once when it
 * was refused, after three tries when it arrived broken or not at all.
 */
export const BUILD_PREVIEW_PULL_SCRIPT = String.raw`import { createHash } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import http from "node:http";
import { pipeline } from "node:stream/promises";

const { origin, root, files } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const agent = new http.Agent({ keepAlive: true, maxSockets: ${BUILD_PREVIEW_PULL_AT_ONCE} });

class Refused extends Error {}

const ask = (path) =>
  new Promise((resolve, reject) => {
    const url = origin + "${BUILD_PREVIEW_FILE_PATH}?path=" + encodeURIComponent(path);
    const request = http.get(url, { agent }, resolve);
    request.setTimeout(30_000, () => request.destroy(new Error("no answer")));
    request.on("error", reject);
  });

async function fetchFile(file) {
  const response = await ask(file.path);
  if (response.statusCode !== 200) {
    let text = "";
    for await (const chunk of response) text = (text + chunk).slice(0, 300);
    const reason = text.trim() || "HTTP " + response.statusCode;
    throw response.statusCode < 500 ? new Refused(reason) : new Error(reason);
  }
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    response,
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(root + file.path),
  );
  if (size !== file.sizeBytes || hash.digest("hex") !== file.sha256) {
    throw new Error("ARTIFACT_INTEGRITY");
  }
}

let next = 0;
async function work() {
  while (next < files.length) {
    const file = files[next++];
    for (let attempt = 1; ; attempt += 1) {
      try {
        await fetchFile(file);
        break;
      } catch (error) {
        if (error instanceof Refused || attempt === 3) {
          process.stderr.write(error.message + ": " + file.path + "\n");
          process.exit(1);
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 200));
      }
    }
  }
}
await Promise.all(Array.from({ length: ${BUILD_PREVIEW_PULL_AT_ONCE} }, work));
agent.destroy();
`;
