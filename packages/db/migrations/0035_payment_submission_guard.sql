ALTER TYPE "public"."capital_flows_kind" ADD VALUE 'exception_payment' BEFORE 'exception_refund';--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "refund_review_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "submission_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "sending_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "submission_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "sending_until" timestamp with time zone;