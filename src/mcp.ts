// The MCP endpoint. Tools call MachineSession methods only, so MCP and HTTP
// share validation, auth and error codes. Stateless: one server per request.

import {
  type CallToolResult,
  createMcpHandler,
  McpServer,
} from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { z } from "zod";
import { machineSession } from "./auth";
import { LIMITS, LiteblobError } from "./contracts";
import type { MachineSession } from "./service";

const INSTRUCTIONS = `Liteblob is a shared store of text entries, used by many agent sessions at once. A blob is a named set of entries addressed by paths like notes/plan.md.
To change an entry: read it to get its version, then write_entry with that expected_version (0 creates a new entry). On a CONFLICT error, someone else changed it: re-read, merge your change into their content, and retry. Never retry with current_version without re-reading.
Use append_entry for logs and progress notes; it never conflicts. Use search to find what other sessions wrote.`;

const blob = z.string().describe("Blob name, as returned by list_blobs");
const path = z
  .string()
  .describe("Entry path, for example notes/plan.md or state/progress.json");
const expectedVersion = z.number().int().min(0);

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

/** Drops undefined properties, for options typed with exactOptionalPropertyTypes. */
function defined<T extends object>(
  value: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function result(
  structuredContent: Record<string, unknown>,
  isError = false,
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(isError ? { isError } : {}),
  };
}

/** Runs a tool body. Domain errors become tool results the agent can act on. */
async function run(body: () => Promise<object>): Promise<CallToolResult> {
  try {
    return result((await body()) as Record<string, unknown>);
  } catch (error) {
    if (error instanceof LiteblobError)
      return result({ error: error.body }, true);
    console.error("mcp tool failed", error);
    throw new Error("Internal error");
  }
}

function liteblobServer(session: MachineSession): McpServer {
  const server = new McpServer(
    { name: "liteblob", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "list_blobs",
    {
      title: "List blobs",
      description:
        "List the blobs you can use. Every other tool takes one of these names as `blob`.",
      annotations: READ,
    },
    () => run(async () => ({ blobs: await session.listBlobs() })),
  );

  server.registerTool(
    "list_entries",
    {
      title: "List entries",
      description:
        "List entries in a blob by path, with version, size and last update. Filter with `prefix` (for example `notes/`). If the result has a non-null `cursor`, pass it back to get the next page.",
      inputSchema: z.object({
        blob,
        prefix: z.string().optional().describe("Only paths starting with this"),
        cursor: z.string().optional().describe("Cursor from the previous page"),
        limit: z.number().int().min(1).max(LIMITS.listMax).optional(),
      }),
      annotations: READ,
    },
    ({ blob, ...options }) => run(() => session.list(blob, defined(options))),
  );

  server.registerTool(
    "read_entry",
    {
      title: "Read entry",
      description:
        "Read one entry's content and version. Pass that `version` as `expected_version` when you write or delete it.",
      inputSchema: z.object({ blob, path }),
      annotations: READ,
    },
    ({ blob, path }) => run(() => session.read(blob, path)),
  );

  server.registerTool(
    "write_entry",
    {
      title: "Write entry",
      description:
        "Create or replace an entry's full content. `expected_version` is the `version` you last read, or 0 to create a new entry. If the entry changed since, this fails with CONFLICT and `current_version`: re-read, merge your change, and retry. For logs and progress notes, use append_entry instead.",
      inputSchema: z.object({
        blob,
        path,
        content: z.string().describe("The complete new content (UTF-8 text)"),
        expected_version: expectedVersion.describe(
          "The version you read, or 0 to create",
        ),
      }),
      annotations: WRITE,
    },
    ({ blob, path, content, expected_version }) =>
      run(() => session.write(blob, path, content, expected_version)),
  );

  server.registerTool(
    "append_entry",
    {
      title: "Append to entry",
      description:
        "Append text to the end of an entry, creating it if missing. Never conflicts, so use it for logs and progress notes. Text is added as is: end it with a newline to keep one note per line.",
      inputSchema: z.object({
        blob,
        path,
        content: z.string().describe("Text to append"),
      }),
      annotations: WRITE,
    },
    ({ blob, path, content }) => run(() => session.append(blob, path, content)),
  );

  server.registerTool(
    "delete_entry",
    {
      title: "Delete entry",
      description:
        "Delete an entry. With `expected_version`, it only deletes if nobody changed the entry since you read it (else CONFLICT). Without it, it deletes unconditionally.",
      inputSchema: z.object({
        blob,
        path,
        expected_version: expectedVersion
          .optional()
          .describe("The version you read"),
      }),
      annotations: { ...WRITE, destructiveHint: true },
    },
    ({ blob, path, expected_version }) =>
      run(() => session.remove(blob, path, expected_version ?? null)),
  );

  server.registerTool(
    "search",
    {
      title: "Search",
      description:
        "Full-text search over entry paths and content, best matches first. Searches every blob unless `blob` is given. Returns paths with snippets; use read_entry for the full content.",
      inputSchema: z.object({
        query: z.string().describe("Words to search for"),
        blob: blob.optional().describe("Search only this blob"),
        limit: z.number().int().min(1).max(LIMITS.searchMax).optional(),
      }),
      annotations: READ,
    },
    ({ query, ...options }) =>
      run(async () => ({
        hits: await session.search(query, defined(options)),
      })),
  );

  return server;
}

/** A JSON-RPC error with no id, the body MCP clients expect on HTTP-level rejections. */
function rejection(status: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status, headers: status === 405 ? { Allow: "POST" } : {} },
  );
}

/** Browsers send Origin; CLI clients do not. A foreign Origin is a cross-site request. */
function foreignOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return origin !== null && origin !== new URL(request.url).origin;
}

// Entry bodies are capped at 1 MiB, but JSON escaping can grow them up to six times.
const maxRequestBodySize = 8 * LIMITS.entryBytes;

export const mcpRoutes = new Hono<{ Bindings: Env }>();

mcpRoutes.post("/", async (c) => {
  if (foreignOrigin(c.req.raw)) return rejection(403, "Origin not allowed");
  // Failing here, before the MCP handler, turns a bad token into an HTTP 401.
  const session = machineSession(c.req.raw, c.env);
  await session.whoami();
  // The handler holds no state, so building it per request is cheap and lets
  // every tool close over the authenticated session.
  const handler = createMcpHandler(() => liteblobServer(session), {
    legacy: "stateless",
    maxRequestBodySize,
  });
  return handler.fetch(c.req.raw);
});

mcpRoutes.all("/", () => rejection(405, "Method not allowed"));
