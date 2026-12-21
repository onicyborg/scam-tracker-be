ALTER TABLE "source_cases" DROP CONSTRAINT "source_cases_source";--> statement-breakpoint
ALTER TABLE "source_targets" DROP CONSTRAINT "source_targets_kind";--> statement-breakpoint
ALTER TABLE "source_cases" ADD CONSTRAINT "source_cases_source" CHECK ("source_cases"."source" in ('FACEBOOK_GROUP','X','INSTAGRAM','TIKTOK','THREADS','WEB'));--> statement-breakpoint
ALTER TABLE "source_targets" ADD CONSTRAINT "source_targets_kind" CHECK ("source_targets"."kind" in ('BANK','WALLET','PHONE','QRIS'));