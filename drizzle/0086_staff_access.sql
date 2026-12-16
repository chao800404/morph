CREATE TABLE `storefront_staff_access_exchanges` (
	`flow` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`binder_hash` text NOT NULL,
	`session_id` text NOT NULL,
	`user_id` text NOT NULL,
	`domain_id` text NOT NULL,
	`storefront_id` text NOT NULL,
	`hostname` text NOT NULL,
	`return_path` text NOT NULL,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_staff_access_exchanges_code_hash_unique` ON `storefront_staff_access_exchanges` (`code_hash`);--> statement-breakpoint
CREATE INDEX `staff_exchange_user` ON `storefront_staff_access_exchanges` (`user_id`);--> statement-breakpoint
CREATE INDEX `staff_exchange_session` ON `storefront_staff_access_exchanges` (`session_id`);--> statement-breakpoint
CREATE INDEX `staff_exchange_expiry` ON `storefront_staff_access_exchanges` (`expires_at`);--> statement-breakpoint
CREATE TABLE `storefront_staff_access_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`flow` text NOT NULL,
	`token_hash` text NOT NULL,
	`session_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`flow`) REFERENCES `storefront_staff_access_exchanges`(`flow`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_staff_access_grants_flow_unique` ON `storefront_staff_access_grants` (`flow`);--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_staff_access_grants_token_hash_unique` ON `storefront_staff_access_grants` (`token_hash`);--> statement-breakpoint
CREATE INDEX `staff_grant_expiry` ON `storefront_staff_access_grants` (`expires_at`);