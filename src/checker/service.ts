import { createHmac } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { CheckerResult, PaymentType } from '../../contracts/checker-v1';
import { checkerIdentifiers, checkerPublications } from '../schema';

export interface Checker {
  reserve(peer: string): Promise<number>;
  lookup(type: PaymentType, namespace: string, value: string): Promise<CheckerResult>;
}

export function identifierDigest(key: Buffer, type: PaymentType, namespace: string, value: string) {
  return createHmac('sha256', key).update('scamtracker:checker:v1\0' + type + '\0' + namespace + '\0' + value).digest('hex');
}

const reserveWindow = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
if count <= tonumber(ARGV[1]) then return 0 end
return math.max(1, redis.call('TTL', KEYS[1]))
`;

export function createChecker(pool: Pool, redis: Redis, key: Buffer, requestsPerMinute = 60): Checker {
  const db = drizzle(pool);
  return {
    async reserve(peer) {
      const digest = createHmac('sha256', key).update('scamtracker:checker:peer\0' + peer).digest('hex');
      const retryAfter = await redis.eval(reserveWindow, 1, 'checker:v1:' + digest, requestsPerMinute);
      if (typeof retryAfter !== 'number') throw new Error('Invalid quota response');
      return retryAfter;
    },
    async lookup(type, namespace, value) {
      const [match] = await db.select({
        conflicted: checkerIdentifiers.conflicted,
        assessment: checkerPublications.assessment,
        summary: checkerPublications.summary,
        reviewedAt: checkerPublications.reviewedAt,
        count: sql<number>`count(${checkerPublications.id}) over ()`.mapWith(Number),
        disputed: sql<boolean | null>`bool_or(${checkerPublications.disputed}) over ()`,
        official: sql<boolean | null>`bool_or(${checkerPublications.assessment} = 'OFFICIAL_CONFIRMATION') over ()`,
        publications: sql<string[] | null>`array_agg(${checkerPublications.publicId}::text) filter (where ${checkerPublications.reportId} is not null) over ()`,
        corroborated: sql<boolean>`exists (select 1 from public.checker_publications a
          join public.checker_publications b on a.identifier_id=b.identifier_id and a.id<b.id
          where a.identifier_id=${checkerIdentifiers.id} and a.state='APPROVED' and b.state='APPROVED'
            and a.source_group<>b.source_group and a.source_proof<>b.source_proof)`,
      }).from(checkerIdentifiers).leftJoin(checkerPublications, and(
        eq(checkerPublications.identifierId, checkerIdentifiers.id),
        eq(checkerPublications.state, 'APPROVED'),
      )).where(and(
        eq(checkerIdentifiers.type, type),
        eq(checkerIdentifiers.namespace, namespace),
        eq(checkerIdentifiers.keyVersion, 1),
        eq(checkerIdentifiers.digest, identifierDigest(key, type, namespace, value)),
      )).orderBy(desc(sql`coalesce(${checkerPublications.assessment} = 'OFFICIAL_CONFIRMATION', false)`),
        desc(checkerPublications.reviewedAt), desc(checkerPublications.id)).limit(1);
      if (match?.conflicted) return { status: 'AMBIGUOUS_MATCH' };
      if (!match?.assessment || match.summary === null || !match.reviewedAt) return { status: 'NO_REPORTS_FOUND' };
      const status = match.official ? 'OFFICIAL_CONFIRMATION' : match.corroborated ? 'CORROBORATED' : 'REPORTED';
      return {
        status,
        matchType: 'EXACT_SCOPED_IDENTIFIER',
        display: { type, maskedIdentifier: (type === 'QRIS' ? 'ID' : '') + '••••' + value.slice(-4) },
        approvedReportCount: match.count,
        corroboration: match.corroborated ? 'ESTABLISHED' : 'NOT_ESTABLISHED',
        hasActiveDispute: match.disputed === true,
        reviewedAt: match.reviewedAt.toISOString(),
        summary: match.summary,
        ...(match.publications ? { publications: match.publications.slice(0, 30) } : {}),
        disclaimerCode: 'ALLEGATION_NOT_VERDICT',
      };
    },
  };
}
