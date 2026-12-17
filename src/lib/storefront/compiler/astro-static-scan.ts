import {
  workspaceBudgetExceeded,
  type AdmittedBuildInput,
  type ThemeBuildOutputFile,
} from "./theme-build-outputs";

// Run the same scan in the isolated Node process on both build transports.
// Each file's sha256 is taken there, where the build wrote it, a bounded
// buffer at a time: every later read is held to it, so a file replaced after
// the scan is refused when it is read. The script travels inside single
// quotes (node -e), so it holds none.
export const staticScan = String.raw`
const fs = require("node:fs");
const crypto = require("node:crypto");
const buffer = Buffer.allocUnsafe(1048576);
function sha256(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}
const root = fs.realpathSync(".");
if (root !== process.argv[1]) throw Error("unexpected workspace");
const rows = [];
function visit(path) {
  const file = root + "/" + path;
  const stat = fs.lstatSync(file, { bigint: true });
  if (fs.realpathSync(file) !== file || /[\x00-\x1f\\]/.test(path)) throw Error("unsafe path");
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file).sort()) visit(path + "/" + name);
  } else {
    if (!stat.isFile() || stat.nlink !== 1n) throw Error("unsafe file");
    rows.push([path, Number(stat.size), String(stat.ino), String(stat.ctimeNs), sha256(file)]);
  }
}
for (const name of fs.readdirSync(root).sort()) if (name !== "node_modules") visit(name);
console.log(JSON.stringify(rows));
`;

export function staticFiles(
  scan: string,
): { path: string; size: number; sha256: string }[] {
  const rows: unknown = JSON.parse(scan);
  if (!Array.isArray(rows)) throw Error("invalid scan");
  return rows.map((row) => {
    if (
      !Array.isArray(row) ||
      row.length !== 5 ||
      typeof row[4] !== "string" ||
      !/^[0-9a-f]{64}$/.test(row[4]) ||
      typeof row[0] !== "string" ||
      /[\x00-\x1f\\]/.test(row[0]) ||
      row[0]
        .split("/")
        .some((part: string) => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(row[1]) ||
      row[1] < 0
    )
      throw Error("invalid file");
    return {
      path: row[0] as string,
      size: Number(row[1]),
      sha256: row[4] as string,
    };
  });
}

/** The workspace is over its file or byte budget: a limit, not a safety refusal. */
export class StaticWorkspaceLimitError extends Error {
  constructor(
    readonly files: number,
    readonly bytes: number,
  ) {
    super("workspace limit exceeded");
    this.name = "StaticWorkspaceLimitError";
  }
}

/** How a runner reports a failed static collection: a limit keeps the
 * `output-limits` stage and counts every other build reports; anything else
 * still fails closed, but says why. */
export function staticCollectionFailure(error: unknown): {
  stage: "output-limits" | "output-collection";
  message: string;
} {
  if (error instanceof StaticWorkspaceLimitError) {
    return {
      stage: "output-limits",
      message: `LIMIT_EXCEEDED: The native build left ${error.files} files (${error.bytes} bytes) in the workspace.`,
    };
  }
  const reason = (error instanceof Error ? error.message : String(error))
    .replace(/[\x00-\x1f]+/g, " ")
    .slice(0, 200);
  return {
    stage: "output-collection",
    message: `DIST_SCAN_FAILED: the static workspace could not be collected (${reason || "unknown error"}).`,
  };
}

/**
 * The static workspace as a listing: every file the scan found, described by
 * the size and sha256 the scan took, with a read that fetches it when asked.
 * No file is read here. A workspace over its file or byte budget is refused
 * from the scan alone.
 *
 * The scan refuses links, special files and unsafe names; a file changed or
 * replaced after it is refused by whoever reads it, since the bytes are held
 * to the scan's size and sha256.
 */
export async function listStaticFiles(opts: {
  scan(): Promise<string>;
  read(path: string): Promise<Uint8Array>;
  maxBytes: number;
  maxFiles: number;
  exclude?: string;
  /** The build's binary inputs: one copy of each is not counted. */
  admittedInputs?: readonly AdmittedBuildInput[];
}): Promise<ThemeBuildOutputFile[]> {
  const files = staticFiles(await opts.scan()).filter(
    (file) => file.path !== opts.exclude,
  );
  const over = workspaceBudgetExceeded(files, opts, opts.admittedInputs ?? []);
  if (over) throw new StaticWorkspaceLimitError(over.files, over.bytes);
  return files.map((file) => ({ ...file, read: () => opts.read(file.path) }));
}
