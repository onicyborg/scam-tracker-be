ALTER TABLE "case_locations" ADD COLUMN "event_id" uuid;--> statement-breakpoint
ALTER TABLE "case_locations" ADD COLUMN "snapshot_version" integer;--> statement-breakpoint
UPDATE case_locations location
SET snapshot_version = cases.version
FROM investigation_cases cases WHERE cases.id = location.case_id;--> statement-breakpoint
ALTER TABLE "case_locations" ALTER COLUMN "snapshot_version" SET NOT NULL;
