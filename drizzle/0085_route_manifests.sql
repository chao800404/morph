CREATE TABLE `storefront_theme_route_manifests` (
	`theme_id` text NOT NULL,
	`input_digest` text NOT NULL,
	`framework` text NOT NULL,
	`generator_version` text NOT NULL,
	`manifest_json` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`theme_id`, `input_digest`),
	FOREIGN KEY (`theme_id`) REFERENCES `storefront_themes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `storefront_theme_builds` ADD `route_manifest_json` text;--> statement-breakpoint
ALTER TABLE `storefront_theme_builds` ADD `route_manifest_digest` text;