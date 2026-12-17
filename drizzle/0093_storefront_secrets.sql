CREATE TABLE `storefront_secret_audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`environment` text NOT NULL,
	`name` text NOT NULL,
	`action` text NOT NULL,
	`value_version` integer NOT NULL,
	`actor_id` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `storefront_secret_audit_events_secret` ON `storefront_secret_audit_events` (`storefront_id`,`environment`,`name`);--> statement-breakpoint
CREATE TABLE `storefront_secrets` (
	`id` text PRIMARY KEY NOT NULL,
	`storefront_id` text NOT NULL,
	`environment` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`ciphertext` text,
	`iv` text,
	`key_version` integer,
	`value_version` integer NOT NULL,
	`last4` text,
	`updated_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`storefront_id`) REFERENCES `storefronts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storefront_secrets_name_unique` ON `storefront_secrets` (`storefront_id`,`environment`,`name`);