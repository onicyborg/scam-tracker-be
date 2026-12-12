import type { Pool } from 'pg';
import type { AuthMail, createAccountAuth } from '../auth';

export function startNoticeMail(pool: Pool, vault: Pool, identity: ReturnType<typeof createAccountAuth>['identity'],
  origin: string, sendEmail: (message: AuthMail) => Promise<void>, log: { error(message: string): void }) {
  let running: Promise<void> | undefined;
  async function deliver() {
    const result = await pool.query<{id: string; owner_id: string; kind: string; deadline: Date | null}>(`
      WITH next_notice AS (
        SELECT n.id FROM public.member_notices n
        LEFT JOIN public.member_preferences p ON p.owner_id=n.owner_id
        WHERE n.email_sent_at IS NULL AND (n.email_claimed_at IS NULL OR n.email_claimed_at < now()-interval '10 minutes')
          AND ((n.kind='DRAFT_EXPIRING' AND EXISTS (SELECT 1 FROM public.reports r WHERE r.public_id=n.resource
            AND r.state='DRAFT' AND r.expires_at=n.deadline AND r.expires_at>now() AND r.legal_hold_at IS NULL))
            OR (n.kind<>'DRAFT_EXPIRING' AND p.email))
        ORDER BY n.created_at LIMIT 10 FOR UPDATE OF n SKIP LOCKED
      )
      UPDATE public.member_notices n SET email_claimed_at=now()
      FROM next_notice WHERE next_notice.id=n.id
      RETURNING n.id,n.owner_id,n.kind,n.deadline
    `);
    for (const notice of result.rows) {
      const contact = await vault.query<{email: string; email_ciphertext: string}>(
        'select email,email_ciphertext from identity_vault.users where id=$1 and email_verified', [notice.owner_id]);
      const user = contact.rows[0];
      if (!user) continue;
      try {
        await sendEmail({
          to: identity.open('auth-email:' + user.email, user.email_ciphertext),
          kind: notice.kind === 'DRAFT_EXPIRING' ? 'draft-expiring' : 'notice',
          url: new URL('/masuk', origin).toString(), deliveryId: 'notice-' + notice.id,
          expiresOn: notice.deadline ? new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'long' }).format(notice.deadline) : undefined,
        });
        await pool.query('update public.member_notices set email_sent_at=now() where id=$1', [notice.id]);
      } catch { log.error('Notice email delivery pending'); }
    }
  }
  const timer = setInterval(() => {
    if (!running) running = deliver().catch(() => log.error('Notice dispatcher unavailable')).finally(() => { running = undefined; });
  }, 15_000);
  return async () => { clearInterval(timer); await running; };
}
