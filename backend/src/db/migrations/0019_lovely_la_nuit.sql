ALTER TABLE "telegram_users" ADD COLUMN "auto_link" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "telegram_users" ADD COLUMN "auto_link_automations" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "telegram_users" ADD COLUMN "auto_link_since" timestamp with time zone;