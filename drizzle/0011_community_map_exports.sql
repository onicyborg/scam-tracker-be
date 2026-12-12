CREATE TABLE "forum_flags" (
	"post_id" uuid NOT NULL,
	"reporter_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "forum_flags_post_id_reporter_id_pk" PRIMARY KEY("post_id","reporter_id")
);
--> statement-breakpoint
CREATE TABLE "forum_posts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"thread_id" uuid,
	"case_id" uuid,
	"author_id" uuid NOT NULL,
	"alias" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"public_version" integer,
	"hidden_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forum_revisions" (
	"post_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"quote_id" uuid,
	"state" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forum_revisions_post_id_version_pk" PRIMARY KEY("post_id","version"),
	CONSTRAINT "forum_revision_state" CHECK ("forum_revisions"."state" in ('VISIBLE','PENDING','REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "case_locations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"district" text,
	"precision" text NOT NULL,
	"source" text NOT NULL,
	"latitude" double precision,
	"longitude" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "case_location_precision" CHECK ("case_locations"."precision" in ('exact','estimated','unknown'))
);
--> statement-breakpoint
CREATE TABLE "map_incident_reports" (
	"report_id" uuid PRIMARY KEY NOT NULL,
	"incident_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "map_incidents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"district" text,
	"approved_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_exports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"version" integer NOT NULL,
	"format" text NOT NULL,
	"originals" boolean NOT NULL,
	"evidence_ids" jsonb NOT NULL,
	"output_evidence_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'QUEUED' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "case_export_format" CHECK ("case_exports"."format" in ('pdf','csv','xlsx','json')),
	CONSTRAINT "case_export_status" CHECK ("case_exports"."status" in ('QUEUED','RENDERING','READY','FAILED','REVOKED'))
);
--> statement-breakpoint
CREATE TABLE "original_export_acl" (
	"case_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "original_export_acl_case_id_user_id_pk" PRIMARY KEY("case_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "forum_flags" ADD CONSTRAINT "forum_flags_post_id_forum_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."forum_posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_posts" ADD CONSTRAINT "forum_posts_thread_id_forum_posts_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."forum_posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_posts" ADD CONSTRAINT "forum_posts_case_id_investigation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_revisions" ADD CONSTRAINT "forum_revisions_post_id_forum_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."forum_posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_revisions" ADD CONSTRAINT "forum_revisions_quote_id_forum_posts_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."forum_posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_locations" ADD CONSTRAINT "case_locations_case_id_investigation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_incident_reports" ADD CONSTRAINT "map_incident_reports_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_incident_reports" ADD CONSTRAINT "map_incident_reports_incident_id_map_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."map_incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_exports" ADD CONSTRAINT "case_exports_case_id_investigation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "original_export_acl" ADD CONSTRAINT "original_export_acl_case_id_investigation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "original_export_acl" ADD CONSTRAINT "original_export_acl_membership" FOREIGN KEY ("case_id","user_id") REFERENCES "public"."case_members"("case_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "forum_unresolved_flags" ON "forum_flags" USING btree ("post_id") WHERE "forum_flags"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "forum_scope_feed" ON "forum_posts" USING btree ("case_id","thread_id","id");--> statement-breakpoint
CREATE INDEX "forum_author_feed" ON "forum_posts" USING btree ("author_id","id");--> statement-breakpoint
CREATE INDEX "forum_pending" ON "forum_revisions" USING btree ("post_id") WHERE "forum_revisions"."state" = 'PENDING';--> statement-breakpoint
CREATE INDEX "case_locations_case" ON "case_locations" USING btree ("case_id","id");--> statement-breakpoint
CREATE INDEX "map_incident_reports_incident" ON "map_incident_reports" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "case_export_request" ON "case_exports" USING btree ("requester_id","request_key");--> statement-breakpoint
CREATE INDEX "case_export_requester" ON "case_exports" USING btree ("case_id","requester_id","id");--> statement-breakpoint
CREATE INDEX "case_export_dispatch" ON "case_exports" USING btree ("id") WHERE "case_exports"."status" = 'QUEUED' and "case_exports"."dispatched_at" is null;
--> statement-breakpoint
-- Backfill one incident per historically approved report. Only moderation may group them.
INSERT INTO map_incidents(id, approved_by)
SELECT DISTINCT ON (report_id) report_id, actor_id
FROM report_reviews WHERE decision = 'APPROVE'
ORDER BY report_id, created_at, id;
--> statement-breakpoint
INSERT INTO map_incident_reports(report_id, incident_id)
SELECT id, id FROM map_incidents;
