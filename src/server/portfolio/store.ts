import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { env } from "../env";
import { assertHeadroom } from "../vault/disk";
import { canonical, LedgerError, propose, view, type Issue, type PriceLookup } from "./engine";
import { entrySchema, type Entry, type LoggedEntry } from "./schema";

/**
 * The canonical portfolio record: one append-only log per portfolio, in its own
 * database outside the vault. Rows are never changed or removed; a correction is
 * a `void` entry plus a new one. Every balance is derived by engine.ts.
 */
export const portfolioEnabled = () => process.env.PORTFOLIO_ENABLED === "1";
/** Recording real holdings is a second, separate decision by the owner. */
export const realEnabled = () => process.env.PORTFOLIO_REAL_ENABLED === "1";

let open: { filename: string; db: Database.Database } | null = null;
export function ledger(): Database.Database {
  const filename = path.join(env.dataDir, "portfolio", "portfolio.sqlite");
  if (open?.filename === filename && open.db.open) return open.db;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new Database(filename, { timeout: 5000 });
  db.pragma("journal_mode = DELETE");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS operations (
      id TEXT PRIMARY KEY, portfolio_id TEXT NOT NULL, actor TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL, expected_revision INTEGER NOT NULL, entries TEXT NOT NULL, prepared_at TEXT NOT NULL,
      committed_at TEXT, receipt TEXT, UNIQUE(portfolio_id, actor, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS entries (
      portfolio_id TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL, operation_id TEXT NOT NULL REFERENCES operations(id),
      actor TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(portfolio_id, seq)
    );
    CREATE TRIGGER IF NOT EXISTS entries_no_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, 'portfolio entries are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS entries_no_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'portfolio entries are append-only'); END;
  `);
  open = { filename, db };
  return db;
}

interface EntryRow { seq: number; entry: string; operation_id: string; actor: string; recorded_at: string }
interface OperationRow { id: string; portfolio_id: string; payload_hash: string; expected_revision: number; entries: string; prepared_at: string; committed_at: string | null; receipt: string | null }

export function readLog(portfolioId: string): LoggedEntry[] {
  const rows = ledger().prepare("SELECT seq, entry FROM entries WHERE portfolio_id = ? ORDER BY seq").all(portfolioId) as EntryRow[];
  return rows.map(r => ({ seq: r.seq, entry: JSON.parse(r.entry) as Entry }));
}
export function requireLog(portfolioId: string): LoggedEntry[] {
  const log = readLog(portfolioId);
  if (!log.length) throw new LedgerError({ code: "portfolio_not_found", detail: portfolioId });
  return log;
}

export function listPortfolios() {
  const rows = ledger().prepare(`SELECT e.portfolio_id AS id, e.entry, (SELECT MAX(seq) FROM entries x WHERE x.portfolio_id = e.portfolio_id) AS revision
    FROM entries e WHERE e.seq = 1 ORDER BY e.portfolio_id`).all() as { id: string; entry: string; revision: number }[];
  return rows.map(r => {
    const p = JSON.parse(r.entry) as Extract<Entry, { type: "portfolio" }>;
    return { portfolioId: r.id, label: p.label, mode: p.mode, baseCurrency: p.baseCurrency, revision: r.revision };
  });
}

/** Raw log with its audit fields. Reading every page is a complete export. */
export function listEntries(portfolioId: string, afterSeq: number, limit: number) {
  const revision = requireLog(portfolioId).at(-1)!.seq;
  const rows = ledger().prepare("SELECT * FROM entries WHERE portfolio_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(portfolioId, afterSeq, limit) as EntryRow[];
  const last = rows.at(-1)?.seq;
  return { portfolioId, revision, nextAfterSeq: last && last < revision ? last : null,
    entries: rows.map(r => ({ seq: r.seq, recordedAt: r.recorded_at, actor: r.actor, operationId: r.operation_id, entry: JSON.parse(r.entry) as Entry })) };
}

const assertMode = (log: LoggedEntry[]) => {
  const first = log[0]?.entry;
  if (first?.type === "portfolio" && first.mode === "REAL" && !realEnabled())
    throw new LedgerError({ code: "real_portfolio_not_enabled", detail: "The owner has not enabled recording real holdings on this server" });
};
const today = () => new Date().toISOString().slice(0, 10);

function operation(id: string, actor: string): OperationRow {
  const row = ledger().prepare("SELECT * FROM operations WHERE id = ? AND actor = ?").get(id, actor) as OperationRow | undefined;
  if (!row) throw new LedgerError({ code: "operation_not_found" });
  return row;
}
export function operationStatus(id: string, actor: string) {
  const row = operation(id, actor);
  return { operationId: row.id, portfolioId: row.portfolio_id, state: row.committed_at ? "committed" as const : "prepared" as const,
    payloadHash: row.payload_hash, expectedRevision: row.expected_revision, preparedAt: row.prepared_at,
    receipt: row.receipt ? JSON.parse(row.receipt) as Receipt : null };
}
export interface Receipt { operationId: string; portfolioId: string; revisionBefore: number; revisionAfter: number; firstSeq: number | null; lastSeq: number | null; recorded: number; skipped: Issue[]; committedAt: string }

/** Validate and store a proposal. Nothing is recorded in the ledger. */
export function prepare(input: { portfolioId: string; idempotencyKey: string; entries: Entry[] }, actor: string, prices?: PriceLookup) {
  const entries = input.entries.map(e => entrySchema.parse(e)), payload = canonical(entries);
  const payloadHash = crypto.createHash("sha256").update(`${input.portfolioId}\n${payload}`).digest("hex");
  const existing = ledger().prepare("SELECT * FROM operations WHERE portfolio_id = ? AND actor = ? AND idempotency_key = ?")
    .get(input.portfolioId, actor, input.idempotencyKey) as OperationRow | undefined;
  if (existing && existing.payload_hash !== payloadHash) throw new LedgerError({ code: "idempotency_key_reused_with_different_entries" });
  if (existing?.committed_at) return operationStatus(existing.id, actor);

  const log = readLog(input.portfolioId), { added, skipped, warnings } = propose(log, entries, today());
  const next = [...log, ...added];
  assertMode(next);
  const revision = log.at(-1)?.seq ?? 0, id = existing?.id ?? crypto.randomUUID();
  if (existing) ledger().prepare("UPDATE operations SET expected_revision = ? WHERE id = ?").run(revision, id);
  else {
    assertHeadroom(payload.length * 4);
    ledger().prepare("INSERT INTO operations (id, portfolio_id, actor, idempotency_key, payload_hash, expected_revision, entries, prepared_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, input.portfolioId, actor, input.idempotencyKey, payloadHash, revision, payload, new Date().toISOString());
  }
  return { operationId: id, portfolioId: input.portfolioId, state: "prepared" as const, payloadHash, expectedRevision: revision,
    willRecord: added, skipped, warnings, before: log.length ? view(log, today(), prices) : null, after: view(next, today(), prices) };
}

/** Record a prepared operation once. Repeating the call returns the first receipt. */
export function commit(input: { operationId: string; payloadHash: string; expectedRevision: number }, actor: string): Receipt {
  const db = ledger();
  return db.transaction((): Receipt => {
    const row = operation(input.operationId, actor);
    if (row.payload_hash !== input.payloadHash) throw new LedgerError({ code: "payload_hash_mismatch" });
    if (row.receipt) return JSON.parse(row.receipt) as Receipt;
    const log = readLog(row.portfolio_id), revision = log.at(-1)?.seq ?? 0;
    if (revision !== input.expectedRevision || revision !== row.expected_revision)
      throw new LedgerError({ code: "revision_conflict", detail: `ledger is at ${revision}; prepare again and review the new preview` });
    const { added, skipped } = propose(log, JSON.parse(row.entries) as Entry[], today());
    assertMode([...log, ...added]);
    assertHeadroom(row.entries.length * 4);
    const committedAt = new Date().toISOString();
    const insert = db.prepare("INSERT INTO entries (portfolio_id, seq, entry, operation_id, actor, recorded_at) VALUES (?,?,?,?,?,?)");
    for (const l of added) insert.run(row.portfolio_id, l.seq, canonical(l.entry), row.id, actor, committedAt);
    const receipt: Receipt = { operationId: row.id, portfolioId: row.portfolio_id, revisionBefore: revision, revisionAfter: added.at(-1)?.seq ?? revision,
      firstSeq: added[0]?.seq ?? null, lastSeq: added.at(-1)?.seq ?? null, recorded: added.length, skipped, committedAt };
    db.prepare("UPDATE operations SET committed_at = ?, receipt = ? WHERE id = ?").run(committedAt, JSON.stringify(receipt), row.id);
    return receipt;
  }).immediate();
}
