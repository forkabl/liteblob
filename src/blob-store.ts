import { DurableObject } from "cloudflare:workers";
import type {
  BlobStats,
  Entry,
  EntryPage,
  EntrySummary,
  ExportPage,
  Result,
  SearchHit,
} from "./contracts";

// One instance per blob. Owner: worker A. Every mutation runs in transactionSync,
// and FTS rows are written in the same transaction as entries.
// Inputs (paths, sizes, limits) are validated by the service before they get here,
// but the DO must still enforce size limits on append, where the result size is only
// known inside the transaction.
export class BlobStore extends DurableObject<Env> {
  list(_prefix: string, _cursor: string | null, _limit: number): EntryPage {
    throw new Error("not implemented");
  }

  read(_path: string): Result<Entry> {
    throw new Error("not implemented");
  }

  // expectedVersion 0 = must not exist. Mismatch = CONFLICT with current_version
  // (0 when the entry does not exist).
  write(
    _path: string,
    _content: string,
    _expectedVersion: number,
    _by: string,
  ): Result<EntrySummary> {
    throw new Error("not implemented");
  }

  // Creates the entry when missing. Never conflicts. TOO_LARGE if the result exceeds the limit.
  append(_path: string, _text: string, _by: string): Result<EntrySummary> {
    throw new Error("not implemented");
  }

  // expectedVersion null = unconditional.
  remove(
    _path: string,
    _expectedVersion: number | null,
  ): Result<{ path: string }> {
    throw new Error("not implemented");
  }

  // FTS5 over path and content. A malformed query returns INVALID, never a 500.
  search(_query: string, _limit: number): Result<SearchHit[]> {
    throw new Error("not implemented");
  }

  exportPage(_cursor: string | null, _limit: number): ExportPage {
    throw new Error("not implemented");
  }

  stats(): BlobStats {
    throw new Error("not implemented");
  }

  // Wipes all storage (deleteAll). Called after the Account registry row is gone.
  async destroy(): Promise<void> {
    throw new Error("not implemented");
  }
}
