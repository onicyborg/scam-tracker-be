import { z } from 'zod';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const storageSettings = z.object({
  R2_ENDPOINT: z.url().refine(value => value.startsWith('https://') || /^http:\/\/127\.0\.0\.1:\d+$/.test(value)),
  R2_BUCKET: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  EVIDENCE_PREFIX: z.enum(['', 'dev/']).default('dev/'),
});

export function makeReportStorage(config: z.infer<typeof storageSettings>) {
  const client = new S3Client({
    region: 'auto', endpoint: config.R2_ENDPOINT, forcePathStyle: true, maxAttempts: 2,
    credentials: { accessKeyId: config.R2_ACCESS_KEY_ID, secretAccessKey: config.R2_SECRET_ACCESS_KEY },
  });
  return {
    prefix: config.EVIDENCE_PREFIX,
    async upload(key: string, mime: string, bytes: Buffer) {
      const checksum = createHash('sha256').update(bytes).digest('hex');
      try {
        await client.send(new PutObjectCommand({
          Bucket: config.R2_BUCKET, Key: key, Body: bytes, ContentType: mime,
          ContentLength: bytes.length, IfNoneMatch: '*', CacheControl: 'no-store', Metadata: { sha256: checksum },
        }), { abortSignal: AbortSignal.timeout(14000) });
      } catch (cause) {
        if ((cause as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw cause;
        const object = await client.send(new HeadObjectCommand({ Bucket: config.R2_BUCKET, Key: key }),
          { abortSignal: AbortSignal.timeout(6000) });
        if (object.Metadata?.sha256 !== checksum || object.ContentLength !== bytes.length || object.ContentType !== mime) throw cause;
      }
    },
    async access(key: string, disposition: 'attachment' | 'inline' = 'attachment') {
      return getSignedUrl(client, new GetObjectCommand({
        Bucket: config.R2_BUCKET, Key: key, ResponseCacheControl: 'no-store',
        ResponseContentDisposition: disposition,
      }), { expiresIn: 60 });
    },
  };
}

export type ReportStorage = ReturnType<typeof makeReportStorage>;
