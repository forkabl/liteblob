import { type Context, Hono } from "hono";
import { connectionSession } from "../auth";
import { LIMITS, LiteblobError } from "../contracts";

type EntryContext = Context<{ Bindings: Env }>;
const encoder = new TextEncoder();
const etag = (version: number) => `"${version}"`;
// Cloudflare weakens the ETag of responses it compresses (W/"2"), and a weak tag
// never satisfies If-Match. no-transform keeps version tags strong.
const VERSIONED_WRITE = "no-store, no-transform";

function entryPath(c: EntryContext): string {
  // Workerd preserves dot segments in Request.url; URL would normalize them away.
  const pathname = /^https?:\/\/[^/]+([^?#]*)/.exec(c.req.raw.url)?.[1] ?? "";
  const encoded = pathname.split("/").slice(5).join("/");
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new LiteblobError(
      "INVALID",
      "Entry path has invalid percent encoding",
    );
  }
}

function versionHeader(value: string): number {
  const match = /^"(0|[1-9][0-9]*)"$/.exec(value.trim());
  const version = match?.[1] === undefined ? NaN : Number(match[1]);
  if (!Number.isSafeInteger(version)) {
    throw new LiteblobError(
      "INVALID",
      'If-Match must be a version such as "1"',
    );
  }
  return version;
}

function expectedVersion(request: Request): number {
  const match = request.headers.get("If-Match");
  const none = request.headers.get("If-None-Match");
  if (match !== null && none !== null) {
    throw new LiteblobError("INVALID", "Use only one write precondition");
  }
  if (match !== null) return versionHeader(match);
  if (none?.trim() === "*") return 0;
  if (none !== null) {
    throw new LiteblobError("INVALID", "If-None-Match must be * for writes");
  }
  throw new LiteblobError(
    "PRECONDITION_REQUIRED",
    'Write requires If-Match: "<version>" or If-None-Match: *',
  );
}

async function content(request: Request): Promise<string> {
  const tooLarge = () =>
    new LiteblobError(
      "TOO_LARGE",
      `Entries are at most ${LIMITS.entryBytes} bytes`,
    );
  const length = request.headers.get("Content-Length");
  if (length !== null) {
    if (!/^[0-9]+$/.test(length)) {
      throw new LiteblobError("INVALID", "Content-Length must be a byte count");
    }
    if (Number(length) > LIMITS.entryBytes) throw tooLarge();
  }
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const chunks: string[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > LIMITS.entryBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    if (error instanceof TypeError) {
      await reader.cancel();
      throw new LiteblobError("INVALID", "Entry content must be valid UTF-8");
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function listOptions(c: EntryContext) {
  const cursor = c.req.query("cursor");
  const prefix = c.req.query("prefix");
  const limit = c.req.query("limit");
  return {
    ...(cursor === undefined ? {} : { cursor }),
    ...(prefix === undefined ? {} : { prefix }),
    ...(limit === undefined ? {} : { limit: Number(limit) }),
  };
}

export const entryRoutes = new Hono<{ Bindings: Env }>();

entryRoutes.get("/blobs", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  return c.json({ blobs: await session.listBlobs() });
});

entryRoutes.get("/blobs/:blob/entries", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  return c.json(await session.list(c.req.param("blob"), listOptions(c)));
});

entryRoutes.get("/blobs/:blob/entries/*", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  const entry = await session.read(c.req.param("blob"), entryPath(c));
  const tag = etag(entry.version);
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "private, no-cache, no-transform",
    ETag: tag,
    "Last-Modified": new Date(entry.updated_at).toUTCString(),
  };
  const matches = (c.req.header("If-None-Match") ?? "")
    .split(",")
    .some((value) => {
      const candidate = value.trim().replace(/^W\//, "");
      return candidate === "*" || candidate === tag;
    });
  return new Response(matches ? null : entry.content, {
    status: matches ? 304 : 200,
    headers,
  });
});

entryRoutes.put("/blobs/:blob/entries/*", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  const expected = expectedVersion(c.req.raw);
  const entry = await session.write(
    c.req.param("blob"),
    entryPath(c),
    await content(c.req.raw),
    expected,
  );
  c.header("ETag", etag(entry.version));
  c.header("Cache-Control", VERSIONED_WRITE);
  if (expected === 0) c.header("Location", new URL(c.req.url).pathname);
  return c.json(entry, expected === 0 ? 201 : 200);
});

entryRoutes.post("/blobs/:blob/entries/*", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  const entry = await session.append(
    c.req.param("blob"),
    entryPath(c),
    await content(c.req.raw),
  );
  c.header("ETag", etag(entry.version));
  c.header("Cache-Control", VERSIONED_WRITE);
  return c.json(entry);
});

entryRoutes.delete("/blobs/:blob/entries/*", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  const match = c.req.header("If-Match");
  await session.remove(
    c.req.param("blob"),
    entryPath(c),
    match === undefined ? null : versionHeader(match),
  );
  return c.body(null, 204);
});

entryRoutes.get("/blobs/:blob/search", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  return c.json({
    hits: await session.search(c.req.query("q") ?? "", {
      blob: c.req.param("blob"),
      limit: Number(c.req.query("limit")),
    }),
  });
});

entryRoutes.get("/search", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  return c.json({
    hits: await session.search(c.req.query("q") ?? "", {
      limit: Number(c.req.query("limit")),
    }),
  });
});

entryRoutes.get("/blobs/:blob/export", async (c) => {
  const session = connectionSession(c.req.raw, c.env);
  const blob = c.req.param("blob");
  const entries = session.export(blob);
  // Resolve auth and the first page before sending headers so errors remain problems.
  let next = await entries.next();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
      next = await entries.next();
    },
    async cancel() {
      await entries.return(undefined);
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Content-Disposition": `attachment; filename="${blob}.ndjson"`,
    },
  });
});
