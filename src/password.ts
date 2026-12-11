import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(argon2);
const profile = '$argon2id$v=19$m=65536,t=3,p=4$';

function key(password: string, nonce: Buffer) {
  return derive('argon2id', {
    message: password,
    nonce,
    parallelism: 4,
    tagLength: 32,
    memory: 65536,
    passes: 3,
  });
}

export const passwordHashing = {
  async hash(password: string) {
    const nonce = randomBytes(16);
    const tag = await key(password, nonce);
    return profile + nonce.toString('base64').replace(/=+$/, '') + '$' + tag.toString('base64').replace(/=+$/, '');
  },

  async verify({ hash, password }: { hash: string; password: string }) {
    if (!hash.startsWith(profile)) return false;
    const encoded = hash.slice(profile.length);
    if (!/^[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/.test(encoded)) return false;
    const [nonce, tag] = encoded.split('$');
    return timingSafeEqual(
      Buffer.from(tag, 'base64'),
      await key(password, Buffer.from(nonce, 'base64')),
    );
  },
};
