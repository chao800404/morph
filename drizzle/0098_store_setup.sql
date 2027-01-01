ALTER TABLE `stores` ADD `setup_stage` text DEFAULT 'done' NOT NULL;--> statement-breakpoint
ALTER TABLE `stores` ADD `site_source` text;--> statement-breakpoint
ALTER TABLE `stores` ADD `site_framework` text;--> statement-breakpoint
ALTER TABLE `stores` ADD `setup_skipped` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `stores` ADD `commerce_enabled` integer DEFAULT true NOT NULL;