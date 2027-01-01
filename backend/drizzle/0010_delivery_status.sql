ALTER TABLE `scheduled_messages` ADD `wa_message_id` text;--> statement-breakpoint
ALTER TABLE `scheduled_messages` ADD `retry_at` integer;--> statement-breakpoint
ALTER TABLE `scheduled_messages` ADD `changed_at` integer;--> statement-breakpoint
ALTER TABLE `sent_messages` ADD `due_at` integer;--> statement-breakpoint
ALTER TABLE `sent_messages` ADD `wa_message_id` text;--> statement-breakpoint
ALTER TABLE `sent_messages` ADD `delivery_status` text;--> statement-breakpoint
ALTER TABLE `sent_messages` ADD `delivery_at` integer;--> statement-breakpoint
ALTER TABLE `sent_messages` ADD `repeats` integer;--> statement-breakpoint
ALTER TABLE `sent_messages` ADD `repeated_at` integer;--> statement-breakpoint
CREATE INDEX `sent_messages_wa_message_idx` ON `sent_messages` (`user_id`,`wa_message_id`);