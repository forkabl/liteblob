import type { Context } from "hono";
import { LiteblobError, parseToken } from "./contracts";
import { AdminSession, MachineSession } from "./service";

const encoder = new TextEncoder();

/** The bearer token from the Authorization header, or null. */
export function bearer(request: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(
    request.headers.get("Authorization") ?? "",
  );
  return match?.[1] ?? null;
}

/** The password from HTTP Basic auth, or null. The user name is ignored. */
function basicPassword(request: Request): string | null {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(
    request.headers.get("Authorization") ?? "",
  );
  if (!match?.[1]) return null;
  try {
    const decoded = atob(match[1]);
    const colon = decoded.indexOf(":");
    return colon === -1 ? null : decoded.slice(colon + 1);
  } catch {
    return null;
  }
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/** True when the request carries the admin secret as a Bearer token or Basic password. */
export async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const given = bearer(request) ?? basicPassword(request);
  return (
    given !== null &&
    env.ADMIN_SECRET.length > 0 &&
    (await sameSecret(given, env.ADMIN_SECRET))
  );
}

export async function adminSession(
  c: Context<{ Bindings: Env }>,
): Promise<AdminSession> {
  if (!(await isAdmin(c.req.raw, c.env)))
    throw new LiteblobError("UNAUTHORIZED", "Admin secret required");
  return new AdminSession(c.env);
}

/** A session for a machine token. Malformed tokens fail here; unknown or revoked ones on first use. */
export function machineSession(request: Request, env: Env): MachineSession {
  const token = bearer(request);
  if (token === null || parseToken(token) === null) {
    throw new LiteblobError(
      "UNAUTHORIZED",
      "A valid machine token is required",
    );
  }
  return new MachineSession(env, token);
}
