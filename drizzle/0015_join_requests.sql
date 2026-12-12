CREATE TABLE "case_join_requests" (
	"case_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"public_user_id" uuid NOT NULL,
	"alias" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "case_join_requests_case_id_user_id_pk" PRIMARY KEY("case_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "case_join_requests" ADD CONSTRAINT "case_join_requests_case_id_investigation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."investigation_cases"("id") ON DELETE no action ON UPDATE no action;