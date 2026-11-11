import { Hono } from "hono";

// Owner: worker B. Mounted at /v1/admin. Use adminSession() from ../auth.
export const adminRoutes = new Hono<{ Bindings: Env }>();
