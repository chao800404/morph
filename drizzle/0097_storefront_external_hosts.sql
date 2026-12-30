CREATE TABLE `storefront_external_host_audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`origin` text NOT NULL,
	`action` text NOT NULL,
	`secret_names` text DEFAULT '[]' NOT NULL,
	`version` integer NOT NULL,
	`actor_id` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `storefront_external_host_audit_events_host` ON `storefront_external_host_audit_events` (`storefront_id`,`origin`);--> statement-breakpoint
CREATE TABLE `storefront_external_hosts` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`origin` text NOT NULL,
	`status` text NOT NULL,
	`secret_names` text DEFAULT '[]' NOT NULL,
	`version` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`storefront_id`) REFERENCES `storefronts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_external_hosts_origin_unique` ON `storefront_external_hosts` (`storefront_id`,`origin`);--> statement-breakpoint
ALTER TABLE `storefront_secrets` ADD `preview_readable` integer DEFAULT false NOT NULL;