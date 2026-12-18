CREATE TABLE "source_cases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"source_url" text NOT NULL,
	"posted_on" date NOT NULL,
	"modus" text NOT NULL,
	"note" text,
	"evidence_ids" uuid[] NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"hidden_reason" text,
	"created_by" uuid NOT NULL,
	"review_at" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_cases_source" CHECK ("source_cases"."source" in ('FACEBOOK_GROUP')),
	CONSTRAINT "source_cases_status_check" CHECK ("source_cases"."status" in ('ACTIVE','HIDDEN')),
	CONSTRAINT "source_cases_evidence" CHECK (cardinality("source_cases"."evidence_ids") between 1 and 6)
);
--> statement-breakpoint
CREATE TABLE "source_corrections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"reporter_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"resolution" text,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_corrections_status_check" CHECK ("source_corrections"."status" in ('OPEN','RESOLVED','DISMISSED'))
);
--> statement-breakpoint
CREATE TABLE "source_targets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"provider" text,
	"identifier" text NOT NULL,
	CONSTRAINT "source_targets_once" UNIQUE NULLS NOT DISTINCT("case_id","kind","provider","identifier"),
	CONSTRAINT "source_targets_kind" CHECK ("source_targets"."kind" in ('BANK','WALLET','PHONE'))
);
--> statement-breakpoint
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_purpose";--> statement-breakpoint
ALTER TABLE "source_corrections" ADD CONSTRAINT "source_corrections_case_id_source_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."source_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_targets" ADD CONSTRAINT "source_targets_case_id_source_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."source_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_cases_status" ON "source_cases" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "source_corrections_status" ON "source_corrections" USING btree ("status","id");--> statement-breakpoint
CREATE UNIQUE INDEX "source_corrections_open_once" ON "source_corrections" USING btree ("reporter_id","case_id") WHERE "source_corrections"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "source_targets_lookup" ON "source_targets" USING btree ("kind","provider","identifier");--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_purpose" CHECK ("attachments"."purpose" in ('EVIDENCE','CHAT','INTEL','SOURCE'));