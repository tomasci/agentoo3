CREATE TYPE "public"."prompt_delivery" AS ENUM('steering', 'delivered', 'unread');--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "delivery" "prompt_delivery";--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "steered_into_id" uuid;