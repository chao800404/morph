// Run the same scan in the isolated Node process on both build transports.
// Include inode and timestamps so replacements during collection invalidate it.
export const staticScan = String.raw`
const fs = require("node:fs");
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
    rows.push([path, Number(stat.size), String(stat.ino), String(stat.ctimeNs)]);
  }
}
for (const name of fs.readdirSync(root).sort()) if (name !== "node_modules") visit(name);
console.log(JSON.stringify(rows));
`;

export function staticFiles(scan: string): { path: string; size: number }[] {
  const rows: unknown = JSON.parse(scan);
  if (!Array.isArray(rows)) throw Error("invalid scan");
  return rows.map((row) => {
    if (
      !Array.isArray(row) ||
      row.length !== 4 ||
      typeof row[0] !== "string" ||
      /[\x00-\x1f\\]/.test(row[0]) ||
      row[0]
        .split("/")
        .some((part: string) => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(row[1]) ||
      row[1] < 0
    )
      throw Error("invalid file");
    return { path: row[0] as string, size: Number(row[1]) };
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

export async function collectStaticFiles(opts: {
  scan(): Promise<string>;
  read(path: string): Promise<Uint8Array>;
  maxBytes: number;
  maxFiles: number;
  exclude?: string;
}) {
  const before = await opts.scan();
  const files = staticFiles(before).filter(
    (file) => file.path !== opts.exclude,
  );
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  if (files.length > opts.maxFiles || bytes > opts.maxBytes) {
    throw new StaticWorkspaceLimitError(files.length, bytes);
  }
  const outputs = new Map<string, Uint8Array>();
  for (const file of files) {
    const bytes = await opts.read(file.path);
    if (bytes.length !== file.size) throw Error("workspace file changed");
    outputs.set(file.path, bytes);
  }
  if (before !== (await opts.scan())) throw Error("workspace changed");
  return outputs;
}
