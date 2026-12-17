ALTER TABLE "order_items" ADD COLUMN "refunded_shipped_quantity" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "refund_items" ADD COLUMN "unshipped_quantity" integer;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_refunded_shipped_bound" CHECK ("order_items"."refunded_shipped_quantity" between 0 and "order_items"."refunded_quantity");--> statement-breakpoint
ALTER TABLE "refund_items" ADD CONSTRAINT "refund_items_unshipped_bound" CHECK ("refund_items"."unshipped_quantity" between 0 and "refund_items"."quantity");