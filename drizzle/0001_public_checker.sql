CREATE TYPE "public"."checker_assessment" AS ENUM('REPORTED', 'CORROBORATED', 'OFFICIAL_CONFIRMATION');--> statement-breakpoint
CREATE TYPE "public"."checker_identifier_type" AS ENUM('BANK', 'WALLET', 'QRIS');--> statement-breakpoint
CREATE TYPE "public"."checker_publication_state" AS ENUM('DRAFT', 'PENDING', 'APPROVED', 'RESTRICTED', 'WITHDRAWN');--> statement-breakpoint
CREATE TABLE "checker_identifiers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" "checker_identifier_type" NOT NULL,
	"namespace" varchar(64) NOT NULL,
	"digest" varchar(64) NOT NULL,
	"key_version" smallint DEFAULT 1 NOT NULL,
	"conflicted" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checker_publications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"identifier_id" uuid NOT NULL,
	"state" "checker_publication_state" DEFAULT 'DRAFT' NOT NULL,
	"assessment" "checker_assessment" DEFAULT 'REPORTED' NOT NULL,
	"summary" varchar(1000),
	"reviewed_at" timestamp with time zone,
	"disputed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "checker_approved_publication_content" CHECK ("checker_publications"."state" <> 'APPROVED' OR ("checker_publications"."summary" IS NOT NULL AND length(trim("checker_publications"."summary")) > 0 AND "checker_publications"."reviewed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "checker_publications" ADD CONSTRAINT "checker_publications_identifier_id_checker_identifiers_id_fk" FOREIGN KEY ("identifier_id") REFERENCES "public"."checker_identifiers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checker_identifier_exact_idx" ON "checker_identifiers" USING btree ("type","namespace","key_version","digest");--> statement-breakpoint
CREATE INDEX "checker_approved_publication_idx" ON "checker_publications" USING btree ("identifier_id","reviewed_at") WHERE "checker_publications"."state" = 'APPROVED';