# Deployment lock recovery

Publish, rollback and a secret redeploy take the same lease on the storefront,
and settled work releases only its own owner. The lease has two phases
(`storefronts.deployment_lease_phase`):

- `preparing`: checks, provisioning, and uploading a Worker version that serves
  nobody. Nothing in it reaches a visitor or the site's data.
- `switching`: from just before the first step that does. That is a site
  migration, the release pointer, the Worker going live, or the inert stub a
  first deployment puts.

The holder moves from one to the other with one conditional write
(`beginDeploymentSwitch`), which succeeds only while it still holds the lease.

## An interrupted deployment recovers by itself while it was preparing

A lease is held for 10 minutes. After that, the next publish or rollback takes
over a `preparing` one, with no operator. If the old holder was only slow, it
fails at `beginDeploymentSwitch` and changes nothing.

Closing the page does not count as an interruption: Cloudflare cancels a request
whose browser went away, so the work under the lock is kept alive (`waitUntil`,
up to 30 seconds more) to finish and release it.

## An operator is needed once it was switching

A `switching` lease is never taken over, whatever its age. Neither is a held
lease with no phase, which a server older than the column took. The external
Worker API cannot fence an old process, and a site migration runs on in its
container after its caller disappears. Do not clear it merely because it is old.

An authorized operator must:

1. Record the exact storefront, owner, phase, active release and deployed Worker
   version.
2. Stop/verify termination of the original request and its isolated deployment
   container; check Cloudflare deployment status and logs for pending uploads.
3. Reconcile the actual deployed version with the release pointer. A failed
   request alone is not evidence that Cloudflare rejected the upload.
4. Only after no old writer can resume, clear the lock with an owner-scoped CAS
   through `storefrontReleaseDal.releaseDeploymentLease`. Never clear all locks
   or remove an owner that changed during investigation.
5. Retry the existing authorized Publish/activation path with fresh OCC state.

There is no recovery endpoint and no new permission model.
Production investigation and mutation require explicit operator authorization.

## Legacy Page routing

New Page revisions capture `document.handle`; publication items retain their
route snapshot. Draft rename/deletion no longer controls an existing snapshot.
Legacy revisions may reuse an unambiguous publication snapshot, or the current
handle only when the draft and published revision are still identical.
If no historical route can be proved, publishing fails with
`CONTENT_PUBLICATION_PAGE_ROUTE_UNAVAILABLE`: review and explicitly republish
the Page. Do not backfill historical releases from a changed current handle.
Runtime never falls back to a mutable handle for legacy items without a route
snapshot. Such legacy releases need a verified historical snapshot migration;
this change does not fabricate one or run any migration.

## Starter update

Starter v14 updates untouched v13 `src/morph/content.ts` copies. Customer-edited
files are preserved. Existing immutable builds/releases do not change: inspect
the workspace upgrade and explicitly build/publish before using the new loader
on the public storefront.
