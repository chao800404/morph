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
  if (
    files.length > opts.maxFiles ||
    files.reduce((sum, file) => sum + file.size, 0) > opts.maxBytes
  ) {
    throw Error("workspace limit exceeded");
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
