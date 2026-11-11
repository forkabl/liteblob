import { Hono } from "hono";

// Owner: worker A. Mounted at /v1. Routes: /blobs, /blobs/:blob/entries[/<path>],
// /blobs/:blob/search, /blobs/:blob/export, /search. Use machineSession() from ../auth.
export const entryRoutes = new Hono<{ Bindings: Env }>();
