ALTER TABLE "groupbuy_activities" ADD COLUMN "close_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "groupbuy_groups" ADD COLUMN "expire_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "presale_activities" ADD COLUMN "close_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "presale_activities" ADD COLUMN "open_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "presale_activities" ADD COLUMN "opened_event_at" timestamp with time zone;