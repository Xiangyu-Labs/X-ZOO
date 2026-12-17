CREATE TABLE "catalog_view_cursors" (
	"name" varchar(32) PRIMARY KEY NOT NULL,
	"through_id" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "groupbuy_view_receipts" (
	"batch_id" varchar(36) PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
