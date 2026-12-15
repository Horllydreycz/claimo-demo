import {
  scrypt, randomBytes, timingSafeEqual, createHash, createHmac, createCipheriv, createDecipheriv,
} from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  pw: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number },
) => Promise<Buffer>;

const N = 16384, R = 8, P = 1;

export const normalizeMessage = (s: string): string =>
  s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

const WEAK = ['password', '123456', 'qwerty', 'letmein', 'abcdef', 'aaaaaa'];

export function checkStrength(message: string): { ok: boolean; reason?: string } {
  const m = normalizeMessage(message);
  const words = m.split(' ').filter(Boolean);
  if (m.length > 200) return { ok: false, reason: 'Keep the secret message under 200 characters.' };
  if (m.length < 12 || words.length < 3) return { ok: false, reason: 'Use at least 3 words and 12 characters.' };
  if (new Set(m.replace(/\s/g, '')).size < 6) return { ok: false, reason: 'Use a more varied message.' };
  if (WEAK.some((w) => m.includes(w))) return { ok: false, reason: 'That message is too easy to guess.' };
  return { ok: true };
}

export async function hashSecret(message: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(normalizeMessage(message), salt, 32, { N, r: R, p: P });
  return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifySecret(message: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(normalizeMessage(message), Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p),
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export const randomId = (bytes = 16): string => randomBytes(bytes).toString('base64url');
export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

export function sha256OfHex(hex: string): string {
  return createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
}

export function sign(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

export function decrypt(key: Buffer, packed: string): string {
  const [iv, tag, ct] = packed.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}
