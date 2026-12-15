// npm ci can succeed after skipping an optional native package. Load the
// compiler from the isolated Start tree before any shard tries to use it.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = new URL("../sandbox/toolchains/tanstack-start-1.170/", import.meta.url);
const resolve = createRequire(root).resolve;
try {
  const entry = resolve("rolldown");
  if (!entry.startsWith(fileURLToPath(new URL("node_modules/", root)))) {
    throw new Error("Rolldown resolved outside the Start toolchain");
  }
  await import(pathToFileURL(entry).href);
} catch (cause) {
  throw new Error(
    `Start Rolldown native load failed (${process.platform}/${process.arch}, Node ${process.version}). Check npm optional dependency installation.`,
    { cause },
  );
}
