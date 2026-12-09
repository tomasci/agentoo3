CREATE TABLE "jira_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'cloud' NOT NULL,
	"base_url" text NOT NULL,
	"email" text NOT NULL,
	"api_token" text NOT NULL,
	"cloud_id" text,
	"use_gateway" boolean DEFAULT false NOT NULL,
	"account_id" text,
	"account_name" text,
	"last_verified_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_jira" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"connection_id" uuid,
	"project_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"default_jql" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_files" ADD COLUMN "origin" jsonb;--> statement-breakpoint
ALTER TABLE "session_files" ADD COLUMN "origin" jsonb;--> statement-breakpoint
ALTER TABLE "project_jira" ADD CONSTRAINT "project_jira_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_jira" ADD CONSTRAINT "project_jira_connection_id_jira_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."jira_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_jira_connection_idx" ON "project_jira" USING btree ("connection_id");