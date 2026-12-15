-- Additive. Private files never enter the publicly served assets namespace.
CREATE TABLE storefront_storage_limits (
  storefront_id TEXT PRIMARY KEY NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity >= 0),
  file_limit INTEGER NOT NULL CHECK(file_limit BETWEEN 0 AND 50000000)
);
--> statement-breakpoint
CREATE TABLE storefront_asset_uploads (
  id TEXT PRIMARY KEY NOT NULL,
  storefront_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  generation TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 50000000),
  digest TEXT NOT NULL,
  mime TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','ready','deleted','cleaning','purging','released','purged')),
  version INTEGER NOT NULL DEFAULT 1,
  deadline INTEGER,
  lease TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  UNIQUE(storefront_id,owner_id,upload_id)
);
--> statement-breakpoint
CREATE INDEX staff_assets_usage ON storefront_asset_uploads(storefront_id,state,bytes);
--> statement-breakpoint
CREATE INDEX staff_assets_list ON storefront_asset_uploads(storefront_id,owner_id,state,id);
--> statement-breakpoint
CREATE INDEX staff_assets_sweep ON storefront_asset_uploads(deadline) WHERE deadline IS NOT NULL;
