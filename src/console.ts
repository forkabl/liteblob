import { Hono } from "hono";

// Owner: worker B. Mounted at /admin. Server-rendered HTML, HTTP Basic auth, Origin check on writes.
export const consoleRoutes = new Hono<{ Bindings: Env }>();
