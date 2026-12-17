CREATE TABLE "coupon_grant_receipts" (
	"operation_id" varchar(36) PRIMARY KEY NOT NULL,
	"template_id" integer NOT NULL,
	"admin_id" integer,
	"fingerprint" varchar(64) NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
