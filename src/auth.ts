import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { LiteblobError, parseToken } from "./contracts";
import { AdminSession, ConnectionSession } from "./service";

const encoder = new TextEncoder();

/** The bearer token from the Authorization header, or null. */
export function bearer(request: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(
    request.headers.get("Authorization") ?? "",
  );
  return match?.[1] ?? null;
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export async function isAdminSecret(
  given: string | null,
  env: Env,
): Promise<boolean> {
  return (
    given !== null &&
    env.ADMIN_SECRET.length > 0 &&
    (await sameSecret(given, env.ADMIN_SECRET))
  );
}

const SESSION_SECONDS = 12 * 60 * 60;
type AdminContext = Context<{ Bindings: Env }>;

export function isLoopbackHttp(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

function sessionConfig(c: AdminContext) {
  const url = new URL(c.req.url);
  // Only loopback development may use HTTP. Deployed sessions are host-only,
  // HTTPS-only cookies that other subdomains cannot overwrite.
  const local = isLoopbackHttp(url);
  return {
    name: local ? "liteblob_admin" : "__Host-liteblob_admin",
    secret: `liteblob.admin.session.v1\0${url.origin}\0${c.env.ADMIN_SECRET}`,
    options: {
      path: "/",
      httpOnly: true,
      secure: !local,
      sameSite: "Lax" as const,
    },
  };
}

/** The signed cookie contains a timestamp and nonce, never the admin password. */
export async function startAdminSession(c: AdminContext): Promise<void> {
  const { name, secret, options } = sessionConfig(c);
  const value = `${Math.floor(Date.now() / 1000)}:${crypto.randomUUID()}`;
  await setSignedCookie(c, name, value, secret, {
    ...options,
    maxAge: SESSION_SECONDS,
  });
}

/** Enforce expiry on the server too; rotating ADMIN_SECRET invalidates all sessions. */
export async function hasAdminSession(c: AdminContext): Promise<boolean> {
  if (!c.env.ADMIN_SECRET) return false;
  const { name, secret } = sessionConfig(c);
  const value = await getSignedCookie(c, secret, name);
  if (typeof value !== "string" || !/^\d+:([a-f0-9-]{36})$/.test(value))
    return false;
  const issued = Number(value.split(":", 1)[0]);
  const age = Math.floor(Date.now() / 1000) - issued;
  return Number.isSafeInteger(issued) && age >= 0 && age < SESSION_SECONDS;
}

export function endAdminSession(c: AdminContext): void {
  const { name, options } = sessionConfig(c);
  deleteCookie(c, name, options);
}

/**
 * The admin API accepts only a Bearer admin secret. Browsers never attach
 * Bearer headers on their own, so cross-site requests cannot reach it.
 */
export async function adminSession(
  c: Context<{ Bindings: Env }>,
): Promise<AdminSession> {
  if (!(await isAdminSecret(bearer(c.req.raw), c.env)))
    throw new LiteblobError("UNAUTHORIZED", "Admin secret required");
  return new AdminSession(c.env);
}

/** A session for a connection token. Malformed tokens fail here; unknown or revoked ones on first use. */
export function connectionSession(
  request: Request,
  env: Env,
): ConnectionSession {
  const token = bearer(request);
  if (token === null || parseToken(token) === null) {
    throw new LiteblobError("UNAUTHORIZED", "A valid token is required");
  }
  return new ConnectionSession(env, token);
}
