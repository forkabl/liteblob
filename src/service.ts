// The one service layer. HTTP and MCP both call these methods, so both
// surfaces share validation, auth and error codes. Methods throw LiteblobError.

import {
  type BlobSearchHit,
  type BlobStats,
  checkBlobName,
  checkContent,
  checkPath,
  type Entry,
  type EntryPage,
  type EntrySummary,
  type ExportPage,
  LIMITS,
  LiteblobError,
  type Machine,
  unwrap,
} from "./contracts";

const clamp = (
  value: number | undefined,
  fallback: number,
  max: number,
): number =>
  value === undefined || !Number.isInteger(value) || value < 1
    ? fallback
    : Math.min(value, max);

const account = (env: Env) =>
  env.ACCOUNT.get(env.ACCOUNT.idFromName("account"));
const store = (env: Env, uid: string) =>
  env.BLOBS.get(env.BLOBS.idFromName(uid));

function checkVersion(version: number): number {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new LiteblobError(
      "INVALID",
      "expected_version must be a non-negative integer",
    );
  }
  return version;
}

/**
 * Operations available to a machine token. Every call verifies the token
 * before validating anything else, so an unknown token always gets 401.
 */
export class MachineSession {
  constructor(
    private readonly env: Env,
    private readonly token: string,
  ) {}

  private async open(blob: string) {
    const name = checkBlobName(blob);
    const auth = unwrap(
      await account(this.env).authorize(this.token, name.ok ? blob : null),
    );
    unwrap(name);
    if (!auth.blob)
      throw new LiteblobError("NOT_FOUND", `Blob '${blob}' not found`);
    return { stub: store(this.env, auth.blob.uid), machineId: auth.machine.id };
  }

  /** Verifies the token without touching a blob. */
  async whoami(): Promise<{ id: string; label: string }> {
    return unwrap(await account(this.env).authorize(this.token, null)).machine;
  }

  async listBlobs(): Promise<{ name: string; created_at: string }[]> {
    await this.whoami();
    const blobs = await account(this.env).listBlobs();
    return blobs.map(({ name, created_at }) => ({ name, created_at }));
  }

  async list(
    blob: string,
    options: { prefix?: string; cursor?: string; limit?: number } = {},
  ): Promise<EntryPage> {
    const { stub } = await this.open(blob);
    return unwrap(
      await stub.list(
        options.prefix ?? "",
        options.cursor ?? null,
        clamp(options.limit, LIMITS.listDefault, LIMITS.listMax),
      ),
    );
  }

  async read(blob: string, path: string): Promise<Entry> {
    const { stub } = await this.open(blob);
    unwrap(checkPath(path));
    return unwrap(await stub.read(path));
  }

  async write(
    blob: string,
    path: string,
    content: string,
    expectedVersion: number,
  ): Promise<EntrySummary> {
    const { stub, machineId } = await this.open(blob);
    unwrap(checkPath(path));
    unwrap(checkContent(content));
    checkVersion(expectedVersion);
    return unwrap(await stub.write(path, content, expectedVersion, machineId));
  }

  async append(
    blob: string,
    path: string,
    text: string,
  ): Promise<EntrySummary> {
    const { stub, machineId } = await this.open(blob);
    unwrap(checkPath(path));
    unwrap(checkContent(text));
    return unwrap(await stub.append(path, text, machineId));
  }

  async remove(
    blob: string,
    path: string,
    expectedVersion: number | null,
  ): Promise<{ path: string }> {
    const { stub } = await this.open(blob);
    unwrap(checkPath(path));
    if (expectedVersion !== null) checkVersion(expectedVersion);
    return unwrap(await stub.remove(path, expectedVersion));
  }

  /** Searches one blob, or every blob when `blob` is omitted. */
  async search(
    query: string,
    options: { blob?: string; limit?: number } = {},
  ): Promise<BlobSearchHit[]> {
    const limit = clamp(options.limit, LIMITS.searchDefault, LIMITS.searchMax);
    const checkQuery = () => {
      if (query.trim() === "")
        throw new LiteblobError("INVALID", "Search query is empty");
    };
    if (options.blob !== undefined) {
      const { stub } = await this.open(options.blob);
      checkQuery();
      const hits = unwrap(await stub.search(query, limit));
      return hits.map((hit) => ({ blob: options.blob as string, ...hit }));
    }
    await this.whoami();
    checkQuery();
    const blobs = await account(this.env).listBlobs();
    const results = await Promise.all(
      blobs.map(async (record) => {
        const hits = unwrap(
          await store(this.env, record.uid).search(query, limit),
        );
        return hits.map((hit) => ({ blob: record.name, ...hit }));
      }),
    );
    return results
      .flat()
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit);
  }

  /** Yields every entry, page by page, for NDJSON export. */
  async *export(blob: string): AsyncGenerator<Entry> {
    const { stub } = await this.open(blob);
    let cursor: string | null = null;
    do {
      const page: ExportPage = unwrap(await stub.exportPage(cursor, 100));
      yield* page.entries;
      cursor = page.cursor;
    } while (cursor !== null);
  }
}

/** Operations available to the admin secret. The caller checks the secret first (see auth.ts). */
export class AdminSession {
  constructor(private readonly env: Env) {}

  async listBlobs(): Promise<
    ({ name: string; created_at: string } & BlobStats)[]
  > {
    const blobs = await account(this.env).listBlobs();
    return Promise.all(
      blobs.map(async ({ name, uid, created_at }) => ({
        name,
        created_at,
        ...(await store(this.env, uid).stats()),
      })),
    );
  }

  async createBlob(
    name: string,
  ): Promise<{ name: string; created_at: string }> {
    unwrap(checkBlobName(name));
    const record = unwrap(await account(this.env).createBlob(name));
    return { name: record.name, created_at: record.created_at };
  }

  async deleteBlob(name: string): Promise<{ name: string }> {
    unwrap(checkBlobName(name));
    const record = unwrap(await account(this.env).deleteBlob(name));
    await store(this.env, record.uid).destroy();
    return { name: record.name };
  }

  async listMachines(): Promise<Machine[]> {
    return account(this.env).listMachines();
  }

  async addMachine(
    label: string,
  ): Promise<{ machine: Machine; token: string }> {
    const trimmed = label.trim();
    if (trimmed.length === 0 || trimmed.length > LIMITS.labelMax) {
      throw new LiteblobError(
        "INVALID",
        `Labels are 1-${LIMITS.labelMax} characters`,
      );
    }
    return unwrap(await account(this.env).addMachine(trimmed));
  }

  async revokeMachine(id: string): Promise<Machine> {
    return unwrap(await account(this.env).revokeMachine(id));
  }
}
