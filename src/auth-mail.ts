import { randomUUID } from 'node:crypto';
import type { AuthMail } from './auth';
import { renderEmail } from './email/templates';

export function resendAuthMail(apiKey: string, from: string, options: { replyTo?: string } = {}) {
  const sender = from.includes('<') ? from : `ScamTracker <${from}>`;
  return async (mail: AuthMail) => {
    const email = renderEmail(mail, { supportEmail: options.replyTo });
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        ...(mail.deliveryId ? { 'Idempotency-Key': mail.deliveryId } : {}),
      },
      body: JSON.stringify({
        from: sender,
        to: [mail.to],
        subject: email.subject,
        html: email.html,
        text: email.text,
        ...(options.replyTo ? { reply_to: options.replyTo } : {}),
        // A unique reference keeps Gmail from collapsing repeated account emails into one thread.
        headers: { 'X-Entity-Ref-ID': mail.deliveryId ?? randomUUID() },
        tags: [{ name: 'category', value: 'account_' + mail.kind }],
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Email delivery unavailable (HTTP ' + response.status + ')');
  };
}
