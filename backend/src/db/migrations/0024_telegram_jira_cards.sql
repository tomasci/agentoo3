CREATE TABLE "telegram_jira_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"topic_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"turn_id" uuid NOT NULL,
	"message_id" integer NOT NULL,
	"shown" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_jira_cards" ADD CONSTRAINT "telegram_jira_cards_topic_id_telegram_topics_id_fk" FOREIGN KEY ("topic_id") REFERENCES "public"."telegram_topics"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_jira_cards" ADD CONSTRAINT "telegram_jira_cards_action_id_jira_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."jira_actions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_jira_cards_topic_action_key" ON "telegram_jira_cards" USING btree ("topic_id","action_id");--> statement-breakpoint
CREATE INDEX "telegram_jira_cards_action_idx" ON "telegram_jira_cards" USING btree ("action_id");