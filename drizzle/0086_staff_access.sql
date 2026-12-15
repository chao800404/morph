-- Additive. Roll back the worker first. No existing tables are changed.
CREATE TABLE storefront_staff_access_exchanges (
  flow TEXT PRIMARY KEY NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  binder_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  storefront_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  return_path TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX staff_exchange_user ON storefront_staff_access_exchanges(user_id);
--> statement-breakpoint
CREATE INDEX staff_exchange_session ON storefront_staff_access_exchanges(session_id);
--> statement-breakpoint
CREATE INDEX staff_exchange_expiry ON storefront_staff_access_exchanges(expires_at);
--> statement-breakpoint
CREATE TABLE storefront_staff_access_grants (
  id TEXT PRIMARY KEY NOT NULL,
  flow TEXT NOT NULL UNIQUE REFERENCES storefront_staff_access_exchanges(flow) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX staff_grant_expiry ON storefront_staff_access_grants(expires_at);
