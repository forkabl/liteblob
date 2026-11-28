import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  endAdminSession,
  hasAdminSession,
  isAdminSecret,
  isLoopbackHttp,
  startAdminSession,
} from "./auth";
import { LiteblobError } from "./contracts";
import { problem } from "./http/problem";
import { AdminSession } from "./service";

export const consoleRoutes = new Hono<{ Bindings: Env }>();

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });

// The Forkabl mark, inlined because the CSP allows no external resources.
const MARK = `<svg viewBox="0 0 64 64" aria-hidden="true"><mask id="fmask"><rect width="64" height="64" fill="white"/><path d="M22.9 49V27.69h-3.54v-4.17h3.54V21.9q0-3.16 1.77-5.03Q26.45 15 30.18 15h4.55v4.17h-3.83q-2.92 0-2.92 3.01v1.34h6.37v4.17h-6.37V49Z" fill="black"/><path d="M38.46 49v-6.03h6.18V49Z" fill="black"/></mask><rect width="64" height="64" fill="#18181b" mask="url(#fmask)"/></svg>`;

// Matches forkabl.com: white, zinc greys, hairlines, square corners.
const STYLE = `
:root{--fg:#18181b;--text:#52525b;--muted:#71717a;--line:#e4e4e7;--soft:#fafafa;--danger:#b91c1c;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
.bar{display:flex;align-items:center;justify-content:space-between;gap:16px;height:56px;padding:0 24px;border-bottom:1px solid var(--line)}
.brand{display:inline-flex;align-items:center;gap:8px;font-size:15px;font-weight:500;letter-spacing:-.02em;text-decoration:none}
.brand svg{display:block;width:20px;height:20px}
.host{overflow:hidden;color:var(--muted);font:12px var(--mono);text-overflow:ellipsis;white-space:nowrap}
.bar-actions{display:flex;align-items:center;gap:16px;min-width:0}
.bar-actions form{flex:none;margin:0}
.login{max-width:360px;margin:32px auto 0}
.login .actions button{width:100%}
main{max-width:640px;margin:0 auto;padding:32px 24px 64px}
section+section{margin-top:40px}
h1{margin:0 0 8px;font-size:20px;font-weight:500;letter-spacing:-.02em}
h2{margin:0 0 12px;color:var(--muted);font:500 11px var(--mono);letter-spacing:.14em;text-transform:uppercase}
p{margin:0;color:var(--text)}
h1,p{overflow-wrap:anywhere}
.add{display:flex;margin-bottom:12px}
input{flex:1;min-width:0;height:36px;margin:0;padding:0 10px;border:1px solid var(--line);border-radius:0;background:#fff;color:var(--fg);font:inherit}
input::placeholder{color:#a1a1aa}
input:focus{border-color:var(--fg);outline:none}
button,.button{display:inline-flex;align-items:center;justify-content:center;height:36px;margin:0;padding:0 14px;border:1px solid var(--fg);border-radius:0;background:var(--fg);color:#fff;font:inherit;font-weight:500;text-decoration:none;white-space:nowrap;cursor:pointer}
.add button{margin-left:-1px}
button:hover,.button:hover{background:#fff;color:var(--fg)}
button.danger{border-color:var(--danger);background:var(--danger)}
button.danger:hover{background:#fff;color:var(--danger)}
.quiet{border-color:var(--line);background:#fff;color:var(--fg)}
.quiet:hover{border-color:var(--fg)}
ul{margin:0;padding:0;border-top:1px solid var(--line);list-style:none}
li{display:flex;align-items:center;gap:16px;min-height:44px;padding:8px 0;border-bottom:1px solid var(--line)}
.name{min-width:0;overflow-wrap:anywhere}
.blob{font:13px var(--mono)}
h1 .blob{font-family:var(--mono);font-size:.9em;letter-spacing:0}
.meta{min-width:0;margin-left:auto;color:var(--muted);font-size:13px;overflow-wrap:anywhere}
.meta code{font:12px var(--mono);white-space:nowrap}
.links{display:flex;gap:14px}
.link,.remove{font-size:13px;text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:3px}
.link:hover{text-decoration-color:currentColor}
.remove{color:var(--muted)}
.remove:hover{color:var(--danger);text-decoration-color:currentColor}
.empty{color:var(--muted)}
.actions{display:flex;gap:8px;margin-top:20px}
.spaced{margin-top:16px}
.command{margin:16px 0 0;padding:12px 14px;border:1px solid var(--line);background:var(--soft);font:13px/1.6 var(--mono);white-space:pre-wrap;word-break:break-all;user-select:all}
.note{margin-top:8px;color:var(--muted);font-size:13px}
.note code{font:12px var(--mono)}
.field{margin-top:20px}
.field>label{display:block;margin-bottom:6px;color:var(--fg);font-weight:500}
.field input{display:block;width:100%;flex:none}
.notice{margin-top:16px;padding:10px 14px;border:1px solid var(--danger);color:var(--danger)}
@media(max-width:560px){.bar{padding:0 16px}main{padding:24px 16px 48px}li{flex-wrap:wrap;gap:4px 12px}.meta{margin-left:0;order:3;flex-basis:100%}.links,.meta+.remove{margin-left:auto}}
`;

