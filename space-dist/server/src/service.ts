import type { Cfg } from './config.ts';
import type { Db, LinkRow, Status } from './db.ts';
import { logEvent } from './db.ts';
import type { FiberClient } from './fiber.ts';
import type { Payout } from './payout.ts';
import type { PriceProvider } from './price.ts';
import { AppError } from './errors.ts';
import {
  checkStrength, hashSecret, verifySecret, randomId, sha256OfHex, sign, safeEqual, encrypt, decrypt, sha256Hex,
} from './crypto.ts';
import { randomBytes } from 'node:crypto';

export interface Ctx {
  cfg: Cfg;
  db: Db;
  receiver: FiberClient;
  sender: FiberClient;
  payout: Payout;
  price: PriceProvider;
  now: () => number;
}

const SHANNONS = 1e8;
const LIVE: Status[] = ['FUNDED', 'OPENED', 'LOCKED'];

/* ----------------------------- quotes ----------------------------- */

export interface Quote {
  usdCents: number;
  price: number;
  priceAt: number;
  ckbShannons: number;
  expiresAt: number;
  token: string;
  feeUsd: number;
  netUsd: number;
}

function parseUsd(raw: unknown, cfg: Cfg): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n)) throw new AppError(400, 'invalid_amount', 'Enter an amount in dollars.');
  if (n < cfg.minUsd || n > cfg.maxUsd) {
    throw new AppError(400, 'amount_out_of_range', `Enter an amount from $${cfg.minUsd} to $${cfg.maxUsd}.`);
  }
  return Math.round(n * 100);
}

const feeShannons = (cfg: Cfg, price: number): number => Math.ceil((cfg.feeUsd / price) * SHANNONS);

export async function getQuote(ctx: Ctx, rawUsd: unknown): Promise<Quote> {
  const usdCents = parseUsd(rawUsd, ctx.cfg);
  const p = await ctx.price();
  const ckbShannons = Math.ceil((usdCents / 100 / p.price) * SHANNONS);
  if (ckbShannons - feeShannons(ctx.cfg, p.price) < ctx.cfg.minPayoutShannons) {
    throw new AppError(400, 'amount_too_small', 'That amount is too small to receive on-chain. Try a larger amount.');
  }
  if (ctx.cfg.maxCkb > 0 && ckbShannons > ctx.cfg.maxCkb * SHANNONS) {
    throw new AppError(400, 'amount_too_large', 'That amount is more than the payment network can carry right now. Try a smaller amount.');
  }
  const expiresAt = ctx.now() + ctx.cfg.quoteLockSeconds * 1000;
  const payload = Buffer.from(JSON.stringify({ u: usdCents, p: p.price, t: p.at, c: ckbShannons, e: expiresAt })).toString('base64url');
  const token = payload + '.' + sign(ctx.cfg.encryptionKey, payload);
  return {
    usdCents, price: p.price, priceAt: p.at, ckbShannons, expiresAt, token,
    feeUsd: ctx.cfg.feeUsd, netUsd: Math.max(usdCents / 100 - ctx.cfg.feeUsd, 0),
  };
}

function readQuoteToken(ctx: Ctx, token: unknown) {
  if (typeof token !== 'string' || !token.includes('.')) throw new AppError(400, 'invalid_quote', 'Refresh the rate and try again.');
  const [payload, sig] = token.split('.');
  if (!safeEqual(sig, sign(ctx.cfg.encryptionKey, payload))) throw new AppError(400, 'invalid_quote', 'Refresh the rate and try again.');
  const q = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { u: number; p: number; t: number; c: number; e: number };
  if (ctx.now() > q.e) throw new AppError(410, 'quote_expired', 'The rate expired. Refresh it and try again.');
  return q;
}

/* --------------------------- helpers ----------------------------- */

const getLink = (ctx: Ctx, claimId: string): LinkRow | undefined =>
  ctx.db.prepare('SELECT * FROM links WHERE claim_id = ?').get(claimId) as unknown as LinkRow | undefined;

function transition(ctx: Ctx, claimId: string, from: Status[], to: Status, extra: Record<string, string | number | null> = {}): boolean {
  const sets = ['status = ?', 'updated_at = ?', ...Object.keys(extra).map((k) => `${k} = ?`)];
  const sql = `UPDATE links SET ${sets.join(', ')} WHERE claim_id = ? AND status IN (${from.map(() => '?').join(',')})`;
  const res = ctx.db.prepare(sql).run(to, ctx.now(), ...Object.values(extra), claimId, ...from);
  const ok = Number(res.changes) > 0;
  if (ok) logEvent(ctx.db, claimId, `status:${to}`);
  return ok;
}

