CREATE OR REPLACE FUNCTION public.expire_private_drafts(timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE draft uuid; removed integer := 0;
BEGIN
  FOR draft IN
    SELECT id FROM public.reports r
    WHERE state = 'DRAFT' AND first_submitted_at IS NULL AND legal_hold_at IS NULL AND expires_at <= $1
      AND NOT EXISTS (SELECT 1 FROM public.report_evidence e WHERE e.report_id = r.id AND (e.state = 'QUEUED' OR (e.state = 'AWAITING_UPLOAD' AND e.expires_at > $1)))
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
