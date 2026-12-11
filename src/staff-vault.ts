import { Router, json } from 'express';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { fromNodeHeaders } from 'better-auth/node';
import type { Pool } from 'pg';
import { v7 } from 'uuid';
import { z } from 'zod';
import { account, identityAudit, phones, staffRole, user } from './auth-schema';
import type { createAccountAuth } from './auth';
import { passwordHashing } from './password';

const input = z.object({
  purpose: z.enum(['PRIVACY_REQUEST', 'ACCOUNT_RECOVERY', 'AUTHORIZED_INVESTIGATION']),
  password: z.string().min(1).max(128),
  totp: z.string().regex(/^\d{6}$/),
}).strict();

export function staffVaultRoutes(origin: string, pool: Pool, auth: ReturnType<typeof createAccountAuth>) {
  const router = Router();
  const db = drizzle(pool);
  router.use(json({ limit: '8kb' }));
  router.post('/identity/:id/access', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.get('origin') !== origin) { res.status(403).json({ code: 'FORBIDDEN_ORIGIN' }); return; }
    const current = await auth.auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!current) { res.status(401).json({ code: 'AUTH_REQUIRED' }); return; }
    const actorId = current.user.id;
    const [role] = await db.select().from(staffRole).where(eq(staffRole.userId, actorId));
    if (role?.role !== 'SUPER_ADMIN' || !current.user.twoFactorEnabled || current.session.recoveryRequired) {
      res.status(403).json({ code: 'VAULT_FORBIDDEN' }); return;
    }
    const payload = input.safeParse(req.body);
    const target = z.uuid().safeParse(req.params.id);
    if (!payload.success || !target.success) { res.status(422).json({ code: 'INVALID_REQUEST' }); return; }
    const [credential] = await db.select({ hash: account.password }).from(account).where(and(
      eq(account.userId, actorId), eq(account.providerId, 'credential'),
    ));
    if (!credential?.hash || !await passwordHashing.verify({ hash: credential.hash, password: payload.data.password })) {
      res.status(403).json({ code: 'REAUTH_REQUIRED' }); return;
    }

    try {
      await auth.auth.api.verifyTOTP({
        headers: fromNodeHeaders(req.headers), body: { code: payload.data.totp },
      });
    } catch {
      res.status(403).json({ code: 'REAUTH_REQUIRED' }); return;
    }

    const identity = await db.transaction(async tx => {
      const [actor] = await tx.select({ enabled: user.twoFactorEnabled }).from(user).where(eq(user.id, actorId)).for('share');
      const [access] = await tx.select().from(staffRole).where(eq(staffRole.userId, actorId)).for('share');
      if (!actor?.enabled || access?.role !== 'SUPER_ADMIN') return undefined;
      const [record] = await tx.select().from(user).where(eq(user.id, target.data));
      if (!record) return null;
      const [contact] = await tx.select().from(phones).where(eq(phones.userId, target.data));
      const email = auth.identity.open('auth-email:' + record.email, record.emailCiphertext);
      const phone = contact ? auth.identity.open('verified-phone:' + target.data, contact.ciphertext) : null;
      await tx.insert(identityAudit).values({ id: v7(), actorId, targetId: target.data, purpose: payload.data.purpose, reauthAt: new Date() });
      return { email, phone };
    });
    if (identity === undefined) { res.status(403).json({ code: 'VAULT_FORBIDDEN' }); return; }
    if (identity === null) { res.status(404).json({ code: 'IDENTITY_NOT_FOUND' }); return; }
    res.json(identity);
  });
  router.use(((_error, _req, res, _next) => {
    void _next;
    res.status(503).json({ code: 'VAULT_UNAVAILABLE' });
  }) satisfies import('express').ErrorRequestHandler);
  return router;
}
