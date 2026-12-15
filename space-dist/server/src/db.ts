import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = DatabaseSync;

export type Status =
  | 'AWAITING_PAYMENT' | 'FUNDED' | 'OPENED' | 'CLAIMING' | 'CLAIMED'
  | 'LOCKED' | 'EXPIRED' | 'REVOKED' | 'FAILED';

export interface LinkRow {
  claim_id: string;
  status: Status;
  usd_cents: number;
  ckb_shannons: number;
  price: string;
  price_at: number;
  note: string | null;
  sender_name: string | null;
  secret_hash: string;
  attempts: number;
  invoice: string;
  payment_hash: string;
  preimage_enc: string;
  sender_token_hash: string;
  funded_at: number | null;
  opened_at: number | null;
  expires_at: number | null;
  funding_deadline: number;
  settled: number;
  recipient_address: string | null;
  claim_tx: string | null;
  created_at: number;
  updated_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS links (
  claim_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  usd_cents INTEGER NOT NULL,
  ckb_shannons INTEGER NOT NULL,
  price TEXT NOT NULL,
  price_at INTEGER NOT NULL,
  note TEXT,
  sender_name TEXT,
  secret_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  invoice TEXT NOT NULL,
  payment_hash TEXT NOT NULL,
  preimage_enc TEXT NOT NULL,
  sender_token_hash TEXT NOT NULL,
  funded_at INTEGER,
  opened_at INTEGER,
  expires_at INTEGER,
  funding_deadline INTEGER NOT NULL,
  settled INTEGER NOT NULL DEFAULT 0,
  recipient_address TEXT,
  claim_tx TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS links_status ON links(status);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id TEXT NOT NULL,
  type TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
`;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL;');
  db.exec(SCHEMA);
  return db;
}

export function logEvent(db: Db, claimId: string, type: string, detail = ''): void {
  db.prepare('INSERT INTO events (claim_id, type, detail, created_at) VALUES (?,?,?,?)')
    .run(claimId, type, detail, Date.now());
}
