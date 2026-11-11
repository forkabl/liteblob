// Shared types and rules. Durable Objects return Result values instead of
// throwing, because custom error classes do not survive JS RPC.

export const LIMITS = {
  entryBytes: 1024 * 1024,
  pathBytes: 512,
  listDefault: 100,
  listMax: 200,
  searchDefault: 20,
  searchMax: 50,
  labelMax: 64,
} as const;

export type ErrorCode =
  | "INVALID"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "ALREADY_EXISTS"
  | "PRECONDITION_REQUIRED"
  | "TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE";

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  current_version?: number;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ErrorBody };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(
  code: ErrorCode,
  message: string,
  current_version?: number,
): Result<T> => ({
  ok: false,
  error:
    current_version === undefined
      ? { code, message }
      : { code, message, current_version },
});

export class LiteblobError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly currentVersion?: number,
  ) {
    super(message);
    this.name = "LiteblobError";
  }

  get body(): ErrorBody {
    return this.currentVersion === undefined
      ? { code: this.code, message: this.message }
      : {
          code: this.code,
          message: this.message,
          current_version: this.currentVersion,
        };
  }
}

export function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  throw new LiteblobError(
    result.error.code,
    result.error.message,
    result.error.current_version,
  );
}

// Entries

export interface EntrySummary {
  path: string;
  version: number;
  size: number; // UTF-8 bytes
  updated_by: string; // connection id, informational only
  updated_at: string; // ISO 8601
}

export interface Entry extends EntrySummary {
  content: string;
}

export interface EntryPage {
  entries: EntrySummary[];
  cursor: string | null; // opaque; null when there are no more pages
}

export interface ExportPage {
  entries: Entry[];
  cursor: string | null;
}

export interface SearchHit {
  path: string;
  version: number;
  snippet: string;
  rank: number; // FTS5 bm25, lower is better
}

export interface BlobSearchHit extends SearchHit {
  blob: string;
}

export interface BlobStats {
  entries: number;
  bytes: number;
}

// Account

export interface BlobRecord {
  name: string;
  uid: string; // internal id, used with idFromName for the BlobStore DO
  created_at: string;
}

/** A token scoped to exactly one blob, usually one per machine. */
export interface Connection {
  id: string; // 16 hex characters, also the token's public part
  label: string;
  blob: string; // blob name
  created_at: string;
  last_used_at: string | null;
}

export interface Authorization {
  connection: { id: string; label: string };
  blob: BlobRecord;
}

// Validation

const BLOB_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PATH_CHARS = /^[A-Za-z0-9._\-/]+$/;
const TOKEN = /^lb_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const encoder = new TextEncoder();

export const byteLength = (text: string): number =>
  encoder.encode(text).byteLength;

export function checkBlobName(name: string): Result<string> {
  return BLOB_NAME.test(name)
    ? ok(name)
    : fail(
        "INVALID",
        "Blob names are 1-63 characters of a-z, 0-9 and '-', starting with a letter or digit",
      );
}

export function checkPath(path: string): Result<string> {
  if (path.length === 0 || byteLength(path) > LIMITS.pathBytes) {
    return fail("INVALID", `Paths are 1-${LIMITS.pathBytes} bytes`);
  }
  if (!PATH_CHARS.test(path)) {
    return fail("INVALID", "Paths may only contain A-Z a-z 0-9 . _ - /");
  }
  if (
    path
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return fail(
      "INVALID",
      "Paths may not start or end with '/' or contain empty, '.' or '..' segments",
    );
  }
  return ok(path);
}

export function checkContent(content: string): Result<string> {
  return byteLength(content) <= LIMITS.entryBytes
    ? ok(content)
    : fail("TOO_LARGE", `Entries are at most ${LIMITS.entryBytes} bytes`);
}

export function parseToken(
  token: string,
): { id: string; secret: string } | null {
  const match = TOKEN.exec(token);
  return match?.[1] && match[2] ? { id: match[1], secret: match[2] } : null;
}