function page(
  title: string,
  host: string,
  content: string,
  headerActions = "",
): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} | Liteblob</title><style>${STYLE}</style></head>
<body><header class="bar"><a class="brand" href="/admin">${MARK}<span>Liteblob</span></a><div class="bar-actions"><span class="host">${escapeHtml(host)}</span>${headerActions}</div></header><main>${content}</main></body></html>`;
}

/** A page for a signed-in admin, with a Sign out button in the header. */
const adminPage = (host: string, title: string, content: string): string =>
  page(
    title,
    host,
    content,
    '<form method="post" action="/admin/logout"><button class="quiet" type="submit">Sign out</button></form>',
  );

const hostOf = (url: string): string => new URL(url).host;

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function ago(value: string | null): string {
  if (value === null) return "never used";
  const seconds = Math.max(0, (Date.now() - Date.parse(value)) / 1000);
  if (seconds < 60) return "used just now";
  if (seconds < 3600) return `used ${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `used ${Math.floor(seconds / 3600)}h ago`;
  return `used ${Math.floor(seconds / 86400)}d ago`;
}

const entries = (count: number): string =>
  `${count} ${count === 1 ? "entry" : "entries"}`;

async function formField(request: Request, name: string): Promise<string> {
  return (await formFields(request))(name);
}

/** Reads a form once. Each field must appear exactly once as a string, unless it is optional and absent. */
async function formFields(
  request: Request,
): Promise<(name: string, fallback?: string) => string> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new LiteblobError("INVALID", "A valid form is required");
  }
  return (name, fallback) => {
    const values = form.getAll(name);
    if (values.length === 0 && fallback !== undefined) return fallback;
    if (values.length !== 1 || typeof values[0] !== "string") {
      throw new LiteblobError("INVALID", `${name} must be a string`);
    }
    return values[0];
  };
}

/** Keep post-login navigation on this console, including for untrusted form values. */
function returnPath(value: string, url: string): string {
  const origin = new URL(url).origin;
  try {
    const target = new URL(value, origin);
    if (
      target.origin === origin &&
      (target.pathname === "/admin" || target.pathname.startsWith("/admin/")) &&
      !/^\/admin\/(login|logout)\/?$/.test(target.pathname)
    )
      return target.pathname + target.search;
  } catch {}
  return "/admin";
}

function loginPage(host: string, next: string, error = ""): string {
  return page(
    "Sign in",
    host,
    `<section class="login" aria-labelledby="login-title"><h1 id="login-title">Sign in to Liteblob</h1><p>Enter your admin password to manage blobs and connections.</p><form method="post" action="/admin/login"><input type="hidden" name="next" value="${escapeHtml(next)}"><div class="field"><label for="password">Admin password</label><input id="password" name="password" type="password" autocomplete="current-password" required autofocus${error ? ' aria-invalid="true" aria-describedby="login-error"' : ""}></div>${error ? `<p class="notice" id="login-error" role="alert">${escapeHtml(error)}</p>` : ""}<div class="actions"><button type="submit">Sign in</button></div></form></section>`,
  );
}

