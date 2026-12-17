ALTER TABLE "refunds" DROP CONSTRAINT "refunds_return_express_company_id_express_companies_id_fk";
--> statement-breakpoint
DROP INDEX "refunds_open_idx";--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_return_express_company_id_express_companies_id_fk" FOREIGN KEY ("return_express_company_id") REFERENCES "public"."express_companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_coupons_source_order_idx" ON "user_coupons" USING btree ("source_order_id","user_id") WHERE source_order_id is not null;--> statement-breakpoint
CREATE INDEX "refunds_carrier_idx" ON "refunds" USING btree ("return_express_company_id") WHERE return_express_company_id is not null;--> statement-breakpoint
CREATE INDEX "refunds_open_idx" ON "refunds" USING btree ("order_id") WHERE status in ('applied','approved','processing','unknown','failed');
--> statement-breakpoint
-- Historical 0014 reopened a failed refund-only row, not its unit count.
-- Never infer a refund or change money. A conflict must fail preflight; the
-- migration is additionally restricted to a single, fully evidenced hold.
UPDATE order_items AS i SET refunded_quantity=ri.quantity
FROM refund_items ri JOIN refunds r ON r.id=ri.refund_id JOIN orders o ON o.id=r.order_id
WHERE ri.order_item_id=i.id AND o.id=i.order_id
  AND r.kind='refund_only' AND r.status='failed' AND ri.is_open
  AND i.refunded_quantity=0 AND i.shipped_quantity=0 AND i.refunded_amount=0
  AND o.refunded_amount=0 AND o.paid_amount>=r.amount AND ri.quantity<=i.quantity
  AND ri.unshipped_quantity IS NULL AND r.deleted_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM refund_items other JOIN refunds t ON t.id=other.refund_id
    WHERE other.order_item_id=i.id AND other.id<>ri.id
      AND t.status IN ('applied','approved','processing','unknown','failed','succeeded'));
