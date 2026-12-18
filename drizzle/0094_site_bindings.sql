CREATE TABLE `storefront_site_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`environment` text NOT NULL,
	`binding_name` text NOT NULL,
	`type` text NOT NULL,
	`resource_id` text NOT NULL,
	`resource_name` text,
	`created_by_morph` integer NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`storefront_id`) REFERENCES `storefronts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_site_bindings_binding_unique` ON `storefront_site_bindings` (`storefront_id`,`environment`,`binding_name`) WHERE "storefront_site_bindings"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_site_bindings_resource_unique` ON `storefront_site_bindings` (`type`,`resource_id`) WHERE "storefront_site_bindings"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `storefront_site_bindings_storefront_idx` ON `storefront_site_bindings` (`storefront_id`,`environment`,`deleted_at`);--> statement-breakpoint
CREATE TABLE `storefront_site_migration_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`environment` text NOT NULL,
	`release_id` text NOT NULL,
	`theme_build_id` text NOT NULL,
	`binding_name` text NOT NULL,
	`database_id` text NOT NULL,
	`status` text NOT NULL,
	`files` text NOT NULL,
	`bookmark` text NOT NULL,
	`destructive_confirmed_by` text,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`storefront_id`) REFERENCES `storefronts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `storefront_site_migration_runs_database_idx` ON `storefront_site_migration_runs` (`storefront_id`,`environment`,`database_id`);