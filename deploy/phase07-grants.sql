\set ON_ERROR_STOP on
BEGIN;
GRANT SELECT, INSERT, UPDATE ON public.forum_posts, public.forum_revisions, public.forum_flags TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON public.map_incidents, public.map_incident_reports TO :"app_role";
GRANT SELECT, INSERT ON public.case_locations TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON public.case_exports TO :"app_role";
GRANT SELECT, INSERT, DELETE ON public.original_export_acl TO :"app_role";
COMMIT;
