import { DurableObject } from "cloudflare:workers";
import {
  type Authorization,
  type BlobRecord,
  checkBlobName,
  fail,
  LIMITS,
  type Machine,
  ok,
  parseToken,
  type Result,
} from "./contracts";

type BlobRow = { name: string; uid: string; created_at: string };
type MachineRow = {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
};
const MACHINE_COLUMNS = "id, label, created_at, last_used_at";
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

// Single instance (idFromName("account")). Stores only SHA-256 of tokens.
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
      });
    });
  }

  async authorize(
    token: string,
    blobName: string | null,
  ): Promise<Result<Authorization>> {
    const parsed = parseToken(token);
    if (!parsed)
      return fail("UNAUTHORIZED", "A valid machine token is required");
    // Hash before reading the row so revocation cannot race an asynchronous digest.
    const hash = await tokenHash(token);
    return this.ctx.storage.transactionSync(() => {
      const machine = this.ctx.storage.sql
        .exec<MachineRow & { token_hash: string }>(
          `SELECT ${MACHINE_COLUMNS}, token_hash FROM machines WHERE id = ?`,
          parsed.id,
        )
        .toArray()[0];
      if (
        !machine ||
        !crypto.subtle.timingSafeEqual(
          encoder.encode(hash),
          encoder.encode(machine.token_hash),
        )
      ) {
        return fail("UNAUTHORIZED", "A valid machine token is required");
      }
      const now = Date.now();
      if (
        machine.last_used_at === null ||
        now - Date.parse(machine.last_used_at) > 60_000
      ) {
        this.ctx.storage.sql.exec(
          "UPDATE machines SET last_used_at = ? WHERE id = ?",
          new Date(now).toISOString(),
          machine.id,
        );
      }
      const blob =
        blobName === null
          ? null
          : this.ctx.storage.sql
              .exec<BlobRow>(
                "SELECT name, uid, created_at FROM blobs WHERE name = ?",
                blobName,
              )
              .toArray()[0];
      if (blob === undefined)
        return fail("NOT_FOUND", `Blob '${blobName}' not found`);
      return ok({ machine: { id: machine.id, label: machine.label }, blob });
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

  deleteBlob(name: string): Result<BlobRecord> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<BlobRow>(
          "DELETE FROM blobs WHERE name = ? RETURNING name, uid, created_at",
          name,
        )
        .toArray()[0];
      return row ? ok(row) : fail("NOT_FOUND", `Blob '${name}' not found`);
    });
  }

  listMachines(): Machine[] {
    return this.ctx.storage.sql
      .exec<MachineRow>(
        `SELECT ${MACHINE_COLUMNS} FROM machines ORDER BY created_at, id`,
      )
      .toArray();
  }

  async addMachine(
    label: string,
  ): Promise<Result<{ machine: Machine; token: string }>> {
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
    const machine: Machine = {
      id,
      label: trimmed,
      created_at: new Date().toISOString(),
      last_used_at: null,
    };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO machines (id, label, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL)",
        id,
        trimmed,
        hash,
        machine.created_at,
      );
    });
    return ok({ machine, token });
  }

  revokeMachine(id: string): Result<Machine> {
    return this.ctx.storage.transactionSync(() => {
      const machine = this.ctx.storage.sql
        .exec<MachineRow>(
          `DELETE FROM machines WHERE id = ? RETURNING ${MACHINE_COLUMNS}`,
          id,
        )
        .toArray()[0];
      return machine ? ok(machine) : fail("NOT_FOUND", "Machine not found");
    });
  }
}