function mustGet(ctx: Ctx, claimId: string): LinkRow {
  const l = getLink(ctx, claimId);
  if (!l) throw new AppError(404, 'not_found', 'We can\'t find this link.');
  return l;
}

function checkSender(link: LinkRow, token: unknown): void {
  if (typeof token !== 'string' || !safeEqual(sha256Hex(token), link.sender_token_hash)) {
    throw new AppError(403, 'forbidden', 'You can\'t view this link from this device.');
  }
}

const cleanText = (v: unknown, max: number): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[\u0000-\u001f]/g, ' ').trim();
  if (s.length > max) throw new AppError(400, 'too_long', `Keep that under ${max} characters.`);
  return s || null;
};

/* ------------------------- create a link ------------------------- */

export async function createLink(ctx: Ctx, input: { quoteToken?: unknown; message?: unknown; note?: unknown; senderName?: unknown }) {
  const q = readQuoteToken(ctx, input.quoteToken);
  const message = String(input.message ?? '');
  const strength = checkStrength(message);
  if (!strength.ok) throw new AppError(400, 'weak_message', strength.reason!);
  const note = cleanText(input.note, 140);
  const senderName = cleanText(input.senderName, 40);

  const claimId = randomId(16);
  const senderToken = randomId(24);
  const preimage = randomBytes(32).toString('hex');
  const paymentHash = sha256OfHex(preimage);
  const secretHash = await hashSecret(message);
  const now = ctx.now();

  const { invoice } = await ctx.receiver.newInvoice({
    amountShannons: q.c,
    paymentHash,
    description: `Claimo ${claimId.slice(0, 6)}`,
    expirySeconds: ctx.cfg.fundingWindowSeconds,
  });

  ctx.db.prepare(`INSERT INTO links (claim_id,status,usd_cents,ckb_shannons,price,price_at,note,sender_name,secret_hash,attempts,
      invoice,payment_hash,preimage_enc,sender_token_hash,funding_deadline,settled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,0,?,?)`)
    .run(claimId, 'AWAITING_PAYMENT', q.u, q.c, String(q.p), q.t, note, senderName, secretHash,
      invoice, paymentHash, encrypt(ctx.cfg.encryptionKey, preimage), sha256Hex(senderToken),
      now + ctx.cfg.fundingWindowSeconds * 1000, now, now);
  logEvent(ctx.db, claimId, 'created');

  // Demo payer mode: the app's own sender node pays the invoice (this stands in for the fiat on-ramp).
  try {
    await ctx.sender.payInvoice(invoice);
  } catch (e) {
    transition(ctx, claimId, ['AWAITING_PAYMENT'], 'FAILED');
    logEvent(ctx.db, claimId, 'pay_error', String((e as Error).message));
  }

  return { claimId, senderToken, invoice, status: getLink(ctx, claimId)!.status };
}

/* ---------------------- payment progress ------------------------ */

export async function refreshPayment(ctx: Ctx, link: LinkRow): Promise<LinkRow> {
  if (link.status !== 'AWAITING_PAYMENT') return link;
  try {
    const inv = await ctx.receiver.getInvoiceStatus(link.payment_hash);
    if (inv === 'Received') {
      const t = ctx.now();
      transition(ctx, link.claim_id, ['AWAITING_PAYMENT'], 'FUNDED', {
        funded_at: t, expires_at: t + ctx.cfg.linkExpiryHours * 3600_000,
      });
      return getLink(ctx, link.claim_id)!;
    }
    const failed = inv === 'Cancelled' || inv === 'Expired'
      || (await ctx.sender.getPaymentStatus(link.payment_hash).catch(() => 'pending')) === 'failed'
      || ctx.now() > link.funding_deadline;
    if (failed) {
      await ctx.receiver.cancelInvoice(link.payment_hash).catch(() => {});
      transition(ctx, link.claim_id, ['AWAITING_PAYMENT'], 'FAILED');
      return getLink(ctx, link.claim_id)!;
    }
  } catch (e) {
    logEvent(ctx.db, link.claim_id, 'refresh_error', String((e as Error).message));
  }
  return link;
}

