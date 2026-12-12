CREATE TABLE "case_merges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"first" uuid NOT NULL,
	"second" uuid NOT NULL,
	"proposer" uuid NOT NULL,
	"reason" text NOT NULL,
	"first_approved" boolean DEFAULT false NOT NULL,
	"second_approved" boolean DEFAULT false NOT NULL,
	"rejected" boolean DEFAULT false NOT NULL,
	"merged_id" uuid
);
--> statement-breakpoint
ALTER TABLE "case_merges" ADD CONSTRAINT "case_merges_first_investigation_cases_id_fk" FOREIGN KEY ("first") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_merges" ADD CONSTRAINT "case_merges_second_investigation_cases_id_fk" FOREIGN KEY ("second") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_merges" ADD CONSTRAINT "case_merges_merged_id_investigation_cases_id_fk" FOREIGN KEY ("merged_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "merge_first" ON "case_merges" USING btree ("first");--> statement-breakpoint
CREATE INDEX "merge_second" ON "case_merges" USING btree ("second");