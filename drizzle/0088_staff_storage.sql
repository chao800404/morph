CREATE TABLE `storefront_asset_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`upload_id` text NOT NULL,
	`generation` text NOT NULL,
	`bytes` integer NOT NULL,
	`digest` text NOT NULL,
	`mime` text NOT NULL,
	`state` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`deadline` integer,
	`lease` text,
	`failures` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "staff_asset_bytes" CHECK("storefront_asset_uploads"."bytes" BETWEEN 1 AND 50000000),
	CONSTRAINT "staff_asset_state" CHECK("storefront_asset_uploads"."state" IN ('reserved','ready','deleted','cleaning','purging','released','purged'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_asset_uploads_generation_unique` ON `storefront_asset_uploads` (`generation`);--> statement-breakpoint
CREATE UNIQUE INDEX `staff_assets_upload` ON `storefront_asset_uploads` (`storefront_id`,`owner_id`,`upload_id`);--> statement-breakpoint
CREATE INDEX `staff_assets_usage` ON `storefront_asset_uploads` (`storefront_id`,`state`,`bytes`);--> statement-breakpoint
CREATE INDEX `staff_assets_list` ON `storefront_asset_uploads` (`storefront_id`,`owner_id`,`state`,`id`);--> statement-breakpoint
CREATE INDEX `staff_assets_sweep` ON `storefront_asset_uploads` (`deadline`) WHERE "storefront_asset_uploads"."deadline" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `storefront_storage_limits` (
	`storefront_id` text PRIMARY KEY NOT NULL,
	`capacity` integer NOT NULL,
	`file_limit` integer NOT NULL,
	CONSTRAINT "staff_capacity" CHECK("storefront_storage_limits"."capacity" >= 0),
	CONSTRAINT "staff_file_limit" CHECK("storefront_storage_limits"."file_limit" BETWEEN 0 AND 50000000)
);
