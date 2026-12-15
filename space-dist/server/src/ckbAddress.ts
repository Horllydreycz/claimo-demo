// CKB full-format address (RFC 0021, format type 0x00) encoded as Bech32m.
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32M = 0x2bc830a3;

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  return chk;
}

const hrpExpand = (hrp: string): number[] => [
  ...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31),
];

function toFiveBit(bytes: number[]): number[] {
  const out: number[] = [];
  let acc = 0, bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

export function bech32mEncode(hrp: string, bytes: number[]): string {
  const data = toFiveBit(bytes);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ BECH32M;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + '1' + [...data, ...checksum].map((d) => CHARSET[d]).join('');
}

/** Decode a Bech32m string. Returns null for bad characters, mixed case or a bad checksum. */
export function decodeBech32m(addr: string): { hrp: string; bytes: number[] } | null {
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return null;
  const s = addr.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (pos < 1 || pos + 7 > s.length) return null;
  const hrp = s.slice(0, pos);
  const data: number[] = [];
  for (const c of s.slice(pos + 1)) {
    const d = CHARSET.indexOf(c);
    if (d < 0) return null;
    data.push(d);
  }
  if (polymod([...hrpExpand(hrp), ...data]) !== BECH32M) return null;
  const bytes: number[] = [];
  let acc = 0, bits = 0;
  for (const v of data.slice(0, -6)) {
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 255); acc &= (1 << bits) - 1; }
  }
  if (bits >= 5 || acc !== 0) return null; // invalid padding
  return { hrp, bytes };
}

/** True only for a full-format (0x00) address with a valid checksum for the given network prefix. */
export function isValidCkbAddress(addr: string, hrp: 'ckt' | 'ckb'): boolean {
  const d = decodeBech32m(addr);
  if (!d || d.hrp !== hrp) return false;
  const p = d.bytes;
  return p.length >= 34 && p[0] === 0x00 && [0, 1, 2, 4].includes(p[33]);
}

const HASH_TYPE: Record<string, number> = { data: 0, type: 1, data1: 2, data2: 4 };

/** Encode a lock script as a full-format CKB address. hrp: 'ckt' (testnet) or 'ckb' (mainnet). */
export function lockScriptToAddress(
  script: { code_hash: string; hash_type: string; args: string },
  hrp: 'ckt' | 'ckb' = 'ckt',
): string {
  const hex = (s: string) => s.replace(/^0x/, '');
  const ht = HASH_TYPE[script.hash_type];
  if (ht === undefined) throw new Error('unknown hash_type ' + script.hash_type);
  const payload = [0x00, ...Buffer.from(hex(script.code_hash), 'hex'), ht, ...Buffer.from(hex(script.args), 'hex')];
  return bech32mEncode(hrp, payload);
}
