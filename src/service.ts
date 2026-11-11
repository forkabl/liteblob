// The one service layer. HTTP and MCP both call these methods, so both
// surfaces share validation, auth and error codes. Methods throw LiteblobError.

import {
  type BlobSearchHit,
  type BlobStats,
  type Connection,
  checkBlobName,
  checkContent,
  checkPath,
  type Entry,
  type EntryPage,
  type EntrySummary,
  type ExportPage,
  LIMITS,
  LiteblobError,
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
 * Operations available to a connection token. A token is scoped to one blob;
 * any other blob name gets NOT_FOUND, exactly like a blob that does not exist.
 * Every call verifies the token before validating anything else, so an
 * unknown token always gets 401.
 */
export class ConnectionSession {
  constructor(
    private readonly env: Env,
    private readonly token: string,
  ) {}

  private async authorize() {
    return unwrap(await account(this.env).authorize(this.token));
  }

  private async open(blob: string) {
    const auth = await this.authorize();
    unwrap(checkBlobName(blob));
    if (blob !== auth.blob.name)
      throw new LiteblobError("NOT_FOUND", `Blob '${blob}' not found`);
    return {
      stub: store(this.env, auth.blob.uid),
      connectionId: auth.connection.id,
    };
  }

  /** Verifies the token and names the blob it is scoped to. */
  async whoami(): Promise<{
    connection: { id: string; label: string };
    blob: string;
  }> {
    const auth = await this.authorize();
    return { connection: auth.connection, blob: auth.blob.name };
  }

  /** The one blob this token can use, as a list for API symmetry. */
  async listBlobs(): Promise<{ name: string; created_at: string }[]> {
    const { blob } = await this.authorize();
    return [{ name: blob.name, created_at: blob.created_at }];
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
    const { stub, connectionId } = await this.open(blob);
    unwrap(checkPath(path));
    unwrap(checkContent(content));
    checkVersion(expectedVersion);
    return unwrap(
      await stub.write(path, content, expectedVersion, connectionId),
    );
  }

  async append(
    blob: string,
    path: string,
    text: string,
  ): Promise<EntrySummary> {
    const { stub, connectionId } = await this.open(blob);
    unwrap(checkPath(path));
    unwrap(checkContent(text));
    return unwrap(await stub.append(path, text, connectionId));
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

  /** Searches the token's blob. */
  async search(
    query: string,
    options: { blob?: string; limit?: number } = {},
  ): Promise<BlobSearchHit[]> {
    const limit = clamp(options.limit, LIMITS.searchDefault, LIMITS.searchMax);
    const blob = options.blob ?? (await this.whoami()).blob;
    const { stub } = await this.open(blob);
    if (query.trim() === "")
      throw new LiteblobError("INVALID", "Search query is empty");
    const hits = unwrap(await stub.search(query, limit));
    return hits.map((hit) => ({ blob, ...hit }));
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
    ({ name: string; created_at: string; connections: number } & BlobStats)[]
  > {
    const [blobs, connections] = await Promise.all([
      account(this.env).listBlobs(),
      account(this.env).listConnections(),
    ]);
    return Promise.all(
      blobs.map(async ({ name, uid, created_at }) => ({
        name,
        created_at,
        connections: connections.filter((c) => c.blob === name).length,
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

  /** Deletes the blob, its entries and every connection to it. */
  async deleteBlob(name: string): Promise<{ name: string }> {
    unwrap(checkBlobName(name));
    const record = unwrap(await account(this.env).deleteBlob(name));
    await store(this.env, record.uid).destroy();
    return { name: record.name };
  }

  async listConnections(): Promise<Connection[]> {
    return account(this.env).listConnections();
  }

  async addConnection(
    blob: string,
    label: string,
  ): Promise<{ connection: Connection; token: string }> {
    unwrap(checkBlobName(blob));
    const trimmed = label.trim();
    if (trimmed.length === 0 || trimmed.length > LIMITS.labelMax) {
      throw new LiteblobError(
        "INVALID",
        `Labels are 1-${LIMITS.labelMax} characters`,
      );
    }
    return unwrap(await account(this.env).addConnection(blob, trimmed));
  }

  async revokeConnection(id: string): Promise<Connection> {
    return unwrap(await account(this.env).revokeConnection(id));
  }
}
