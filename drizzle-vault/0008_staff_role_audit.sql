CREATE TABLE "identity_vault"."staff_role_audit" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"database_actor" text NOT NULL,
	"previous_role" text,
	"next_role" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
REVOKE ALL ON identity_vault.staff_role_audit FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION identity_vault.record_staff_role_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.user_id = NEW.user_id AND OLD.role = NEW.role THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.user_id <> NEW.user_id) THEN
    INSERT INTO identity_vault.staff_role_audit(user_id, database_actor, previous_role)
    VALUES (OLD.user_id, session_user, OLD.role);
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.user_id <> NEW.user_id) THEN
    INSERT INTO identity_vault.staff_role_audit(user_id, database_actor, next_role)
    VALUES (NEW.user_id, session_user, NEW.role);
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO identity_vault.staff_role_audit(user_id, database_actor, previous_role, next_role)
    VALUES (NEW.user_id, session_user, OLD.role, NEW.role);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION identity_vault.record_staff_role_change() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER record_staff_role_change
  AFTER INSERT OR UPDATE OR DELETE ON identity_vault.staff_roles
  FOR EACH ROW EXECUTE FUNCTION identity_vault.record_staff_role_change();
