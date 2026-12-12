/**
 * Turso (local embedded) database connection layer — PARALLEL to the pg module.
 *
 * Phase 2 of the memory-first + Turso migration. Backed by the new Rust Turso
 * engine via `@tursodatabase/database`, running on a LOCAL embedded file
 * (default `./data.db`). This is local-only — there is no Turso Cloud / remote
 * URL here by design.
 *
 * Exposes the SAME surface as `db/index.ts` (query / getClient / withTransaction
 * / closePool / testConnection) with a pg-like result shape ({ rows, rowCount })
 * so callers of query()/withTransaction() do not change at cutover (Phase 2.7).
 *
 * VERIFIED against @tursodatabase/database 0.6.1 ($N binding re-verified on 0.8.4):
 *  - pg-style `$N` placeholders are treated as NAMED parameters whose index
 *    comes from first-occurrence order, NOT from N. execOn() therefore binds a
 *    named-args object keyed by number ({'1': v1, ...}) to get true $N
 *    semantics; never spread positional args.
 *  - `RETURNING` works; `.reader` distinguishes row-returning statements from
 *    write-only ones (used to map rowCount correctly).
 *  - json1 (`->>`, `json_each`, `json_extract`, `json_patch`), AUTOINCREMENT,
 *    triggers, partial/expression indexes, and ON CONFLICT/excluded all work.
 *  - Known gap: `ORDER BY` inside aggregate functions is not supported yet, so
 *    repository queries must avoid `json_group_array(... ORDER BY ...)`.
 *
 * CONCURRENCY MODEL: a single shared connection. `withTransaction` serializes
 * transactions against each other with an in-process mutex so a BEGIN..COMMIT
 * block is never interleaved with another transaction. Non-transactional
 * `query()` calls run directly (the driver serializes individual statements).
 * This is sufficient because the memory-first refactor (Phase 1) made gameplay
 * DB writes infrequent and batched; contention is minimal for a local dev DB.
 */

import { fileURLToPath } from 'url';
import { dirname, join, isAbsolute } from 'path';
import { connect, type Database } from '@tursodatabase/database';

let dbPromise: Promise<Database> | null = null;

/**
 * Resolve the database file path. Defaults to `<repoRoot>/data.db` computed from
 * this module's location, so every entry point (server, migrate, data:import)
 * hits the SAME file regardless of the cwd they were launched from. A relative
 * `TURSO_PATH` is likewise anchored to the repo root; an absolute one is used
 * as-is. Always a LOCAL file — never a cloud URL.
 */
function resolveDbPath(): string {
  // src/db/turso (tsx) or dist/db/turso (compiled) -> up 5 to the repo root.
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..', '..', '..', '..', '..');
  const configured = process.env.TURSO_PATH;
  if (!configured) return join(repoRoot, 'data.db');
  return isAbsolute(configured) ? configured : join(repoRoot, configured);
}

/**
 * Lazily open (and memoize) the local Turso database connection.
 */
export function getClient(): Promise<Database> {
  if (!dbPromise) {
    const path = resolveDbPath();
    dbPromise = (async () => {
      const db = await connect(path);
      await db.exec('PRAGMA journal_mode = WAL');
      await db.exec('PRAGMA foreign_keys = ON');
      return db;
    })();
  }
  return dbPromise;
}

/** pg.QueryResult-like shape so existing callers keep using `.rows` / `.rowCount`. */
export interface QueryResultLike<T> {
  rows: T[];
  rowCount: number;
  lastInsertRowid?: number | bigint;
}

/**
 * The threaded transaction client. It exposes a pg-style `.query()` so the two
 * call patterns in the codebase both work unchanged:
 *   - `query(sql, params, client)` — module function, client threaded (most repos)
 *   - `client.query(sql, params)`  — direct pg-style on the client (legacy sites)
 * Both run on the same open transaction.
 */
export interface TursoExecutor {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResultLike<T>>;
}

// In-process mutex used to keep transactions from overlapping on the shared
// connection. Resolves in FIFO order.
let txLock: Promise<unknown> = Promise.resolve();
function withTxLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = txLock.then(fn, fn);
  // Keep the chain alive regardless of success/failure, without leaking rejections.
  txLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Mirror what the pg driver did for jsonb/array columns: parse JSON-looking
 * string values back into objects/arrays on read. We only attempt strings that
 * begin with `{` or `[` (object/array JSON); scalar-jsonb (numbers, quoted
 * strings like game_settings.value) is left as-is for callers that parse it
 * themselves (e.g. settingsRepository.parseJsonbValue). Non-JSON text (names,
 * descriptions) is returned untouched.
 */
