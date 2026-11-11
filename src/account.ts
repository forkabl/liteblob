import { DurableObject } from "cloudflare:workers";
import {
  type Authorization,
  type BlobRecord,
  type Connection,
  checkBlobName,
  fail,
  LIMITS,
  ok,
  parseToken,
  type Result,
} from "./contracts";

type BlobRow = { name: string; uid: string; created_at: string };
type ConnectionRow = {
  id: string;
  label: string;
  blob: string;
  created_at: string;
  last_used_at: string | null;
};
// Each connection is a token scoped to exactly one blob.
const CONNECTION_COLUMNS =
  "connections.id, connections.label, blobs.name AS blob, connections.created_at, connections.last_used_at";
const encoder = new TextEncoder();
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
async function tokenHash(token: string): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(token)),
    ),
  );
}

// Single instance (idFromName("account")). Holds the blob registry and
// blob-scoped connection tokens. Stores only SHA-256 of tokens.
export class Account extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.transactionSync(() => {
        const sql = ctx.storage.sql;
        sql.exec(
          "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)",
        );
        const version =
          sql
            .exec<{ version: number }>(
              "SELECT MAX(version) AS version FROM schema_migrations",
            )
            .one().version ?? 0;
        if (version < 1) {
          sql.exec(
            "CREATE TABLE blobs (name TEXT PRIMARY KEY, uid TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)",
          );
          sql.exec(
            "CREATE TABLE machines (id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT)",
          );
          sql.exec("INSERT INTO schema_migrations (version) VALUES (1)");
        }
        if (version < 2) {
          // Tokens became blob-scoped connections. Unscoped machine tokens
          // from version 1 cannot be mapped to a blob, so they are dropped.
          sql.exec("DROP TABLE machines");
          sql.exec(
            "CREATE TABLE connections (id TEXT PRIMARY KEY, blob_uid TEXT NOT NULL, label TEXT NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT)",
          );
          sql.exec(
            "CREATE INDEX connections_by_blob ON connections (blob_uid)",
          );
          sql.exec("INSERT INTO schema_migrations (version) VALUES (2)");
        }
      });
    });
  }

  /** Verifies a connection token and resolves the one blob it is scoped to. */
  async authorize(token: string): Promise<Result<Authorization>> {
    const parsed = parseToken(token);
    if (!parsed) return fail("UNAUTHORIZED", "A valid token is required");
    // Hash before reading the row so revocation cannot race an asynchronous digest.
    const hash = await tokenHash(token);
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<{
          id: string;
          label: string;
          token_hash: string;
          last_used_at: string | null;
          name: string;
          uid: string;
          created_at: string;
        }>(
          `SELECT connections.id, connections.label, connections.token_hash, connections.last_used_at,
             blobs.name, blobs.uid, blobs.created_at
           FROM connections JOIN blobs ON blobs.uid = connections.blob_uid
           WHERE connections.id = ?`,
          parsed.id,
        )
        .toArray()[0];
      if (
        !row ||
        !crypto.subtle.timingSafeEqual(
          encoder.encode(hash),
          encoder.encode(row.token_hash),
        )
      ) {
        return fail("UNAUTHORIZED", "A valid token is required");
      }
      const now = Date.now();
      if (
        row.last_used_at === null ||
        now - Date.parse(row.last_used_at) > 60_000
      ) {
        this.ctx.storage.sql.exec(
          "UPDATE connections SET last_used_at = ? WHERE id = ?",
          new Date(now).toISOString(),
          row.id,
        );
      }
      return ok({
        connection: { id: row.id, label: row.label },
        blob: { name: row.name, uid: row.uid, created_at: row.created_at },
      });
    });
  }

  listBlobs(): BlobRecord[] {
    return this.ctx.storage.sql
      .exec<BlobRow>("SELECT name, uid, created_at FROM blobs ORDER BY name")
      .toArray();
  }

  createBlob(name: string): Result<BlobRecord> {
    const valid = checkBlobName(name);
    if (!valid.ok) return valid;
    return this.ctx.storage.transactionSync(() => {
      if (
        this.ctx.storage.sql
          .exec("SELECT name FROM blobs WHERE name = ?", name)
          .toArray().length > 0
      ) {
        return fail("ALREADY_EXISTS", `Blob '${name}' already exists`);
      }
      const blob = {
        name,
        uid: crypto.randomUUID(),
        created_at: new Date().toISOString(),
      };
      this.ctx.storage.sql.exec(
        "INSERT INTO blobs (name, uid, created_at) VALUES (?, ?, ?)",
        blob.name,
        blob.uid,
        blob.created_at,
      );
      return ok(blob);
    });
  }

  /** Removes the blob and every connection to it; the caller destroys the BlobStore. */
  deleteBlob(name: string): Result<BlobRecord> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<BlobRow>(
          "DELETE FROM blobs WHERE name = ? RETURNING name, uid, created_at",
          name,
        )
        .toArray()[0];
      if (!row) return fail("NOT_FOUND", `Blob '${name}' not found`);
      this.ctx.storage.sql.exec(
        "DELETE FROM connections WHERE blob_uid = ?",
        row.uid,
      );
      return ok(row);
    });
  }

  listConnections(): Connection[] {
    return this.ctx.storage.sql
      .exec<ConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM connections JOIN blobs ON blobs.uid = connections.blob_uid
         ORDER BY blobs.name, connections.created_at, connections.id`,
      )
      .toArray();
  }

  /** Returns the full token exactly once. Format: lb_<16 hex id>_<43 base64url secret>. */
  async addConnection(
    blobName: string,
    label: string,
  ): Promise<Result<{ connection: Connection; token: string }>> {
    const trimmed = label.trim();
    if (trimmed.length === 0 || trimmed.length > LIMITS.labelMax) {
      return fail("INVALID", `Labels are 1-${LIMITS.labelMax} characters`);
    }
    const id = hex(crypto.getRandomValues(new Uint8Array(8)));
    const secret = btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const token = `lb_${id}_${secret}`;
    const hash = await tokenHash(token);
    return this.ctx.storage.transactionSync(() => {
      const blob = this.ctx.storage.sql
        .exec<BlobRow>(
          "SELECT name, uid, created_at FROM blobs WHERE name = ?",
          blobName,
        )
        .toArray()[0];
      if (!blob) return fail("NOT_FOUND", `Blob '${blobName}' not found`);
      const connection: Connection = {
        id,
        label: trimmed,
        blob: blob.name,
        created_at: new Date().toISOString(),
        last_used_at: null,
      };
      this.ctx.storage.sql.exec(
        "INSERT INTO connections (id, blob_uid, label, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, NULL)",
        id,
        blob.uid,
        trimmed,
        hash,
        connection.created_at,
      );
      return ok({ connection, token });
    });
  }

  revokeConnection(id: string): Result<Connection> {
    return this.ctx.storage.transactionSync(() => {
      const connection = this.ctx.storage.sql
        .exec<ConnectionRow>(
          `SELECT ${CONNECTION_COLUMNS} FROM connections JOIN blobs ON blobs.uid = connections.blob_uid
           WHERE connections.id = ?`,
          id,
        )
        .toArray()[0];
      if (!connection) return fail("NOT_FOUND", "Connection not found");
      this.ctx.storage.sql.exec("DELETE FROM connections WHERE id = ?", id);
      return ok(connection);
    });
  }
}
