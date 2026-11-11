import { Hono } from "hono";

// Owner: worker C. Mounted at /mcp. Use machineSession() from ./auth and MachineSession methods only.
export const mcpRoutes = new Hono<{ Bindings: Env }>();
