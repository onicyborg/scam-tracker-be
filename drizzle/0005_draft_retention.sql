CREATE TABLE "evidence_cleanup" (
	"key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "member_notices" ADD COLUMN "email_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "member_notices" ADD COLUMN "email_claimed_at" timestamp with time zone;--> statement-breakpoint
CREATE FUNCTION public.schedule_draft_reminders(timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE inserted integer;
BEGIN
  WITH due AS (
    SELECT id, public_id, owner_id, expires_at
    FROM public.reports r
    WHERE state = 'DRAFT' AND first_submitted_at IS NULL AND legal_hold_at IS NULL
      AND remind_at <= $1 AND expires_at > $1
      AND NOT EXISTS (SELECT 1 FROM public.member_notices n WHERE n.dedupe = 'draft-expiring:' || r.id || ':' || extract(epoch from r.expires_at))
    ORDER BY expires_at, id LIMIT 30 FOR UPDATE SKIP LOCKED
  )
  INSERT INTO public.member_notices(id, owner_id, kind, resource, dedupe, deadline)
  SELECT uuidv7(), owner_id, 'DRAFT_EXPIRING', public_id, 'draft-expiring:' || id || ':' || extract(epoch from expires_at), expires_at
  FROM due ON CONFLICT (dedupe) DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.schedule_draft_reminders(timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.expire_private_drafts(timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE draft uuid; removed integer := 0;
BEGIN
  FOR draft IN
    SELECT id FROM public.reports r
    WHERE state = 'DRAFT' AND first_submitted_at IS NULL AND legal_hold_at IS NULL AND expires_at <= $1
      AND NOT EXISTS (SELECT 1 FROM public.report_evidence e WHERE e.report_id = r.id AND e.state = 'QUEUED')
    ORDER BY expires_at, id LIMIT 20 FOR UPDATE SKIP LOCKED
  LOOP
    INSERT INTO public.evidence_cleanup(key)
    SELECT keys.key FROM public.report_evidence e
    CROSS JOIN LATERAL unnest(ARRAY[e.quarantine_key, e.original_key, e.derivative_key]) keys(key)
    WHERE e.report_id = draft AND keys.key IS NOT NULL
    ON CONFLICT DO NOTHING;
    DELETE FROM public.report_outbox WHERE topic = 'EVIDENCE_SCAN'
      AND resource_id IN (SELECT id FROM public.report_evidence WHERE report_id = draft);
    DELETE FROM public.report_evidence WHERE report_id = draft;
    DELETE FROM public.reports WHERE id = draft;
    removed := removed + 1;
  END LOOP;
  RETURN removed;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.expire_private_drafts(timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.schedule_draft_reminders() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT public.schedule_draft_reminders(now());
$$;
--> statement-breakpoint
CREATE FUNCTION public.expire_private_drafts() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT public.expire_private_drafts(now());
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.schedule_draft_reminders(), public.expire_private_drafts() FROM PUBLIC;
