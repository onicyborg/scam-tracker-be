import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { user } from './auth-schema';

export function createPublicProfile(pool: Pool): RequestHandler {
  const db = drizzle(pool);
  return async (req, res) => {
    const id = z.uuidv4().safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ code: 'PROFILE_NOT_FOUND' });
      return;
    }
    try {
      const [profile] = await db.select({ id: user.publicId, alias: user.name }).from(user)
        .where(and(eq(user.publicId, id.data), eq(user.emailVerified, true)));
      if (!profile) {
        res.status(404).json({ code: 'PROFILE_NOT_FOUND' });
        return;
      }
      res.json(profile);
    } catch {
      res.status(503).json({ code: 'PROFILE_UNAVAILABLE' });
    }
  };
}
