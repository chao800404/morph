// Runs in a fresh BuildContainer, without an author workspace or R2 credentials.
import { readFile, writeFile } from "node:fs/promises";
import { acquireConfirmedExternalAssets } from "../../src/lib/storefront/external-assets/external-asset-acquire";

async function main() {
  const job = JSON.parse(await readFile(process.argv[2], "utf8"));
  const result = await acquireConfirmedExternalAssets(job.requests, {
    approvedOrigins: new Set(job.approvedOrigins),
    followCssFonts: true,
    blobStore: {
      async putImmutable({ digest, content }) {
        await writeFile("/tmp/morph-acquired-" + digest, content, { flag: "wx", mode: 0o600 });
        return true;
      },
    },
  });
  await writeFile(process.argv[3], JSON.stringify({
    entries: result.entries,
    discoveredFontUrls: result.discoveredFontUrls,
    acquireMs: result.acquireMs,
    localBlobs: true,
  }), { flag: "wx", mode: 0o600 });
}

main().catch((error) => {
  console.error(/^EXTERNAL_ASSET_[A-Z_]+/.exec(error.message)?.[0] ?? "EXTERNAL_ASSET_ACQUISITION_FAILED");
  process.exitCode = 1;
});
