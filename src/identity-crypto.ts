import { createCipheriv, createDecipheriv, createHmac, randomBytes, type KeyObject } from 'node:crypto';

export function createIdentityCrypto(encryptionKey: KeyObject, lookupKey: KeyObject) {
  return {
    lookup(purpose: 'email' | 'phone', value: string) {
      return createHmac('sha256', lookupKey).update(purpose).update('\0').update(value).digest('hex');
    },
    seal(context: string, value: string) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce).setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return 'v1.' + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
    },
    open(context: string, sealed: string) {
      if (!sealed.startsWith('v1.')) throw new Error('Unsupported identity key version');
      const payload = Buffer.from(sealed.slice(3), 'base64url');
      if (payload.length < 28) throw new Error('Invalid encrypted identity');
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, payload.subarray(0, 12))
        .setAAD(Buffer.from(context))
        .setAuthTag(payload.subarray(12, 28));
      return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}
