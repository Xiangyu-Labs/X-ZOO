CREATE TABLE "wechat_oa_delivery_receipts" (
	"event_hash" varchar(64) PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "wechat_oa_delivery_expiry_idx" ON "wechat_oa_delivery_receipts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "wechat_qrcode_scans_window_idx" ON "wechat_qrcode_scans" USING btree ("qrcode_id","openid","created_at");