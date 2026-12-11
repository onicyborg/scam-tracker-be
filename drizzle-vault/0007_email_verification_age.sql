ALTER TABLE "identity_vault"."users" ADD COLUMN "email_verified_at" timestamp with time zone;
--> statement-breakpoint
UPDATE identity_vault.users SET email_verified_at = now() WHERE email_verified;
--> statement-breakpoint
CREATE FUNCTION identity_vault.record_verified_email_time() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT NEW.email_verified THEN
    NEW.email_verified_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.email_verified_at := now();
  ELSIF NOT OLD.email_verified OR OLD.email IS DISTINCT FROM NEW.email OR OLD.email_verified_at IS NULL THEN
    NEW.email_verified_at := now();
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER record_verified_email_time
  BEFORE INSERT OR UPDATE OF email, email_verified ON identity_vault.users
  FOR EACH ROW EXECUTE FUNCTION identity_vault.record_verified_email_time();
