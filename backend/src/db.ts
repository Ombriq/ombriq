import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** buy: a buyer posted it, sellers answer. sell: a seller posted it, buyers answer. */
export type RfqSide = "buy" | "sell";
export type RfqStatus = "open" | "accepted" | "cancelled";
export type QuoteStatus = "pending" | "accepted" | "rejected";

export interface RfqRow {
  id: string;
  side: RfqSide;
  manage_hash: string;
  token: string;
  pay_token: string;
  amount: string | null;
  size_usd: number | null;
  buyer_enc_pubkey: string;
  /** the desk's chain; null for the primary desk */
  chain_id?: number | null;
  note: string | null;
  expires_at: number;
  created_at: number;
  status: RfqStatus;
  accepted_quote_id: string | null;
  deal_id: string | null;
  settle_tx?: string | null;
  terms_json: string | null;
  /** 1 = several answers can each fill part of it (partial fills) */
  partial?: number;
  /** the escrow the first deal settles on (null: made before this was recorded, i.e. the legacy escrow) */
  escrow?: string | null;
  /** 1 = in the private room: only makers with a room pass see and quote it (room.ts) */
  private?: number;
  /** a locked sale: the buyer gets the tokens on this schedule, seconds after the deal is made (null = no lock) */
  lock_cliff?: number | null;
  lock_end?: number | null;
  /** the address of the request's one-time fill key (firm.ts): a maker's desk fills its firm quote only for that key */
  fill_key?: string | null;
}

export interface QuoteRow {
  id: string;
  rfq_id: string;
  quote_hash: string;
  seller_enc_pubkey: string;
  nonce: string;
  ciphertext: string;
  created_at: number;
  status: QuoteStatus;
  /** set when this answer was accepted: its own deal (partial fills give each fill its own deal) */
  deal_id?: string | null;
  terms_json?: string | null;
  settle_tx?: string | null;
  /** the escrow this answer's deal settles on */
  escrow?: string | null;
  /** a locked deal's schedule, beneficiary and nonce (locked.ts DealLock), as JSON */
  lock_json?: string | null;
  /** posted as a firm quote (firm.ts): it can be refreshed, and is filled instead of accepted */
  firm?: number;
  /** who signed the firm quote that was filled, recovered from the fill itself */
  fill_signer?: string | null;
}

export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS rfqs (
      id TEXT PRIMARY KEY,
      manage_hash TEXT NOT NULL,
      token TEXT NOT NULL,
      pay_token TEXT NOT NULL,
      amount TEXT,
      size_usd REAL,
      buyer_enc_pubkey TEXT NOT NULL,
      note TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      accepted_quote_id TEXT,
      deal_id TEXT,
      terms_json TEXT
    );
    CREATE INDEX IF NOT EXISTS rfqs_open ON rfqs(status, expires_at);
    CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY,
      rfq_id TEXT NOT NULL REFERENCES rfqs(id),
      quote_hash TEXT NOT NULL,
      seller_enc_pubkey TEXT NOT NULL,
      nonce TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS quotes_rfq ON quotes(rfq_id);
  `);
  // migration: sell-side listings (existing rows are buy-side bids)
  const cols = db.prepare("PRAGMA table_info(rfqs)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "side")) db.exec("ALTER TABLE rfqs ADD COLUMN side TEXT NOT NULL DEFAULT 'buy'");
  // migration: the settlement transaction, for public deal receipts
  if (!cols.some((c) => c.name === "settle_tx")) db.exec("ALTER TABLE rfqs ADD COLUMN settle_tx TEXT");
  // migration: partial fills (each accepted answer is its own deal)
  if (!cols.some((c) => c.name === "partial")) db.exec("ALTER TABLE rfqs ADD COLUMN partial INTEGER NOT NULL DEFAULT 0");
  // migration: which escrow a deal settles on (rows without one predate the escrow switch)
  if (!cols.some((c) => c.name === "escrow")) db.exec("ALTER TABLE rfqs ADD COLUMN escrow TEXT");
  // the chain the posting was made for; null (every posting before HyperEVM) is the primary desk's
  if (!cols.some((c) => c.name === "chain_id")) db.exec("ALTER TABLE rfqs ADD COLUMN chain_id INTEGER");
  // private-room postings (room.ts); every earlier posting is public
  if (!cols.some((c) => c.name === "private")) db.exec("ALTER TABLE rfqs ADD COLUMN private INTEGER NOT NULL DEFAULT 0");
  // locked sales (locked.ts); every earlier posting has no lock
  if (!cols.some((c) => c.name === "lock_cliff")) db.exec("ALTER TABLE rfqs ADD COLUMN lock_cliff INTEGER");
  if (!cols.some((c) => c.name === "lock_end")) db.exec("ALTER TABLE rfqs ADD COLUMN lock_end INTEGER");
  // firm quotes (firm.ts); a request without a fill key only gets ordinary quotes
  if (!cols.some((c) => c.name === "fill_key")) db.exec("ALTER TABLE rfqs ADD COLUMN fill_key TEXT");
  const qcols = db.prepare("PRAGMA table_info(quotes)").all() as { name: string }[];
  for (const col of ["deal_id", "terms_json", "settle_tx", "escrow", "lock_json", "fill_signer"]) if (!qcols.some((c) => c.name === col)) db.exec(`ALTER TABLE quotes ADD COLUMN ${col} TEXT`);
  if (!qcols.some((c) => c.name === "firm")) db.exec("ALTER TABLE quotes ADD COLUMN firm INTEGER NOT NULL DEFAULT 0");
  // receipts, settlement reports and stats look deals up by id
  db.exec(`
    CREATE INDEX IF NOT EXISTS quotes_deal ON quotes(lower(deal_id));
    CREATE INDEX IF NOT EXISTS rfqs_deal ON rfqs(lower(deal_id));
  `);
  return db;
}
