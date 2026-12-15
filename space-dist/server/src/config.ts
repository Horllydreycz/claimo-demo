import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadEnv(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}
// The test runner must not pick up the local demo settings in .env.
if (!process.env.NODE_TEST_CONTEXT) loadEnv(join(root, '.env'));

const str = (k: string, d = ''): string => {
  const v = process.env[k];
  return v === undefined || v === '' ? d : v;
};
const num = (k: string, d: number): number => {
  const v = Number(str(k));
  return str(k) !== '' && Number.isFinite(v) ? v : d;
};
const bool = (k: string, d = false): boolean => (str(k) === '' ? d : str(k) === 'true');

const fiberMode = str('FIBER_MODE', 'mock') === 'real' ? 'real' : 'mock';
const payoutMode = str('PAYOUT_MODE', 'mock') === 'ckb' ? 'ckb' : 'mock';
const priceSource = str('PRICE_SOURCE', fiberMode === 'real' ? 'live' : 'fixed') === 'live' ? 'live' : 'fixed';

const keyHex = str('ENCRYPTION_KEY');
const encryptionKey = keyHex ? Buffer.from(keyHex, 'hex') : randomBytes(32);

export const config = {
  port: num('PORT', 3000),
  host: str('HOST', '127.0.0.1'),
  trustProxy: bool('TRUST_PROXY'),
  corsOrigin: str('CORS_ORIGIN'),
  dbPath: str('DB_PATH', fiberMode === 'mock' ? ':memory:' : join(root, 'data', 'claimo.db')),
  webDir: join(root, 'web'),

  fiberMode: fiberMode as 'mock' | 'real',
  payoutMode: payoutMode as 'mock' | 'ckb',
  // Receiver = node B (8237), demo payer = node A (8227), matching the Fiber quick-start layout.
  fiberRpcUrl: str('FIBER_RPC_URL', 'http://127.0.0.1:8237'),
  fiberSenderRpcUrl: str('FIBER_SENDER_RPC_URL', 'http://127.0.0.1:8227'),
  fiberRpcAuth: str('FIBER_RPC_AUTH'),
  fiberSenderRpcAuth: str('FIBER_SENDER_RPC_AUTH'),
  fiberCurrency: str('FIBER_CURRENCY', 'Fibt'),

  hotWalletKey: str('HOT_WALLET_KEY'),
  ckbNetwork: str('CKB_NETWORK', 'testnet'),
  explorerTxUrl: str('EXPLORER_TX_URL', 'https://pudge.explorer.nervos.org/transaction/'),

  priceSource: priceSource as 'fixed' | 'live',
  fixedPrice: num('FIXED_PRICE', 0.012),
  priceApiUrl: str('PRICE_API_URL', 'https://api.coingecko.com/api/v3/simple/price?ids=nervos-network&vs_currencies=usd'),

  encryptionKey,
  keyIsEphemeral: !keyHex,
  adminToken: str('ADMIN_TOKEN'),
  allowReset: bool('ALLOW_RESET'),

  // Optional: forward API calls to a live copy elsewhere (see server/src/upstream.ts).
  upstreamUrl: str('UPSTREAM_URL'),
  upstreamAllow: str('UPSTREAM_ALLOW', '.trycloudflare.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  upstreamInsecure: bool('UPSTREAM_INSECURE'),

  // Real Fiber nodes report a 4 hour TLC expiry delta, which bounds how long a payment can be held.
  // Until `npm run fiber:verify` proves longer holds work, real mode defaults to 3 hours.
  linkExpiryHours: num('LINK_EXPIRY_HOURS', fiberMode === 'real' ? 3 : 24),
  quoteLockSeconds: num('QUOTE_LOCK_SECONDS', 600),
  fundingWindowSeconds: num('FUNDING_WINDOW_SECONDS', 180),
  minUsd: num('MIN_USD', 5),
  maxUsd: num('MAX_USD', 500),
  feeUsd: num('FEE_USD', 0.01),
  maxAttempts: num('MAX_ATTEMPTS', 5),
  // Largest single link in CKB (0 = no cap). Testnet channels and public relays have limited liquidity:
  // on the demo setup, payments above roughly 90 CKB could not be routed.
  maxCkb: num('MAX_CKB', 0),
  // A plain CKB cell needs about 61 CKB of capacity, so smaller payouts cannot be received on-chain.
  minPayoutShannons: num('MIN_PAYOUT_SHANNONS', 61 * 1e8),
};

export type Cfg = typeof config;

export function assertConfig(cfg: Cfg): void {
  const problems: string[] = [];
  if (cfg.fiberMode === 'real' || cfg.payoutMode === 'ckb') {
    if (cfg.keyIsEphemeral || cfg.encryptionKey.length !== 32) problems.push('ENCRYPTION_KEY must be 64 hex characters.');
    if (cfg.adminToken.length < 16) problems.push('ADMIN_TOKEN must be at least 16 characters.');
  }
  if (cfg.payoutMode === 'ckb' && !cfg.hotWalletKey) problems.push('HOT_WALLET_KEY is required when PAYOUT_MODE=ckb.');
  if (!cfg.keyIsEphemeral && cfg.encryptionKey.length !== 32) problems.push('ENCRYPTION_KEY must be 64 hex characters.');
  if (problems.length) throw new Error('Configuration problems:\n - ' + problems.join('\n - '));
}
