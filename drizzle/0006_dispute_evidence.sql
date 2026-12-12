ALTER TABLE "report_evidence" ADD COLUMN "dispute_id" uuid;--> statement-breakpoint
ALTER TABLE "report_evidence" ADD COLUMN "dispute_party" text;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "claimant_copy" uuid;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "reporter_copy" uuid;--> statement-breakpoint
CREATE INDEX "report_evidence_dispute" ON "report_evidence" USING btree ("dispute_id","dispute_party");--> statement-breakpoint
ALTER TABLE public.report_evidence ADD CONSTRAINT report_evidence_dispute_fk FOREIGN KEY (dispute_id) REFERENCES public.disputes(id);
--> statement-breakpoint
ALTER TABLE public.report_evidence ADD CONSTRAINT report_evidence_dispute_party_check CHECK (
  (dispute_id IS NULL AND dispute_party IS NULL) OR (dispute_id IS NOT NULL AND dispute_party IN ('CLAIMANT','REPORTER') AND dispute_party IS NOT NULL)
);
