import type { Pool } from 'pg';

export async function operationsMetrics(pool: Pool) {
  const result = await pool.query<{ backlog: number; oldest: number; scanFailures: number }>(`
    select count(*)::int as backlog,
      greatest(0, coalesce(extract(epoch from (now() - min(queued.since))), 0))::double precision as oldest,
      (select count(*)::int from public.report_evidence where state = 'FAILED') as "scanFailures"
    from public.reports r
    cross join lateral (
      select coalesce(max(e.created_at), r.updated_at) as since from public.report_events e
      where e.report_id = r.id and e.action = 'SUBMITTED'
    ) queued
    where r.state = 'PENDING_REVIEW'
  `);
  const { backlog, oldest, scanFailures } = result.rows[0];
  return [
    'scamtracker_ready 1',
    'scamtracker_review_backlog ' + backlog,
    'scamtracker_review_oldest_seconds ' + oldest,
    'scamtracker_scan_failed ' + scanFailures,
    '',
  ].join('\n');
}
