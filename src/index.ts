import { Hono } from "hono";
import { consoleRoutes } from "./console";
import { adminRoutes } from "./http/admin";
import { entryRoutes } from "./http/entries";
import { notFound, onError } from "./http/problem";
import { installRoutes } from "./install";
import { mcpRoutes } from "./mcp";

export { Account } from "./account";
export { BlobStore } from "./blob-store";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true }));
app.route("/v1/admin", adminRoutes);
app.route("/v1", entryRoutes);
app.route("/admin", consoleRoutes);
app.route("/mcp", mcpRoutes);
app.route("/", installRoutes);
app.onError(onError);
app.notFound(notFound);

export default app;
