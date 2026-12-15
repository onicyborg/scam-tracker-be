-- Grants for separate runtime roles after `pnpm db:reset`.
-- psql "$MIGRATION_DATABASE_URL" -v app_role=scamtracker_dev_app -v vault_role=scamtracker_dev_vault -f deploy/grants.sql
\set ON_ERROR_STOP on
BEGIN;
GRANT USAGE ON SCHEMA public TO :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_role";
REVOKE DELETE ON public.audit_events FROM :"app_role";
REVOKE UPDATE ON public.audit_events FROM :"app_role";

REVOKE ALL ON SCHEMA identity_vault FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_vault TO :"vault_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  identity_vault.users, identity_vault.accounts, identity_vault.sessions, identity_vault.verifications,
  identity_vault.verified_phones, identity_vault.phone_challenges, identity_vault.email_changes,
  identity_vault.email_change_notices, identity_vault.two_factors, identity_vault.profiles
TO :"vault_role";
-- Super Admins manage roles from the app; the staff_role_audit trigger still records every change.
GRANT SELECT, INSERT, UPDATE, DELETE ON identity_vault.staff_roles TO :"vault_role";
GRANT INSERT ON identity_vault.identity_access_logs TO :"vault_role";
COMMIT;
