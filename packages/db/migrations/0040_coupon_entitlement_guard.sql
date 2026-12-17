ALTER TABLE "coupon_templates" ADD COLUMN "supply_debt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_coupons" ADD COLUMN "revoke_on_release" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_coupons" ADD COLUMN "purchase_scope" jsonb;--> statement-breakpoint
ALTER TABLE "coupon_templates" ADD CONSTRAINT "coupon_templates_debt" CHECK ("coupon_templates"."supply_debt" >= 0 and ("coupon_templates"."supply_debt" = 0 or "coupon_templates"."remaining_count" = 0));--> statement-breakpoint
ALTER TABLE "coupon_templates" ADD CONSTRAINT "coupon_templates_claim_order" CHECK ("coupon_templates"."claim_to" > "coupon_templates"."claim_from") NOT VALID;--> statement-breakpoint
ALTER TABLE "coupon_templates" ADD CONSTRAINT "coupon_templates_valid_order" CHECK ("coupon_templates"."valid_to" > "coupon_templates"."valid_from") NOT VALID;