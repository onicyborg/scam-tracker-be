CREATE TABLE "foundation_smoke_results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "foundation_smoke_runs" (
	"id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "foundation_smoke_results" ADD CONSTRAINT "foundation_smoke_results_run_id_foundation_smoke_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."foundation_smoke_runs"("id") ON DELETE no action ON UPDATE no action;