ALTER TABLE "product_events" ADD COLUMN "action_key" varchar(64);--> statement-breakpoint
ALTER TABLE "search_logs" ADD COLUMN "action_key" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX "product_events_action_key" ON "product_events" USING btree ("action_key") WHERE "product_events"."action_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "search_logs_action_key" ON "search_logs" USING btree ("action_key") WHERE "search_logs"."action_key" is not null;