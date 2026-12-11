CREATE TYPE "public"."report_evidence_status" AS ENUM('AWAITING_UPLOAD', 'QUEUED', 'CLEAN', 'REJECTED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."report_status" AS ENUM('DRAFT', 'PENDING_REVIEW', 'NEEDS_EVIDENCE', 'APPROVED', 'REJECTED', 'RETRACTED');--> statement-breakpoint
CREATE TABLE "report_contributions" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"suspended_until" timestamp with time zone,
	"override_limit" integer,
	"override_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "report_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"report_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"version" integer NOT NULL,
	"details" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "report_evidence" (
	"id" uuid PRIMARY KEY NOT NULL,
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"report_id" uuid NOT NULL,
	"mime" text NOT NULL,
	"size" integer NOT NULL,
	"state" "report_evidence_status" DEFAULT 'AWAITING_UPLOAD' NOT NULL,
	"quarantine_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone,
	"sha256" text,
	"original_key" text,
	"derivative_key" text,
	"reason" text,
	CONSTRAINT "report_evidence_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "report_evidence_quarantine_key_unique" UNIQUE("quarantine_key")
);
--> statement-breakpoint
CREATE TABLE "report_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "report_submissions" (
	"owner_id" uuid NOT NULL,
	"key" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"result" jsonb NOT NULL,
	"day" text NOT NULL,
	"agreement_version" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "report_submissions_owner_id_key_pk" PRIMARY KEY("owner_id","key")
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"state" "report_status" DEFAULT 'DRAFT' NOT NULL,
	"fields" jsonb NOT NULL,
	"target_digest" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"remind_at" timestamp with time zone,
	"legal_hold_at" timestamp with time zone,
	"first_submitted_at" timestamp with time zone,
	CONSTRAINT "reports_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
ALTER TABLE "report_events" ADD CONSTRAINT "report_events_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_evidence" ADD CONSTRAINT "report_evidence_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "report_events_history" ON "report_events" USING btree ("report_id","created_at");--> statement-breakpoint
CREATE INDEX "report_evidence_report" ON "report_evidence" USING btree ("report_id");--> statement-breakpoint
CREATE UNIQUE INDEX "report_outbox_event" ON "report_outbox" USING btree ("topic","resource_id","version");--> statement-breakpoint
CREATE INDEX "report_outbox_pending" ON "report_outbox" USING btree ("created_at") WHERE "report_outbox"."published_at" IS NULL;--> statement-breakpoint
CREATE INDEX "report_quota_day" ON "report_submissions" USING btree ("owner_id","day");--> statement-breakpoint
CREATE INDEX "report_owner_updated" ON "reports" USING btree ("owner_id","updated_at");--> statement-breakpoint
CREATE INDEX "report_draft_expiry" ON "reports" USING btree ("expires_at") WHERE "reports"."state" = 'DRAFT';