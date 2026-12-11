\set ON_ERROR_STOP on
BEGIN;
GRANT SELECT, INSERT ON public.report_reviews, public.operations_audit, public.quota_policies, public.dispute_responses TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON public.disputes, public.privacy_requests, public.member_preferences TO :"app_role";
GRANT SELECT, INSERT ON public.member_notices TO :"app_role";
GRANT UPDATE (read_at, email_sent_at, email_claimed_at) ON public.member_notices TO :"app_role";
GRANT INSERT, UPDATE ON public.report_contributions TO :"app_role";
GRANT INSERT ON public.checker_publications TO :"app_role";
GRANT UPDATE (disputed) ON public.checker_publications TO :"app_role";
GRANT EXECUTE ON FUNCTION public.schedule_draft_reminders(), public.expire_private_drafts() TO :"evidence_role";
GRANT SELECT, DELETE ON public.evidence_cleanup TO :"evidence_role";
COMMIT;
