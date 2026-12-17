CREATE TABLE "attachment_scan_receipts" (
	"token_digest" varchar(64) PRIMARY KEY NOT NULL,
	"admin_id" bigint NOT NULL,
	"attachment_id" bigint,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attachment_writes" (
	"storage_key" varchar(512) PRIMARY KEY NOT NULL,
	"storage_origin" varchar(64) NOT NULL,
	"cleaning_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "private_attachment_keys" (
	"attachment_id" bigint PRIMARY KEY NOT NULL,
	"encryption_key" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "storage_origin" varchar(64);--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "purpose" varchar(16);--> statement-breakpoint
ALTER TABLE "attachment_scan_receipts" ADD CONSTRAINT "attachment_scan_receipts_admin_id_admins_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."admins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachment_scan_receipts" ADD CONSTRAINT "attachment_scan_receipts_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_attachment_keys" ADD CONSTRAINT "private_attachment_keys_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_scan_receipts_expiry_idx" ON "attachment_scan_receipts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "attachment_writes_expiry_idx" ON "attachment_writes" USING btree ("storage_origin","expires_at");