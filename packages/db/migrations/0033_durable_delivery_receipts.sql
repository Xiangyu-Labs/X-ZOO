ALTER TYPE "public"."user_coupons_source_kind" ADD VALUE 'purchase';--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"key" varchar(128) PRIMARY KEY NOT NULL,
	"effect_id" bigint NOT NULL,
	"ticket" varchar(36) NOT NULL,
	"state" varchar(12) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_deliveries_state" CHECK ("notification_deliveries"."state" in ('sending','sent','uncertain'))
);
--> statement-breakpoint
ALTER TABLE "user_coupons" ADD COLUMN "source_order_item_id" bigint;--> statement-breakpoint
ALTER TABLE "user_coupons" ADD COLUMN "source_unit" integer;--> statement-breakpoint
ALTER TABLE "wechat_oa_menus" ADD COLUMN "publish_ticket" varchar(36);--> statement-breakpoint
ALTER TABLE "wechat_oa_menus" ADD COLUMN "publish_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_effect_id_effects_id_fk" FOREIGN KEY ("effect_id") REFERENCES "public"."effects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_deliveries_effect_idx" ON "notification_deliveries" USING btree ("effect_id");--> statement-breakpoint
ALTER TABLE "user_coupons" ADD CONSTRAINT "user_coupons_source_order_item_id_order_items_id_fk" FOREIGN KEY ("source_order_item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_coupons_purchase_unit_uq" ON "user_coupons" USING btree ("source_order_item_id","source_unit","template_id") WHERE source_order_item_id is not null;--> statement-breakpoint
ALTER TABLE "user_coupons" ADD CONSTRAINT "user_coupons_purchase_unit" CHECK (("user_coupons"."source_order_item_id" is null and "user_coupons"."source_unit" is null and "user_coupons"."source_kind"::text <> 'purchase') or ("user_coupons"."source_order_item_id" is not null and "user_coupons"."source_order_id" is not null and "user_coupons"."source_unit" is not null and "user_coupons"."source_unit" > 0 and "user_coupons"."source_kind"::text = 'purchase'));