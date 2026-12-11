\set ON_ERROR_STOP on
BEGIN;
REVOKE ALL ON SCHEMA identity_vault FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_vault TO :"vault_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  identity_vault.users,
  identity_vault.accounts,
  identity_vault.sessions,
  identity_vault.verifications,
  identity_vault.verified_phones,
  identity_vault.phone_challenges,
  identity_vault.email_changes,
  identity_vault.email_change_notices,
  identity_vault.two_factors
TO :"vault_role";
GRANT SELECT ON identity_vault.staff_roles TO :"vault_role";
GRANT INSERT ON identity_vault.identity_access_logs TO :"vault_role";
COMMIT;