export async function refreshAwaiting(ctx: Ctx): Promise<void> {
  const rows = ctx.db.prepare("SELECT * FROM links WHERE status = 'AWAITING_PAYMENT'").all() as unknown as LinkRow[];
  for (const r of rows) await refreshPayment(ctx, r);
}

/* ------------------------ expiry and revoke ---------------------- */

/** Refund by cancelling the held invoice. Only marks EXPIRED/REVOKED if the cancel worked. */
async function releaseFunds(ctx: Ctx, link: LinkRow, to: 'EXPIRED' | 'REVOKED'): Promise<boolean> {
  if (link.settled) return false;
  try {
    await ctx.receiver.cancelInvoice(link.payment_hash);
  } catch (e) {
    logEvent(ctx.db, link.claim_id, 'refund_failed', String((e as Error).message));
    return false;
  }
  return transition(ctx, link.claim_id, LIVE, to);
}

export async function expireDue(ctx: Ctx): Promise<number> {
  const rows = ctx.db.prepare(
    `SELECT * FROM links WHERE status IN ('FUNDED','OPENED','LOCKED') AND settled = 0 AND expires_at IS NOT NULL AND expires_at <= ?`,
  ).all(ctx.now()) as unknown as LinkRow[];
  let n = 0;
  for (const r of rows) if (await releaseFunds(ctx, r, 'EXPIRED')) n++;
  return n;
}

export async function revokeLink(ctx: Ctx, claimId: string, senderToken: unknown) {
  const link = mustGet(ctx, claimId);
  checkSender(link, senderToken);
  if (!LIVE.includes(link.status) || link.settled) {
    throw new AppError(409, 'cannot_revoke', 'This link can no longer be revoked.');
  }
  const ok = await releaseFunds(ctx, link, 'REVOKED');
  if (!ok) throw new AppError(502, 'refund_failed', 'We couldn\'t refund this link yet. Try again in a moment.');
  return { status: 'REVOKED' as Status };
}

/* --------------------------- read views -------------------------- */

const netUsd = (ctx: Ctx, l: LinkRow): number => Math.max(l.usd_cents / 100 - ctx.cfg.feeUsd, 0);

export async function senderStatus(ctx: Ctx, claimId: string, senderToken: unknown) {
  let link = mustGet(ctx, claimId);
  checkSender(link, senderToken);
  link = await refreshPayment(ctx, link);
  return {
    claimId,
    status: link.status,
    usd: link.usd_cents / 100,
    netUsd: netUsd(ctx, link),
    ckb: link.ckb_shannons / SHANNONS,
    opened: link.opened_at !== null,
    expiresAt: link.expires_at,
    claimTx: link.claim_tx,
    attempts: link.attempts,
    maxAttempts: ctx.cfg.maxAttempts,
  };
}

export async function publicView(ctx: Ctx, claimId: string) {
  let link = getLink(ctx, claimId);
  if (!link || link.status === 'AWAITING_PAYMENT' || link.status === 'FAILED') throw new AppError(404, 'not_found', 'We can\'t find this link.');
  if (LIVE.includes(link.status) && link.expires_at !== null && ctx.now() >= link.expires_at) {
    await releaseFunds(ctx, link, 'EXPIRED');
    link = getLink(ctx, claimId)!;
  }
  if (link.status === 'FUNDED') {
    transition(ctx, claimId, ['FUNDED'], 'OPENED', { opened_at: ctx.now() });
    link = getLink(ctx, claimId)!;
  }
  return {
    claimId,
    status: link.status,
    senderName: link.sender_name,
    note: link.note,
    usd: link.usd_cents / 100,
    netUsd: netUsd(ctx, link),
    ckb: link.ckb_shannons / SHANNONS,
    expiresAt: link.expires_at,
    attemptsLeft: Math.max(ctx.cfg.maxAttempts - link.attempts, 0),
    claimTx: link.status === 'CLAIMED' ? link.claim_tx : null,
  };
}

/* ----------------------------- claim ----------------------------- */

