ALTER TABLE "reports" ADD COLUMN "kind" text DEFAULT 'REPORT' NOT NULL;--> statement-breakpoint
ALTER TABLE "source_cases" ADD COLUMN "report_id" uuid;--> statement-breakpoint
ALTER TABLE "source_cases" ADD CONSTRAINT "source_cases_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_cases" ADD CONSTRAINT "source_cases_report_id_unique" UNIQUE("report_id");--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_kind" CHECK ("reports"."kind" in ('REPORT','PUBLIC_SOURCE'));--> statement-breakpoint
-- Backfill: give every existing public-source case its room (a PUBLIC_SOURCE report row) with the case as the
-- canvas root and each recorded number as an approved child, the same shape sources.create() writes.
DO $$
DECLARE
  c record; t record; room uuid; root uuid; new_code text; author uuid := '00000000-0000-4000-8000-000000000001';
  alphabet text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
BEGIN
  FOR c IN SELECT * FROM source_cases WHERE report_id IS NULL ORDER BY id LOOP
    LOOP
      new_code := 'ST' || (SELECT string_agg(substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1), '') FROM generate_series(1, 6));
      EXIT WHEN NOT EXISTS (SELECT 1 FROM reports WHERE reports.code = new_code);
    END LOOP;
    room := (SELECT (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-' || substr('89ab', 1 + floor(random() * 4)::int, 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12))::uuid
      FROM (SELECT lpad(to_hex(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint), 12, '0') || md5(random()::text || clock_timestamp()::text) AS h) x);
    INSERT INTO reports (id, code, author_id, title, category, story, status, kind, agreement_version, agreed_at, idempotency_key, hidden_reason, created_at, updated_at)
      VALUES (room, new_code, author, c.modus, 'LAINNYA', c.modus, CASE WHEN c.status = 'ACTIVE' THEN 'PUBLISHED' ELSE 'HIDDEN' END, 'PUBLIC_SOURCE',
        'PUBLIC_SOURCE', c.created_at, c.id, c.hidden_reason, c.created_at, now());
    PERFORM pg_sleep(0.002);
    root := (SELECT (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-' || substr('89ab', 1 + floor(random() * 4)::int, 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12))::uuid
      FROM (SELECT lpad(to_hex(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint), 12, '0') || md5(random()::text || clock_timestamp()::text) AS h) x);
    INSERT INTO intel_items (id, report_id, parent_id, kind, label, status, author_id, decided_by, decided_at, created_at)
      VALUES (root, room, NULL, 'REPORT', c.modus, 'APPROVED', author, author, c.created_at, c.created_at);
    FOR t IN SELECT * FROM source_targets WHERE case_id = c.id ORDER BY id LOOP
      PERFORM pg_sleep(0.002);
      INSERT INTO intel_items (id, report_id, parent_id, kind, label, provider, identifier, relation, status, author_id, decided_by, decided_at, created_at)
        SELECT (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-7' || substr(h, 14, 3) || '-' || substr('89ab', 1 + floor(random() * 4)::int, 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12))::uuid,
          room, root, t.kind, t.identifier, t.provider, t.identifier, 'Tujuan pembayaran atau kontak yang disebut di unggahan', 'APPROVED', author, author, c.created_at, c.created_at
        FROM (SELECT lpad(to_hex(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint), 12, '0') || md5(random()::text || clock_timestamp()::text) AS h) x;
    END LOOP;
    UPDATE source_cases SET report_id = room WHERE id = c.id;
    PERFORM pg_sleep(0.002);
  END LOOP;
END $$;
