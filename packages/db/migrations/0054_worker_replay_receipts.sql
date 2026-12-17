CREATE TABLE "image_backfills" (
	"run_id" varchar(64) PRIMARY KEY NOT NULL,
	"cursor" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "failed_jobs" ADD COLUMN "event_key" varchar(64);--> statement-breakpoint
ALTER TABLE "failed_jobs" ADD CONSTRAINT "failed_jobs_eventKey_unique" UNIQUE("event_key");