export async function claim(ctx: Ctx, claimId: string, input: { message?: unknown; address?: unknown }) {
  let link = mustGet(ctx, claimId);
  if (link.status === 'AWAITING_PAYMENT' || link.status === 'FAILED') throw new AppError(404, 'not_found', 'We can\'t find this link.');

  if (LIVE.includes(link.status) && link.expires_at !== null && ctx.now() >= link.expires_at && !link.settled) {
    await releaseFunds(ctx, link, 'EXPIRED');
    link = getLink(ctx, claimId)!;
  }
  switch (link.status) {
    case 'CLAIMED': throw new AppError(409, 'already_claimed', 'This link has already been claimed.');
    case 'CLAIMING': throw new AppError(409, 'busy', 'This claim is already in progress.');
    case 'EXPIRED': throw new AppError(410, 'expired', 'This link has expired.');
    case 'REVOKED': throw new AppError(410, 'revoked', 'The sender cancelled this link.');
    case 'LOCKED': throw new AppError(423, 'locked', 'Too many wrong attempts. Ask the sender for a new link.');
  }

  const address = String(input.address ?? '').trim();
  if (!ctx.payout.validateAddress(address)) {
    throw new AppError(400, 'invalid_address', 'Enter a valid CKB testnet address. It starts with ckt1.');
  }
  const message = String(input.message ?? '');
  if (!message.trim()) throw new AppError(400, 'wrong_message', 'Enter the secret message.', { attemptsLeft: Math.max(ctx.cfg.maxAttempts - link.attempts, 0) });

  // Reserve an attempt before checking, so parallel guesses cannot exceed the limit.
  const reserve = ctx.db.prepare(
    `UPDATE links SET attempts = attempts + 1, updated_at = ? WHERE claim_id = ? AND status IN ('FUNDED','OPENED') AND attempts < ?`,
  ).run(ctx.now(), claimId, ctx.cfg.maxAttempts);
  if (Number(reserve.changes) === 0) {
    transition(ctx, claimId, ['FUNDED', 'OPENED'], 'LOCKED');
    throw new AppError(423, 'locked', 'Too many wrong attempts. Ask the sender for a new link.');
  }

  const ok = await verifySecret(message, link.secret_hash);
  if (!ok) {
    const attempts = getLink(ctx, claimId)!.attempts;
    const left = Math.max(ctx.cfg.maxAttempts - attempts, 0);
    logEvent(ctx.db, claimId, 'wrong_message', `attempt ${attempts}`);
    if (left === 0) {
      transition(ctx, claimId, ['FUNDED', 'OPENED'], 'LOCKED');
      throw new AppError(423, 'locked', 'Too many wrong attempts. Ask the sender for a new link.');
    }
    throw new AppError(400, 'wrong_message', 'That doesn\'t match.', { attemptsLeft: left });
  }

  // Only one request can move the link into CLAIMING.
  if (!transition(ctx, claimId, ['FUNDED', 'OPENED'], 'CLAIMING', { recipient_address: address })) {
    throw new AppError(409, 'busy', 'This claim is already in progress.');
  }

  try {
    const fresh = getLink(ctx, claimId)!;
    if (!fresh.settled) {
      await ctx.receiver.settleInvoice(fresh.payment_hash, decrypt(ctx.cfg.encryptionKey, fresh.preimage_enc));
      ctx.db.prepare('UPDATE links SET settled = 1 WHERE claim_id = ?').run(claimId);
    }
    const amount = fresh.ckb_shannons - feeShannons(ctx.cfg, Number(fresh.price));
    const { txHash } = await ctx.payout.send(address, amount);
    transition(ctx, claimId, ['CLAIMING'], 'CLAIMED', { claim_tx: txHash });
    return { status: 'CLAIMED' as Status, txHash };
  } catch (e) {
    // Back to a claimable state. If the invoice was already settled we skip settling on retry.
    transition(ctx, claimId, ['CLAIMING'], 'OPENED');
    logEvent(ctx.db, claimId, 'payout_failed', String((e as Error).message));
    throw new AppError(502, 'payout_failed', 'We couldn\'t send the funds yet. Try again in a moment.');
  }
}

/* ------------------------------ admin ---------------------------- */

export async function adminStatus(ctx: Ctx) {
  const counts = ctx.db.prepare('SELECT status, COUNT(*) AS n FROM links GROUP BY status').all() as unknown as { status: string; n: number }[];
  const node = await ctx.receiver.nodeInfo().catch((e) => ({ error: String((e as Error).message) }));
  const payout = ctx.payout.info ? await ctx.payout.info().catch((e) => ({ error: String((e as Error).message) })) : null;
  return {
    fiberMode: ctx.cfg.fiberMode,
    payoutMode: ctx.cfg.payoutMode,
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    node,
    hotWallet: payout,
  };
}

export function adminReset(ctx: Ctx): void {
  ctx.db.exec('DELETE FROM links; DELETE FROM events;');
}
