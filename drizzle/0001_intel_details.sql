ALTER TABLE "intel_items" ADD COLUMN "lat" double precision;--> statement-breakpoint
ALTER TABLE "intel_items" ADD COLUMN "lng" double precision;--> statement-breakpoint
ALTER TABLE "intel_items" ADD COLUMN "details" jsonb;--> statement-breakpoint
ALTER TABLE "intel_items" ADD CONSTRAINT "intel_point" CHECK (("intel_items"."lat" is null) = ("intel_items"."lng" is null) and ("intel_items"."lat" is null or ("intel_items"."lat" between -90 and 90 and "intel_items"."lng" between -180 and 180)));