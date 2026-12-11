CREATE TYPE "public"."evidence_redaction_state" AS ENUM('QUEUED', 'READY', 'REJECTED', 'FAILED');--> statement-breakpoint
CREATE TABLE "evidence_redactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"evidence_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"rectangles" jsonb NOT NULL,
	"state" "evidence_redaction_state" DEFAULT 'QUEUED' NOT NULL,
	"object_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_redactions_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
ALTER TABLE "checker_publications" ADD COLUMN "report_id" uuid;--> statement-breakpoint
ALTER TABLE "evidence_redactions" ADD CONSTRAINT "evidence_redactions_evidence_id_report_evidence_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."report_evidence"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_redaction_evidence" ON "evidence_redactions" USING btree ("evidence_id");--> statement-breakpoint
ALTER TABLE "checker_publications" ADD CONSTRAINT "checker_publications_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checker_publication_report" ON "checker_publications" USING btree ("report_id");