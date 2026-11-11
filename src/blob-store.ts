import { DurableObject } from "cloudflare:workers";
import {
  type BlobStats,
  byteLength,
  checkPath,
  type Entry,
  type EntryPage,
  type EntrySummary,
  type ExportPage,
  fail,
  LIMITS,
  ok,
  type Result,
  type SearchHit,
} from "./contracts";

type SummaryRow = { [Key in keyof EntrySummary]: EntrySummary[Key] };
type EntryRow = SummaryRow & { content: string };
type StoredEntry = EntryRow & { id: number; deleted: number };
type SearchRow = { [Key in keyof SearchHit]: SearchHit[Key] };

const SUMMARY_COLUMNS = "path, version, size, updated_by, updated_at";
const ENTRY_COLUMNS = `${SUMMARY_COLUMNS}, content`;

function summary(entry: EntrySummary): EntrySummary {
  const { path, version, size, updated_by, updated_at } = entry;
  return { path, version, size, updated_by, updated_at };
}

function after(cursor: string | null): Result<string> {
  if (cursor === null) return ok("");
  try {
    const path = checkPath(atob(cursor));
    if (path.ok) return path;
  } catch {
    // Both malformed base64 and invalid decoded paths are invalid cursors.
  }
  return fail("INVALID", "Invalid pagination cursor");
}

function page<T extends { path: string }>(rows: T[], limit: number) {
  const entries = rows.slice(0, limit);
  const last = entries.at(-1);
  return {
    entries,
    cursor: rows.length > limit && last ? btoa(last.path) : null,
  };
}

