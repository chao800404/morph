CREATE TABLE `storefront_collection_item_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`version` integer NOT NULL,
	`slug` text NOT NULL,
	`data` text NOT NULL,
	`removed` integer DEFAULT false NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`published_at` text,
	FOREIGN KEY (`item_id`) REFERENCES `storefront_collection_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_collection_item_revisions_item_version_unique` ON `storefront_collection_item_revisions` (`item_id`,`version`);--> statement-breakpoint
CREATE TABLE `storefront_collection_items` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`collection_id` text NOT NULL,
	`slug` text NOT NULL,
	`slug_key` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`draft_revision_id` text,
	`published_revision_id` text,
	`created_by` text NOT NULL,
	`metadata` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`storefront_id`) REFERENCES `storefronts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`collection_id`) REFERENCES `storefront_collections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_collection_items_active_slug_key_unique` ON `storefront_collection_items` (`collection_id`,`slug_key`) WHERE "storefront_collection_items"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `storefront_collection_items_collection_status_idx` ON `storefront_collection_items` (`collection_id`,`status`,`deleted_at`);--> statement-breakpoint
CREATE TABLE `storefront_collections` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`key` text NOT NULL,
	`accepted_schema` text NOT NULL,
	`accepted_source_generation` integer NOT NULL,
	`schema_generation` integer DEFAULT 1 NOT NULL,
	`metadata` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`storefront_id`) REFERENCES `storefronts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_collections_active_key_unique` ON `storefront_collections` (`storefront_id`,`key`) WHERE "storefront_collections"."deleted_at" IS NULL;