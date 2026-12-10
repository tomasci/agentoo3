CREATE TABLE "jira_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"turn_id" uuid,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"request" jsonb NOT NULL,
	"result" jsonb,
	"context" jsonb,
	"error" text,
	"sent_by" text,
	"news_for_agent" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "project_jira" ADD COLUMN "agent_changes" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "project_jira" ADD COLUMN "agent_instructions" text;--> statement-breakpoint
ALTER TABLE "jira_actions" ADD CONSTRAINT "jira_actions_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jira_actions_session_idx" ON "jira_actions" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE INDEX "jira_actions_news_idx" ON "jira_actions" USING btree ("session_id") WHERE "jira_actions"."news_for_agent";