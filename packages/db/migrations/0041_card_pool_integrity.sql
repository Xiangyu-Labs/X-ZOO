-- Fail before unique-index construction could include a duplicate serial in
-- migration output. Resolve collisions with the issuer; do not remove history.
DO $$ BEGIN
  LOCK TABLE product_virtual_cards IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM product_virtual_cards GROUP BY sku_id,btrim(card_no) HAVING count(*) > 1)
  THEN RAISE EXCEPTION 'card pool contains duplicate serials; reconcile before retrying'; END IF;
CREATE UNIQUE INDEX "product_virtual_cards_serial_uq" ON "product_virtual_cards" USING btree ("sku_id",btrim("card_no"));
END $$;--> statement-breakpoint
ALTER TABLE "product_virtual_cards" DROP CONSTRAINT "product_virtual_cards_product_id_products_id_fk";
--> statement-breakpoint
ALTER TABLE "product_virtual_cards" DROP CONSTRAINT "product_virtual_cards_sku_id_product_skus_id_fk";
--> statement-breakpoint
ALTER TABLE "product_virtual_cards" ADD CONSTRAINT "product_virtual_cards_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_virtual_cards" ADD CONSTRAINT "product_virtual_cards_sku_id_product_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "public"."product_skus"("id") ON DELETE restrict ON UPDATE no action;
