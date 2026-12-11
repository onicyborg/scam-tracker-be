\set ON_ERROR_STOP on
BEGIN;
GRANT USAGE ON SCHEMA public TO :"app_role", :"evidence_role";
GRANT SELECT, INSERT, UPDATE ON public.reports, public.report_evidence TO :"app_role";
GRANT SELECT, INSERT ON public.report_submissions, public.report_events, public.report_outbox, public.evidence_redactions TO :"app_role";
GRANT SELECT ON public.report_contributions TO :"app_role";
GRANT INSERT ON public.checker_identifiers TO :"app_role";
GRANT UPDATE (state) ON public.checker_publications TO :"app_role";
GRANT SELECT (id, state) ON public.reports TO :"evidence_role";
GRANT SELECT ON public.report_evidence, public.evidence_redactions, public.report_outbox TO :"evidence_role";
GRANT UPDATE (state, reason, original_key, derivative_key) ON public.report_evidence TO :"evidence_role";
GRANT UPDATE (state, object_key) ON public.evidence_redactions TO :"evidence_role";
GRANT UPDATE (published_at) ON public.report_outbox TO :"evidence_role";
COMMIT;
