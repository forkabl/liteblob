import { Hono } from "hono";
import { isAdmin } from "./auth";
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

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} | Liteblob</title>
<style>
:root{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#19232e;background:#f6f8fa;line-height:1.5;color-scheme:light}
*{box-sizing:border-box}body{margin:0}main{max-width:1120px;margin:0 auto;padding:40px 24px 64px}header{margin-bottom:32px}h1{font-size:28px;letter-spacing:-.7px;margin:0 0 4px}h2{font-size:20px;margin:0}p{margin:8px 0 16px}.muted{color:#526171}section{background:#fff;border:1px solid #d7dfe6;border-radius:10px;margin-top:24px;padding:24px}.section-head{display:flex;justify-content:space-between;gap:20px;align-items:center;margin-bottom:20px}.create{display:flex;align-items:end;gap:10px;flex-wrap:wrap}label{display:block;font-size:13px;font-weight:600}input{display:block;margin-top:6px;padding:9px 11px;border:1px solid #9ba9b6;border-radius:5px;font:inherit;max-width:100%;width:220px}button,.back{display:inline-block;padding:10px 14px;border:1px solid transparent;border-radius:5px;background:#234c76;color:white;font:inherit;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;white-space:nowrap}button:hover,.back:hover{background:#173956}button.danger{background:#fff;border-color:#d8a5a5;color:#a02323}button.danger:hover{background:#fff2f2}input:focus-visible,button:focus-visible,a:focus-visible{outline:3px solid #87b7e2;outline-offset:3px}.table-scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;text-align:left;font-size:13px}caption{text-align:left;color:#526171;padding-bottom:12px}th{color:#526171;font-weight:600;border-bottom:1px solid #d7dfe6;white-space:nowrap}th,td{padding:14px 12px;vertical-align:top}th:first-child,td:first-child{padding-left:0}th:last-child,td:last-child{padding-right:0}td{border-bottom:1px solid #edf0f3}tbody th,tbody td{vertical-align:middle}tbody form{display:flex;align-items:center}tbody input,tbody button{height:40px;padding-block:8px;line-height:22px}tbody th{color:inherit;border-bottom:1px solid #edf0f3}tbody tr:last-child th,tbody tr:last-child td{border-bottom:0}code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;white-space:nowrap}.delete{display:flex;gap:8px;align-items:center;min-width:250px}.delete input{width:180px;min-width:160px;margin:0;font-weight:400}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}.empty{color:#526171;padding:24px 0}.warning{border-left:4px solid #b47813;background:#fff8e8;padding:14px 18px}.secret{display:block;white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f6f9;border:1px solid #d7dfe6;padding:16px;border-radius:5px;font-size:14px}dt{font-weight:600;margin-top:24px}dd{margin:8px 0 24px}.machine-label{max-width:220px;overflow-wrap:anywhere}.date,.size{white-space:nowrap}.table-scroll{overscroll-behavior-x:contain}caption{white-space:normal;max-width:100%}
@media(max-width:720px){main{padding:24px 16px 40px}section{padding:18px}.section-head{display:block}.create{margin-top:16px}.create label{flex:1;min-width:150px}input{width:100%}h1{font-size:25px}}
</style></head><body><main><header><h1>Liteblob</h1><p class="muted">Your shared store for agent sessions.</p></header>${content}</main></body></html>`;
}

function date(value: string | null): string {
  return value === null
    ? "Never"
    : escapeHtml(value.replace("T", " ").replace(/\.\d+Z$/, " UTC"));
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function formField(request: Request, name: string): Promise<string> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new LiteblobError("INVALID", "A valid form is required");
  }
  const values = form.getAll(name);
  if (values.length !== 1 || typeof values[0] !== "string") {
    throw new LiteblobError("INVALID", `${name} must be a string`);
  }
  return values[0];
}

consoleRoutes.use("*", async (c, next) => {
  const secure = () => {
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    );
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
  };
  secure();
  if (
    !/^Basic\s/i.test(c.req.header("Authorization") ?? "") ||
    !(await isAdmin(c.req.raw, c.env))
  ) {
    const response = problem(
      new LiteblobError("UNAUTHORIZED", "Admin password required"),
      {
        "WWW-Authenticate": 'Basic realm="Liteblob admin", charset="UTF-8"',
      },
    );
    response.headers.set("Content-Type", "text/html; charset=utf-8");
    return c.newResponse(
      errorPage("Sign in required", "Admin password required"),
      response,
    );
  }
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("Origin");
    const valid =
      origin === undefined
        ? c.req.header("Sec-Fetch-Site") === "same-origin"
        : origin === new URL(c.req.url).origin;
    if (!valid) {
      return c.html(
        errorPage(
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

function errorPage(title: string, message: string): string {
  return page(
    title,
    `<section><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p><a class="back" href="/admin">Back to admin</a></section>`,
  );
}

consoleRoutes.onError((error, c) => {
  if (error instanceof LiteblobError) {
    const response = problem(error);
    response.headers.set("Content-Type", "text/html; charset=utf-8");
    return c.newResponse(
      errorPage("Request could not be completed", error.message),
      response,
    );
  }
  console.error("console error", error);
  return c.html(errorPage("Something went wrong", "Please try again."), 500);
});

consoleRoutes.get("/", async (c) => {
  const session = new AdminSession(c.env);
  const [blobs, machines] = await Promise.all([
    session.listBlobs(),
    session.listMachines(),
  ]);
  const blobRows = blobs
    .map(
      (blob) =>
        `<tr><th scope="row"><code>${escapeHtml(blob.name)}</code></th><td>${blob.entries}</td><td class="size">${size(blob.bytes)}</td><td class="date">${date(blob.created_at)}</td><td><form class="delete" method="post" action="/admin/blobs/${escapeHtml(blob.name)}/delete"><label class="visually-hidden" for="delete-${escapeHtml(blob.name)}">Type ${escapeHtml(blob.name)} to confirm deletion</label><input id="delete-${escapeHtml(blob.name)}" name="confirmation" placeholder="${escapeHtml(blob.name)}" autocomplete="off" required><button class="danger" type="submit">Delete</button></form></td></tr>`,
    )
    .join("");
  const machineRows = machines
    .map(
      (machine) =>
        `<tr><th class="machine-label" scope="row">${escapeHtml(machine.label)}</th><td><code>${escapeHtml(machine.id)}</code></td><td class="date">${date(machine.created_at)}</td><td class="date">${date(machine.last_used_at)}</td><td><form method="post" action="/admin/machines/${escapeHtml(machine.id)}/revoke"><button class="danger" type="submit" aria-label="Revoke ${escapeHtml(machine.label)}">Revoke</button></form></td></tr>`,
    )
    .join("");
  return c.html(
    page(
      "Admin",
      `
<section aria-labelledby="blobs-heading"><div class="section-head"><h2 id="blobs-heading">Blobs</h2><form class="create" method="post" action="/admin/blobs"><label>Blob name<input name="name" pattern="[a-z0-9][a-z0-9-]{0,62}" maxlength="63" placeholder="my-notes" required></label><button type="submit">Create blob</button></form></div><p class="muted">Deleting a blob permanently removes all its entries.</p><div class="table-scroll" tabindex="0" role="region" aria-label="Blobs table"><table><caption class="visually-hidden">Blobs</caption><thead><tr><th scope="col">Name</th><th scope="col">Entries</th><th scope="col">Size</th><th scope="col">Created</th><th scope="col">Delete blob</th></tr></thead><tbody>${blobRows || '<tr><td class="empty" colspan="5">No blobs yet. Create one to get started.</td></tr>'}</tbody></table></div></section>
<section aria-labelledby="machines-heading"><div class="section-head"><h2 id="machines-heading">Machines</h2><form class="create" method="post" action="/admin/machines"><label>Machine label<input name="label" maxlength="64" placeholder="macbook" required></label><button type="submit">Add machine</button></form></div><p class="muted">Each machine can read and write every blob. Revoke access at any time.</p><div class="table-scroll" tabindex="0" role="region" aria-label="Machines table"><table><caption class="visually-hidden">Machines</caption><thead><tr><th scope="col">Label</th><th scope="col">ID</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Access</th></tr></thead><tbody>${machineRows || '<tr><td class="empty" colspan="5">No machines yet. Add one to connect your agents.</td></tr>'}</tbody></table></div></section>`,
    ),
  );
});

consoleRoutes.post("/blobs", async (c) => {
  await new AdminSession(c.env).createBlob(await formField(c.req.raw, "name"));
  return c.redirect("/admin", 303);
});
consoleRoutes.post("/blobs/:blob/delete", async (c) => {
  const name = c.req.param("blob");
  if ((await formField(c.req.raw, "confirmation")) !== name) {
    throw new LiteblobError(
      "INVALID",
      "Type the blob name exactly to confirm deletion",
    );
  }
  await new AdminSession(c.env).deleteBlob(name);
  return c.redirect("/admin", 303);
});
consoleRoutes.post("/machines", async (c) => {
  const { machine, token } = await new AdminSession(c.env).addMachine(
    await formField(c.req.raw, "label"),
  );
  const command = `curl -fsSL ${new URL(c.req.url).origin}/install.sh | sh -s -- ${token}`;
  return c.html(
    page(
      "Machine added",
      `<section><h2>Machine added: ${escapeHtml(machine.label)}</h2><p class="warning">Copy this now, it will not be shown again.</p><dl><dt>Machine token</dt><dd><code class="secret">${escapeHtml(token)}</code></dd><dt>Install command</dt><dd><code class="secret">${escapeHtml(command)}</code></dd></dl><p class="muted">This command contains a secret. Keep it out of shell history: use a leading space with <code>HISTCONTROL=ignorespace</code> or <code>ignoreboth</code>, or delete the history line.</p><p>Run this on the machine you are adding to connect Claude Code and Codex.</p><a class="back" href="/admin">Back to admin</a></section>`,
    ),
  );
});
consoleRoutes.post("/machines/:id/revoke", async (c) => {
  await new AdminSession(c.env).revokeMachine(c.req.param("id"));
  return c.redirect("/admin", 303);
});
