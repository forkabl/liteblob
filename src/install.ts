import { Hono } from "hono";

// Owner: worker B. Serves GET /install.sh.
export const installRoutes = new Hono<{ Bindings: Env }>();
