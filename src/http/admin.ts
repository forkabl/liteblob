import { Hono } from "hono";
import { adminSession } from "../auth";
import { LiteblobError } from "../contracts";

export const adminRoutes = new Hono<{ Bindings: Env }>();

async function field(request: Request, key: string): Promise<string> {
  const mediaType = request.headers
    .get("Content-Type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    throw new LiteblobError(
      "UNSUPPORTED_MEDIA_TYPE",
      "Content-Type must be application/json",
    );
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new LiteblobError("INVALID", "A valid JSON object is required");
  }
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    !(key in body)
  ) {
    throw new LiteblobError("INVALID", `${key} must be a string`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "string")
    throw new LiteblobError("INVALID", `${key} must be a string`);
  return value;
}

adminRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});
adminRoutes.get("/blobs", async (c) =>
  c.json({ blobs: await (await adminSession(c)).listBlobs() }),
);
adminRoutes.post("/blobs", async (c) => {
  const session = await adminSession(c);
  return c.json(await session.createBlob(await field(c.req.raw, "name")), 201);
});
adminRoutes.delete("/blobs/:blob", async (c) => {
  await (await adminSession(c)).deleteBlob(c.req.param("blob"));
  return c.body(null, 204);
});
adminRoutes.get("/connections", async (c) =>
  c.json({ connections: await (await adminSession(c)).listConnections() }),
);
adminRoutes.post("/blobs/:blob/connections", async (c) => {
  const session = await adminSession(c);
  const result = await session.addConnection(
    c.req.param("blob"),
    await field(c.req.raw, "label"),
  );
  return c.json(
    {
      ...result,
      install_command: `curl -fsSL ${new URL(c.req.url).origin}/install.sh | sh -s -- ${result.token}`,
    },
    201,
  );
});
adminRoutes.delete("/connections/:id", async (c) => {
  await (await adminSession(c)).revokeConnection(c.req.param("id"));
  return c.body(null, 204);
});
