CREATE TABLE "telegram_topics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" bigint NOT NULL,
	"message_thread_id" bigint NOT NULL,
	"session_id" uuid,
	"mode" text DEFAULT 'code' NOT NULL,
	"last_relayed_seq" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telegram_users" (
	"telegram_user_id" bigint PRIMARY KEY NOT NULL,
	"label" text,
	"default_mode" text DEFAULT 'code' NOT NULL,
	"display_name" text,
	"language_code" text,
	"unreachable_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_topics" ADD CONSTRAINT "telegram_topics_chat_id_telegram_users_telegram_user_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."telegram_users"("telegram_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_topics" ADD CONSTRAINT "telegram_topics_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_topics_chat_thread_key" ON "telegram_topics" USING btree ("chat_id","message_thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_topics_chat_session_key" ON "telegram_topics" USING btree ("chat_id","session_id");--> statement-breakpoint
CREATE INDEX "telegram_topics_session_idx" ON "telegram_topics" USING btree ("session_id");