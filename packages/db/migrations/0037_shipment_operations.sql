ALTER TABLE "shipments" ADD COLUMN "operation_key" varchar(80);--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "operation_digest" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX "shipments_order_operation_uq" ON "shipments" USING btree ("order_id","operation_key");