function errorPage(host: string, title: string, message: string): string {
  return page(
    title,
    host,
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><div class="actions"><a class="button quiet" href="/admin">Back to admin</a></div>`,
  );
}

consoleRoutes.use("*", async (c, next) => {
  const secure = () => {
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    );
    c.header("Cache-Control", "no-store");
    // "same-origin" still sends no referrer to other sites. "no-referrer" would
    // make browsers send Origin: null on the console's own form posts.
    c.header("Referrer-Policy", "same-origin");
  };
  secure();
  const url = new URL(c.req.url);
  if (url.protocol === "http:" && !isLoopbackHttp(url)) {
    url.protocol = "https:";
    return c.redirect(url.href, 308);
  }
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    // Browsers set Sec-Fetch-Site themselves and pages cannot forge it, so it
    // decides when present. Otherwise Origin must name this Worker exactly.
    const site = c.req.header("Sec-Fetch-Site");
    const valid =
      site !== undefined
        ? site === "same-origin"
        : c.req.header("Origin") === url.origin;
    if (!valid) {
      return c.html(
        errorPage(
          url.host,
          "Submission blocked",
          "A same-origin form submission is required",
        ),
        403,
      );
    }
  }
  await next();
  secure();
});

consoleRoutes.get("/login", async (c) => {
  const next = returnPath(c.req.query("next") ?? "/admin", c.req.url);
  if (await hasAdminSession(c)) return c.redirect(next, 303);
  return c.html(loginPage(hostOf(c.req.url), next));
});

consoleRoutes.post(
  "/login",
  bodyLimit({
    maxSize: 8192,
    onError: (c) =>
      c.html(
        loginPage(
          hostOf(c.req.url),
          "/admin",
          "The sign-in request is too large. Please try again.",
        ),
        413,
      ),
  }),
  async (c) => {
    const field = await formFields(c.req.raw);
    const next = returnPath(field("next", "/admin"), c.req.url);
    if (!(await isAdminSecret(field("password"), c.env)))
      return c.html(
        loginPage(
          hostOf(c.req.url),
          next,
          "Incorrect password. Please try again.",
        ),
        401,
      );
    await startAdminSession(c);
    return c.redirect(next, 303);
  },
);

// Signing out also works after expiry, and never relies on a browser auth cache.
consoleRoutes.post("/logout", (c) => {
  endAdminSession(c);
  return c.redirect("/admin/login", 303);
});

consoleRoutes.use("*", async (c, next) => {
  if (!(await hasAdminSession(c))) {
    const target =
      c.req.method === "GET" || c.req.method === "HEAD"
        ? returnPath(c.req.url, c.req.url)
        : "/admin";
    return c.redirect(
      target === "/admin"
        ? "/admin/login"
        : `/admin/login?next=${encodeURIComponent(target)}`,
      303,
    );
  }
  await next();
});

consoleRoutes.onError((error, c) => {
  const host = hostOf(c.req.url);
  if (error instanceof LiteblobError) {
    const response = problem(error);
    response.headers.set("Content-Type", "text/html; charset=utf-8");
    return c.newResponse(
      errorPage(host, "Request could not be completed", error.message),
      response,
    );
  }
  console.error("console error", error);
  return c.html(
    errorPage(host, "Something went wrong", "Please try again."),
    500,
  );
});

const connectionCount = (count: number): string =>
  `${count} ${count === 1 ? "connection" : "connections"}`;

function commandPage(
  url: string,
  label: string,
  blob: string,
  token: string,
): string {
  const command = `curl -fsSL ${new URL(url).origin}/install.sh | sh -s -- ${token}`;
  return adminPage(
    hostOf(url),
    `Connected ${blob}`,
    `<h1>Connect <span class="blob">${escapeHtml(blob)}</span></h1><p>Run this on <strong>${escapeHtml(label)}</strong>. It adds a <code class="blob">liteblob-${escapeHtml(blob)}</code> MCP server to Claude Code and Codex with access to this blob only. Copy it now, it will not be shown again.</p><pre class="command">${escapeHtml(command)}</pre><p class="note">It contains a secret. Start the line with a space to keep it out of shell history (needs <code>HISTCONTROL=ignorespace</code>).</p><div class="actions"><a class="button" href="/admin">Done</a></div>`,
  );
}

async function findBlob(env: Env, name: string) {
  const blob = (await new AdminSession(env).listBlobs()).find(
    (candidate) => candidate.name === name,
  );
  if (!blob) throw new LiteblobError("NOT_FOUND", `Blob '${name}' not found`);
  return blob;
}

consoleRoutes.get("/", async (c) => {
  const session = new AdminSession(c.env);
  const [blobs, connections] = await Promise.all([
    session.listBlobs(),
    session.listConnections(),
  ]);
  const blobRows =
    blobs
      .map((blob) => {
        const name = escapeHtml(blob.name);
        return `<li><span class="name blob">${name}</span><span class="meta">${entries(blob.entries)} · ${size(blob.bytes)} · ${connectionCount(blob.connections)}</span><span class="links"><a class="link" href="/admin/blobs/${name}/connect" aria-label="Connect ${name}">Connect</a><a class="remove" href="/admin/blobs/${name}/delete" aria-label="Delete ${name}">Delete</a></span></li>`;
      })
      .join("") || '<li class="empty">No blobs yet.</li>';
  const connectionRows =
    connections
      .map((connection) => {
        const label = escapeHtml(connection.label);
        const id = escapeHtml(connection.id);
        return `<li><span class="name">${label}</span><span class="meta"><span class="blob">${escapeHtml(connection.blob)}</span> · <code>${id}</code> · ${ago(connection.last_used_at)}</span><a class="remove" href="/admin/connections/${id}/revoke" aria-label="Revoke ${label}">Revoke</a></li>`;
      })
      .join("") ||
    '<li class="empty">No connections yet. Use Connect on a blob.</li>';
  return c.html(
    adminPage(
      hostOf(c.req.url),
      "Admin",
      `<section aria-labelledby="blobs"><h2 id="blobs">Blobs</h2><form class="add" method="post" action="/admin/blobs"><input name="name" aria-label="New blob name" placeholder="new-blob-name" pattern="[a-z0-9][a-z0-9-]{0,62}" maxlength="63" autocomplete="off" required><button type="submit">Create</button></form><ul>${blobRows}</ul></section>
<section aria-labelledby="connections"><h2 id="connections">Connections</h2><ul>${connectionRows}</ul></section>`,
    ),
  );
});

consoleRoutes.post("/blobs", async (c) => {
  await new AdminSession(c.env).createBlob(await formField(c.req.raw, "name"));
  return c.redirect("/admin", 303);
});

consoleRoutes.get("/blobs/:blob/connect", async (c) => {
  const blob = await findBlob(c.env, c.req.param("blob"));
  const name = escapeHtml(blob.name);
  return c.html(
    adminPage(
      hostOf(c.req.url),
      `Connect ${blob.name}`,
      `<h1>Connect <span class="blob">${name}</span></h1><p>Name the machine you will run the command on. The command only grants access to this blob.</p><form class="add spaced" method="post" action="/admin/blobs/${name}/connections"><input name="label" aria-label="Machine label" placeholder="Machine label, e.g. macbook" maxlength="64" autocomplete="off" required autofocus><button type="submit">Create command</button></form><div class="actions"><a class="button quiet" href="/admin">Cancel</a></div>`,
    ),
  );
});

consoleRoutes.post("/blobs/:blob/connections", async (c) => {
  const { connection, token } = await new AdminSession(c.env).addConnection(
    c.req.param("blob"),
    await formField(c.req.raw, "label"),
  );
  return c.html(
    commandPage(c.req.url, connection.label, connection.blob, token),
  );
});

consoleRoutes.get("/blobs/:blob/delete", async (c) => {
  const blob = await findBlob(c.env, c.req.param("blob"));
  const escaped = escapeHtml(blob.name);
  const revokes =
    blob.connections === 0
      ? ""
      : ` and revokes ${connectionCount(blob.connections)}`;
  return c.html(
    adminPage(
      hostOf(c.req.url),
      `Delete ${blob.name}`,
      `<h1>Delete <span class="blob">${escaped}</span>?</h1><p>This permanently removes ${entries(blob.entries)} (${size(blob.bytes)})${revokes}. It cannot be undone.</p><form class="actions" method="post" action="/admin/blobs/${escaped}/delete"><input type="hidden" name="confirmation" value="${escaped}"><button class="danger" type="submit">Delete blob</button><a class="button quiet" href="/admin">Cancel</a></form>`,
    ),
  );
});

consoleRoutes.post("/blobs/:blob/delete", async (c) => {
  const name = c.req.param("blob");
  if ((await formField(c.req.raw, "confirmation")) !== name) {
    throw new LiteblobError("INVALID", "Deletion was not confirmed");
  }
  await new AdminSession(c.env).deleteBlob(name);
  return c.redirect("/admin", 303);
});

consoleRoutes.get("/connections/:id/revoke", async (c) => {
  const id = c.req.param("id");
  const connection = (await new AdminSession(c.env).listConnections()).find(
    (candidate) => candidate.id === id,
  );
  if (!connection) throw new LiteblobError("NOT_FOUND", "Connection not found");
  return c.html(
    adminPage(
      hostOf(c.req.url),
      `Revoke ${connection.label}`,
      `<h1>Revoke ${escapeHtml(connection.label)}?</h1><p>Agents using this connection lose access to <span class="blob">${escapeHtml(connection.blob)}</span> immediately. You can connect again later with a new command.</p><form class="actions" method="post" action="/admin/connections/${escapeHtml(connection.id)}/revoke"><button class="danger" type="submit">Revoke connection</button><a class="button quiet" href="/admin">Cancel</a></form>`,
    ),
  );
});

consoleRoutes.post("/connections/:id/revoke", async (c) => {
  await new AdminSession(c.env).revokeConnection(c.req.param("id"));
  return c.redirect("/admin", 303);
});
