CREATE TABLE "case_documents" (
	"case_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"canvas_version" integer NOT NULL,
	"author_id" uuid NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "case_documents_case_id_version_pk" PRIMARY KEY("case_id","version")
);
--> statement-breakpoint
ALTER TABLE "case_documents" ADD CONSTRAINT "case_documents_case_id_investigation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;