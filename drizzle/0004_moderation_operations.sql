CREATE TABLE "dispute_responses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"dispute_id" uuid NOT NULL,
	"party" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "disputes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"report_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"claimant" uuid NOT NULL,
	"relationship" text NOT NULL,
	"reason" text NOT NULL,
	"state" text DEFAULT 'OPEN' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"claimant_summary" text,
	"reporter_summary" text,
	"reporter_deadline" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "disputes_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "member_notices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"resource" uuid NOT NULL,
	"dedupe" text NOT NULL,
	"deadline" timestamp with time zone,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_notices_dedupe_unique" UNIQUE("dedupe")
);
--> statement-breakpoint
CREATE TABLE "member_preferences" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"email" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operations_audit" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"subject" uuid NOT NULL,
	"reason" text NOT NULL,
	"request_id" uuid NOT NULL,
	"details" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "privacy_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"explanation" text NOT NULL,
	"state" text DEFAULT 'OPEN' NOT NULL,
	"response" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "privacy_requests_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "quota_policies" (
	"version" integer PRIMARY KEY NOT NULL,
	"policy" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "report_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"report_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"report_version" integer NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"checklist" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "checker_publications" ADD COLUMN "public_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "checker_publications" ADD COLUMN "source_group" varchar(100);--> statement-breakpoint
ALTER TABLE "checker_publications" ADD COLUMN "source_proof" varchar(64);--> statement-breakpoint
ALTER TABLE "dispute_responses" ADD CONSTRAINT "dispute_responses_dispute_id_disputes_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."disputes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_reviews" ADD CONSTRAINT "report_reviews_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dispute_responses_dispute" ON "dispute_responses" USING btree ("dispute_id","created_at");--> statement-breakpoint
CREATE INDEX "disputes_publication_state" ON "disputes" USING btree ("publication_id","state");--> statement-breakpoint
CREATE INDEX "disputes_report" ON "disputes" USING btree ("report_id");--> statement-breakpoint
CREATE UNIQUE INDEX "disputes_open_per_claimant" ON "disputes" USING btree ("publication_id","claimant") WHERE "disputes"."state" <> 'RESOLVED';--> statement-breakpoint
CREATE INDEX "member_notices_owner_created" ON "member_notices" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "operations_audit_created" ON "operations_audit" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "privacy_requests_owner" ON "privacy_requests" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "report_reviews_report" ON "report_reviews" USING btree ("report_id","created_at");--> statement-breakpoint
ALTER TABLE "checker_publications" ADD CONSTRAINT "checker_publications_public_id_unique" UNIQUE("public_id");