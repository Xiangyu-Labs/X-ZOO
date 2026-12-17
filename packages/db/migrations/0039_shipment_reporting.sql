ALTER TABLE "shipments" ADD COLUMN "report_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "reported_version" integer;