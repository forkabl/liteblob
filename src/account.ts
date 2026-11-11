import { DurableObject } from "cloudflare:workers";
import type { Authorization, BlobRecord, Machine, Result } from "./contracts";

// Single instance (idFromName("account")). Owner: worker B.
// Holds the blob registry and machine tokens. Stores only SHA-256 of tokens.
export class Account extends DurableObject<Env> {
  // Verifies a machine token and, when blobName is given, resolves the blob.
  // Unknown, malformed or revoked token = UNAUTHORIZED (checked first). Unknown blob = NOT_FOUND.
  // Updates last_used_at at most once per minute per machine.
  authorize(
    _token: string,
    _blobName: string | null,
  ): Promise<Result<Authorization>> {
    throw new Error("not implemented");
  }

  listBlobs(): BlobRecord[] {
    throw new Error("not implemented");
  }

  // ALREADY_EXISTS if the name is taken. Generates a fresh random uid.
  createBlob(_name: string): Result<BlobRecord> {
    throw new Error("not implemented");
  }

  // Removes the registry row and returns it so the caller can destroy the BlobStore.
  deleteBlob(_name: string): Result<BlobRecord> {
    throw new Error("not implemented");
  }

  listMachines(): Machine[] {
    throw new Error("not implemented");
  }

  // Returns the full token exactly once. Format: lb_<16 hex id>_<43 base64url secret>.
  addMachine(
    _label: string,
  ): Promise<Result<{ machine: Machine; token: string }>> {
    throw new Error("not implemented");
  }

  revokeMachine(_id: string): Result<Machine> {
    throw new Error("not implemented");
  }
}
