\set ON_ERROR_STOP on
BEGIN;
GRANT SELECT, INSERT, UPDATE ON public.investigation_cases TO :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.case_members TO :"app_role";
GRANT SELECT, INSERT ON public.canvas_snapshots TO :"app_role";
GRANT INSERT ON public.operations_audit TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON public.case_join_requests TO :"app_role";
GRANT SELECT, INSERT ON public.case_documents TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON public.case_merges TO :"app_role";
COMMIT;
