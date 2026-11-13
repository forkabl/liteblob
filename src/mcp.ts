// The MCP endpoint. Tools call ConnectionSession methods only, so MCP and HTTP
// share validation, auth and error codes. Stateless: one server per request.

import {
  type CallToolResult,
  createMcpHandler,
  McpServer,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { z } from "zod";
import { connectionSession } from "./auth";
import { LIMITS, LiteblobError } from "./contracts";
import type { ConnectionSession } from "./service";

const instructions = (
  blob: string,
) => `This server is connected to the Liteblob blob '${blob}': a set of text entries addressed by paths like notes/plan.md, shared by many agent sessions at once. Every tool works on this blob.
To change an entry: read it to get its version, then write_entry with that expected_version (0 creates a new entry). On a CONFLICT error, someone else changed it: re-read, merge your change into their content, and retry. Never retry with current_version without re-reading.
Use append_entry for logs and progress notes; it never conflicts. Use search to find what other sessions wrote.`;

const path = z
  .string()
  .describe("Entry path, for example notes/plan.md or state/progress.json");
const expectedVersion = z.number().int().min(0);

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
// write_entry is not destructive: it only replaces the version the caller read, so it
// never silently destroys others' work, and the hint would make clients gate every write.
const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};
const REMOVE: ToolAnnotations = { ...WRITE, destructiveHint: true };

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

type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Advertises a Zod schema in tools/list but hands invalid input to the tool,
 * so schema violations get the same structured INVALID error as the service's
 * own checks. The SDK would otherwise answer with a text-only message.
 */
function checked<S extends z.ZodType>(
  schema: S,
): StandardSchemaWithJSON<z.input<S>, Checked<z.output<S>>> {
  return {
    "~standard": {
      version: 1,
      vendor: "liteblob",
      jsonSchema: schema["~standard"].jsonSchema,
      validate(value) {
        const parsed = schema.safeParse(value);
        return {
          value: parsed.success
            ? { ok: true, value: parsed.data }
            : {
                ok: false,
                message: parsed.error.issues
                  .map((issue) =>
                    issue.path.length === 0
                      ? issue.message
                      : `${issue.path.join(".")}: ${issue.message}`,
                  )
                  .join("; "),
              },
        };
      },
    },
  };
}

/** Runs a tool body. Invalid input and domain errors become tool results the agent can act on. */
async function run<T>(
  input: Checked<T>,
  body: (args: T) => Promise<object>,
): Promise<CallToolResult> {
  try {
    if (!input.ok) throw new LiteblobError("INVALID", input.message);
    return result((await body(input.value)) as Record<string, unknown>);
  } catch (error) {
    if (error instanceof LiteblobError)
      return result({ error: error.body }, true);
    console.error("mcp tool failed", error);
    throw new Error("Internal error");
  }
}

/** The six entry tools, all bound to the token's blob. */
function liteblobServer(session: ConnectionSession, blob: string): McpServer {
  const server = new McpServer(
    { name: "liteblob", version: "0.1.0" },
    { instructions: instructions(blob) },
  );
  const tool = <S extends z.ZodType>(
    name: string,
    config: {
      title: string;
      description: string;
      input: S;
      annotations: ToolAnnotations;
    },
    body: (args: z.output<S>) => Promise<object>,
  ) => {
    const { input, ...rest } = config;
    server.registerTool(
      name,
      { ...rest, inputSchema: checked(input) },
      (args) => run(args, body),
    );
  };

  tool(
    "list_entries",
    {
      title: "List entries",
      description:
        "List entries by path, with version, size and last update. Filter with `prefix` (for example `notes/`). If the result has a non-null `cursor`, pass it back to get the next page.",
      input: z.strictObject({
        prefix: z.string().optional().describe("Only paths starting with this"),
        cursor: z.string().optional().describe("Cursor from the previous page"),
        limit: z.number().int().min(1).max(LIMITS.listMax).optional(),
      }),
      annotations: READ,
    },
    async (options) => {
      const page = await session.list(blob, defined(options));
      if (page.entries.length > 0 || options.cursor !== undefined) return page;
      // An empty list reads like a broken connection to an agent, so say why.
      const note =
        options.prefix === undefined || options.prefix === ""
          ? `The blob '${blob}' is empty. Use write_entry or append_entry to add an entry.`
          : `No entries in '${blob}' start with '${options.prefix}'.`;
      return { ...page, note };
    },
  );

  tool(
    "read_entry",
    {
      title: "Read entry",
      description:
        "Read one entry's content and version. Pass that `version` as `expected_version` when you write or delete it.",
      input: z.strictObject({ path }),
      annotations: READ,
    },
    ({ path }) => session.read(blob, path),
  );

  tool(
    "write_entry",
    {
      title: "Write entry",
      description:
        "Create or replace an entry's full content. `expected_version` is the `version` you last read, or 0 to create a new entry. If the entry changed since, this fails with CONFLICT and `current_version`: re-read, merge your change, and retry. For logs and progress notes, use append_entry instead.",
      input: z.strictObject({
        path,
        content: z.string().describe("The complete new content (UTF-8 text)"),
        expected_version: expectedVersion.describe(
          "The version you read, or 0 to create",
        ),
      }),
      annotations: WRITE,
    },
    ({ path, content, expected_version }) =>
      session.write(blob, path, content, expected_version),
  );

  tool(
    "append_entry",
    {
      title: "Append to entry",
      description:
        "Append text to the end of an entry, creating it if missing. Never conflicts, so use it for logs and progress notes. Text is added as is: end it with a newline to keep one note per line.",
      input: z.strictObject({
        path,
        content: z.string().describe("Text to append"),
      }),
      annotations: WRITE,
    },
    ({ path, content }) => session.append(blob, path, content),
  );

  tool(
    "delete_entry",
    {
      title: "Delete entry",
      description:
        "Delete an entry. With `expected_version`, it only deletes if nobody changed the entry since you read it (else CONFLICT). Without it, it deletes unconditionally.",
      input: z.strictObject({
        path,
        expected_version: expectedVersion
          .optional()
          .describe("The version you read"),
      }),
      annotations: REMOVE,
    },
    ({ path, expected_version }) =>
      session.remove(blob, path, expected_version ?? null),
  );

  tool(
    "search",
    {
      title: "Search",
      description:
        "Full-text search over entry paths and content, best matches first. Returns paths with snippets; use read_entry for the full content.",
      input: z.strictObject({
        query: z.string().describe("Words to search for"),
        limit: z.number().int().min(1).max(LIMITS.searchMax).optional(),
      }),
      annotations: READ,
    },
    async ({ query, limit }) => ({
      hits: await session.search(query, { blob, ...defined({ limit }) }),
    }),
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

// Origin comes first, before method dispatch and auth, so a cross-site request
// learns nothing about the endpoint.
mcpRoutes.use("*", async (c, next) => {
  if (foreignOrigin(c.req.raw)) return rejection(403, "Origin not allowed");
  await next();
});

mcpRoutes.post("/", async (c) => {
  // Failing here, before the MCP handler, turns a bad token into an HTTP 401.
  const session = connectionSession(c.req.raw, c.env);
  const { blob } = await session.whoami();
  // The handler holds no state, so building it per request is cheap and lets
  // every tool close over the authenticated session and its blob.
  const handler = createMcpHandler(() => liteblobServer(session, blob), {
    legacy: "stateless",
    maxRequestBodySize,
  });
  return handler.fetch(c.req.raw);
});

mcpRoutes.all("/", () => rejection(405, "Method not allowed"));
