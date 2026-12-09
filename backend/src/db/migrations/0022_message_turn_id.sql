ALTER TABLE "messages" ADD COLUMN "turn_id" uuid;--> statement-breakpoint
CREATE INDEX "messages_prompt_seq_idx" ON "messages" USING btree ("session_id","seq") WHERE "messages"."type" = 'prompt';