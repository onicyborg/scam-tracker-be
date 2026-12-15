import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

export interface Storage {
  put(key: string, bytes: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Reads bytes start..end (inclusive), used to stream video seeks without downloading the whole object. */
  range(key: string, start: number, end: number): Promise<Buffer>;
  remove(key: string): Promise<void>;
}

const r2 = z.object({
  R2_ENDPOINT: z.url(),
  R2_BUCKET: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  EVIDENCE_PREFIX: z.enum(['', 'dev/']).default('dev/'),
});

function safeKey(key: string) {
  if (!/^[a-z0-9/_.-]+$/i.test(key) || key.includes('..')) throw new Error('Invalid storage key');
  return key;
}

export function localStorage(root: string): Storage {
  const base = resolve(root);
  const path = (key: string) => join(base, safeKey(key));
  return {
    async put(key, bytes) {
      await mkdir(dirname(path(key)), { recursive: true });
      await writeFile(path(key), bytes, { mode: 0o600 });
    },
    get: key => readFile(path(key)),
    async range(key, start, end) {
      const handle = await open(path(key), 'r');
      try {
        const buffer = Buffer.alloc(end - start + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        return buffer.subarray(0, bytesRead);
      } finally { await handle.close(); }
    },
    async remove(key) { await rm(path(key), { force: true }); },
  };
}

export function r2Storage(env: NodeJS.ProcessEnv): Storage {
  const config = r2.parse(env);
  const client = new S3Client({
    region: 'auto', endpoint: config.R2_ENDPOINT, forcePathStyle: true, maxAttempts: 2,
    credentials: { accessKeyId: config.R2_ACCESS_KEY_ID, secretAccessKey: config.R2_SECRET_ACCESS_KEY },
  });
  const key = (value: string) => config.EVIDENCE_PREFIX + 'v3/' + safeKey(value);
  return {
    async put(name, bytes, mime) {
      await client.send(new PutObjectCommand({ Bucket: config.R2_BUCKET, Key: key(name), Body: bytes, ContentType: mime, CacheControl: 'no-store' }),
        { abortSignal: AbortSignal.timeout(20000) });
    },
    async get(name) {
      const object = await client.send(new GetObjectCommand({ Bucket: config.R2_BUCKET, Key: key(name) }), { abortSignal: AbortSignal.timeout(20000) });
      return Buffer.from(await object.Body!.transformToByteArray());
    },
    async range(name, start, end) {
      const object = await client.send(new GetObjectCommand({ Bucket: config.R2_BUCKET, Key: key(name), Range: `bytes=${start}-${end}` }),
        { abortSignal: AbortSignal.timeout(20000) });
      return Buffer.from(await object.Body!.transformToByteArray());
    },
    async remove(name) {
      await client.send(new DeleteObjectCommand({ Bucket: config.R2_BUCKET, Key: key(name) }), { abortSignal: AbortSignal.timeout(10000) });
    },
  };
}

export function storageFromEnv(env = process.env): Storage {
  if (env.STORAGE_DRIVER === 'local') {
    if (env.NODE_ENV === 'production') throw new Error('Invalid configuration: local storage is not allowed in production');
    return localStorage(env.LOCAL_STORAGE_DIR ?? '.data/storage');
  }
  return r2Storage(env);
}
