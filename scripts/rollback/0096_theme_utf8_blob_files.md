# Deploy readers before enabling large text imports

0096 changes D1 validation triggers. It leaves existing rows unchanged.
A new `utf8-blob` row stores an empty content column and a reference to
immutable bytes. A pre-0096 reader can display it as an empty file.
Restoring the old triggers cannot reconstruct those bytes.

1. Apply 0096 through the normal approved migration flow. Deploy a compatible
   reader with the server binding `MORPH_THEME_TEXT_BLOB_WRITES` absent.
   The default blocks externalized text imports, including earlier receipts.
   Inline files and binary assets still use their usual paths.
2. Keep this reader as a tested rollback version. Verify existing workspace
   files, images, historical revisions and a reversible import in isolation.
   Drain older writers and readers, including outstanding jobs.
3. Only after the rollback version is available, enable the binding with the
   exact string `1` in the new deployment. Check large text import, reopen,
   materialization and revision restore before accepting writes broadly.

## Recovery after activation

Pause imports with the binding absent or set to `0`. Drain in-flight writes.
Return only to a release that understands `utf8-blob` in both workspaces
and revision manifests. Keep 0096, the revision history and the R2 objects.
Verify the original bytes by digest. If no compatible release exists, keep
writes paused and roll forward with a compatible reader.

A workspace rollback cannot make older code safe. Historical revisions may
still reference the encoding even after the active file has been replaced.
Do not use a provider rollback to pre-0096 code. The binding cannot control
an old binary that predates it.
