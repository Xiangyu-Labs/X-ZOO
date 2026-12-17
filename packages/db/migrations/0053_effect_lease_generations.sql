ALTER TABLE "effects" ADD COLUMN "lease_token" varchar(36);--> statement-breakpoint
ALTER TABLE "effects" ADD COLUMN "lease_losses" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "effects" ADD COLUMN "attempt_limit" integer;--> statement-breakpoint
ALTER TABLE "effects" ADD COLUMN "external_started_at" timestamp with time zone;