function maybeParseJson(value: unknown): unknown {
  if (typeof value !== 'string' || value.length === 0) return value;
  const c = value.charCodeAt(0);
  if (c !== 0x7b /* { */ && c !== 0x5b /* [ */) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * JSON-encode a plain-object parameter for binding. Companion to the array
 * seam in execOn(): the driver cannot bind JS objects, arrays are JSON-encoded
 * automatically by execOn, and objects must be encoded by the caller via this
 * helper so the encoding rule lives in one place.
 */
export function jsonParam(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  return value;
}

async function execOn<T>(db: Database, text: string, params?: unknown[]): Promise<QueryResultLike<T>> {
  const stmt = await db.prepare(text);
  // Former Postgres array columns (text[]) are stored as JSON TEXT. SQLite can't
  // bind a JS array, so JSON-encode any array param here (a single, uniform seam
  // for every write path). Already-stringified JSON args pass through untouched.
  const args = (params ?? []).map((p) => (Array.isArray(p) ? JSON.stringify(p) : p));
  // The engine assigns `$N` placeholders indices by FIRST-OCCURRENCE order in
  // the SQL, ignoring the number itself (verified on 0.6.1: `SELECT $2, $1`
  // spread-bound with [a, b] gives $2=a, $1=b). Spreading args positionally
  // therefore mis-binds any query whose placeholders are not written in strict
  // numeric order — silently putting values in the wrong columns. Binding a
  // named-args object keyed by the number (`{'1': v}` binds the parameter
  // NAMED $1) is order-independent and also handles repeated placeholders, so
  // it restores true pg-style $N semantics for every query.
  const named: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) named[String(i + 1)] = args[i];
  const bound = args.length > 0 ? [named] : [];
  if (stmt.reader) {
    const rows = (await stmt.all(...bound)) as Record<string, unknown>[];
    // Deserialize jsonb/array columns (pg auto-parsed these; the Turso driver
    // returns raw TEXT, so do it here uniformly).
    for (const row of rows) {
      for (const key in row) row[key] = maybeParseJson(row[key]);
    }
    return { rows: rows as T[], rowCount: rows.length };
  }
  const info = await stmt.run(...bound);
  return { rows: [], rowCount: info.changes ?? 0, lastInsertRowid: info.lastInsertRowid };
}

/**
 * Run a SQL statement. Mirrors `db/index.ts` query(): optional params and an
 * optional transaction executor (third arg). When a `txClient` is supplied the
 * statement runs directly on it (already inside the caller's transaction and
 * lock); otherwise it runs on the shared connection.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[],
  txClient?: TursoExecutor
): Promise<QueryResultLike<T>> {
  // Inside a transaction: delegate to the threaded client (same open tx).
  if (txClient) return txClient.query<T>(text, params);

  const start = Date.now();
  const result = await execOn<T>(await getClient(), text, params);
  if (process.env.NODE_ENV === 'development') {
    console.log('Executed query (turso)', { text: text.substring(0, 50), duration: Date.now() - start, rows: result.rowCount });
  }
  return result;
}

/** Verify the database is reachable. Parallel to the pg testConnection(). */
export async function testConnection(): Promise<boolean> {
  try {
    const db = await getClient();
    const stmt = await db.prepare('SELECT 1');
    await stmt.all();
    console.log('Database connection successful (turso)');
    return true;
  } catch (error) {
    console.error('Database connection failed (turso):', error);
    return false;
  }
}

/** Close the connection. Parallel to the pg closePool(). */
export async function closePool(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    await db.close();
    dbPromise = null;
  }
}

/**
 * Execute a function within a transaction. Mirrors `db/index.ts`
 * withTransaction(): the callback receives an executor it threads into query()
 * calls (third arg) so they run inside the transaction. Transactions are
 * serialized against each other on the shared connection.
 */
export async function withTransaction<T>(
  fn: (txClient: TursoExecutor) => Promise<T>
): Promise<T> {
  return withTxLock(async () => {
    const db = await getClient();
    await db.exec('BEGIN');
    // Adapter exposing pg-style .query() that runs on this open transaction.
    const client: TursoExecutor = {
      query: <T = Record<string, unknown>>(text: string, params?: unknown[]) => execOn<T>(db, text, params),
    };
    try {
      const result = await fn(client);
      await db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        await db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors to avoid masking the original error.
      }
      throw error;
    }
  });
}