export class BlobStore extends DurableObject<Env> {
  private destroyed = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.destroyed = ctx.storage.kv.get<boolean>("destroyed") ?? false;
      if (this.destroyed) return;
      ctx.storage.transactionSync(() => {
        const sql = ctx.storage.sql;
        sql.exec(
          "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)",
        );
        const { version } = sql
          .exec<{ version: number }>(
            "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
          )
          .one();
        if (version < 1) {
          sql.exec(`CREATE TABLE entries (
            id INTEGER PRIMARY KEY,
            path TEXT NOT NULL UNIQUE,
            content TEXT NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL,
            size INTEGER NOT NULL,
            updated_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )`);
          sql.exec(`CREATE VIRTUAL TABLE entry_search USING fts5(
            path, content, content='entries', content_rowid='id', tokenize='unicode61'
          )`);
          sql.exec("INSERT INTO schema_migrations (version) VALUES (1)");
        }
      });
    });
  }

  list(
    prefix: string,
    cursor: string | null,
    limit: number,
  ): Result<EntryPage> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    const decoded = after(cursor);
    if (!decoded.ok) return decoded;
    const inclusive = prefix > decoded.value;
    const start = inclusive ? prefix : decoded.value;
    const rows = this.ctx.storage.sql
      .exec<SummaryRow>(
        `SELECT ${SUMMARY_COLUMNS} FROM entries
         WHERE path ${inclusive ? ">=" : ">"} ? AND path < ? AND deleted = 0
         ORDER BY path LIMIT ?`,
        start,
        `${prefix}~`,
        limit + 1,
      )
      .toArray();
    return ok(page(rows, limit));
  }

  read(path: string): Result<Entry> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    const entry = this.current(path);
    return entry && !entry.deleted
      ? ok({ ...summary(entry), content: entry.content })
      : fail("NOT_FOUND", `Entry '${path}' not found`);
  }

  write(
    path: string,
    content: string,
    expectedVersion: number,
    by: string,
  ): Result<EntrySummary> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    return this.ctx.storage.transactionSync(() => {
      const current = this.current(path);
      const version = current && !current.deleted ? current.version : 0;
      if (expectedVersion !== version) {
        return fail("CONFLICT", "Entry version does not match", version);
      }
      return this.save(path, content, by, current);
    });
  }

  append(path: string, text: string, by: string): Result<EntrySummary> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    return this.ctx.storage.transactionSync(() => {
      const current = this.current(path);
      return this.save(path, (current?.content ?? "") + text, by, current);
    });
  }

  remove(
    path: string,
    expectedVersion: number | null,
  ): Result<{ path: string }> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    return this.ctx.storage.transactionSync(() => {
      const current = this.current(path);
      if (!current || current.deleted)
        return fail("NOT_FOUND", `Entry '${path}' not found`);
      if (expectedVersion !== null && current.version !== expectedVersion) {
        return fail(
          "CONFLICT",
          "Entry version does not match",
          current.version,
        );
      }
      this.unindex(current);
      this.ctx.storage.sql.exec(
        `UPDATE entries SET deleted = 1, content = '', size = 0,
           version = version + 1, updated_at = ? WHERE path = ?`,
        new Date().toISOString(),
        path,
      );
      return ok({ path });
    });
  }

  search(query: string, limit: number): Result<SearchHit[]> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    const terms = query.replaceAll("\0", " ").trim().split(/\s+/u);
    if (terms.length === 1 && terms[0] === "") {
      return fail("INVALID", "Search query is empty");
    }
    const match = terms
      .map((term) => `"${term.replaceAll('"', '""')}"`)
      .join(" AND ");
    try {
      return ok(
        this.ctx.storage.sql
          .exec<SearchRow>(
            `SELECT entries.path, entries.version,
               snippet(entry_search, -1, '[', ']', '...', 32) AS snippet,
               bm25(entry_search) AS rank
             FROM entry_search JOIN entries ON entries.id = entry_search.rowid
             WHERE entry_search MATCH ? AND entries.deleted = 0 ORDER BY rank, entries.path LIMIT ?`,
            match,
            limit,
          )
          .toArray(),
      );
    } catch {
      return fail("INVALID", "Search query could not be parsed");
    }
  }

  exportPage(cursor: string | null, limit: number): Result<ExportPage> {
    if (this.destroyed) return fail("NOT_FOUND", "Blob not found");
    const decoded = after(cursor);
    if (!decoded.ok) return decoded;
    const rows = this.ctx.storage.sql.exec<EntryRow>(
      `SELECT ${ENTRY_COLUMNS} FROM entries WHERE path > ? AND deleted = 0 ORDER BY path LIMIT ?`,
      decoded.value,
      limit + 1,
    );
    const entries: Entry[] = [];
    let bytes = 0;
    for (const row of rows) {
      const last = entries.at(-1);
      // Keep RPC pages comfortably below the 32 MiB serialized message limit.
      if (
        last &&
        (entries.length === limit || bytes + row.size > 4 * LIMITS.entryBytes)
      ) {
        return ok({ entries, cursor: btoa(last.path) });
      }
      entries.push(row);
      bytes += row.size;
    }
    return ok({ entries, cursor: null });
  }

  stats(): BlobStats {
    if (this.destroyed) return { entries: 0, bytes: 0 };
    return this.ctx.storage.sql
      .exec<{ entries: number; bytes: number }>(
        "SELECT COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes FROM entries WHERE deleted = 0",
      )
      .one();
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAll();
      this.ctx.storage.kv.put("destroyed", true);
    });
  }

  private current(path: string): StoredEntry | undefined {
    return this.ctx.storage.sql
      .exec<StoredEntry>(
        `SELECT id, deleted, ${ENTRY_COLUMNS} FROM entries WHERE path = ?`,
        path,
      )
      .toArray()[0];
  }

  private unindex(entry: StoredEntry): void {
    // External-content FTS rows must be deleted with their original indexed text.
    this.ctx.storage.sql.exec(
      `INSERT INTO entry_search (entry_search, rowid, path, content)
       VALUES ('delete', ?, ?, ?)`,
      entry.id,
      entry.path,
      entry.content,
    );
  }

  private save(
    path: string,
    content: string,
    by: string,
    current: StoredEntry | undefined,
  ): Result<EntrySummary> {
    const size = byteLength(content);
    if (size > LIMITS.entryBytes) {
      return fail(
        "TOO_LARGE",
        `Entries are at most ${LIMITS.entryBytes} bytes`,
      );
    }
    const entry = {
      path,
      version: (current?.version ?? 0) + 1,
      size,
      updated_by: by,
      updated_at: new Date().toISOString(),
    };
    if (current && !current.deleted) this.unindex(current);
    const { id } = this.ctx.storage.sql
      .exec<{ id: number }>(
        `INSERT INTO entries (path, content, version, size, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET content = excluded.content, deleted = 0,
           version = excluded.version, size = excluded.size,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at
         RETURNING id`,
        path,
        content,
        entry.version,
        size,
        by,
        entry.updated_at,
        entry.updated_at,
      )
      .one();
    this.ctx.storage.sql.exec(
      "INSERT INTO entry_search (rowid, path, content) VALUES (?, ?, ?)",
      id,
      path,
      content,
    );
    return ok(entry);
  }
}
