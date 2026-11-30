import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, unique } from "../lib.mjs";

const basicAuth = (ctx) =>
  `Basic ${Buffer.from(`owner:${ctx.adminSecret}`).toString("base64")}`;
const cookieName = (url) =>
  new URL(url).protocol === "https:"
    ? "__Host-liteblob_admin"
    : "liteblob_admin";
const loginForm = (ctx, values, headers = {}, url = ctx.url) =>
  fetch(`${url}/admin/login`, {
    method: "POST",
    redirect: "manual",
    headers: { Origin: url, ...headers },
    body: new URLSearchParams(values),
  });
async function login(ctx, next = "/admin") {
  const response = await loginForm(ctx, { password: ctx.adminSecret, next });
  assert.equal(response.status, 303);
  return response;
}
const sessionCookie = (response) =>
  response.headers.get("set-cookie").split(";", 1)[0];
// One signed-in session shared by the console checks, like a person's browser.
const sessions = new WeakMap();
async function adminCookie(ctx) {
  if (!sessions.has(ctx)) sessions.set(ctx, sessionCookie(await login(ctx)));
  return sessions.get(ctx);
}
// Sign test credentials independently so expiry is exercised even when a client
// ignores cookie Max-Age. No test clock or auth bypass exists in the Worker.
function signedCookie(ctx, issued, secret = ctx.adminSecret, origin = ctx.url) {
  const value = `${issued}:${randomUUID()}`;
  const signature = createHmac(
    "sha256",
    `liteblob.admin.session.v1\0${origin}\0${secret}`,
  )
    .update(value)
    .digest("base64");
  return `${cookieName(ctx.url)}=${encodeURIComponent(`${value}.${signature}`)}`;
}
async function consoleRequest(
  ctx,
  path = "/admin",
  { method = "GET", form, origin = ctx.url, headers = {} } = {},
) {
  return fetch(`${ctx.url}${path}`, {
    method,
    redirect: "manual",
    headers: {
      Cookie: await adminCookie(ctx),
      ...(method === "POST" && origin !== null ? { Origin: origin } : {}),
      ...headers,
    },
    ...(form ? { body: new URLSearchParams(form) } : {}),
  });
}
async function expectConsoleError(response, status, message) {
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "same-origin");
  assert.match(
    response.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  const html = await response.text();
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(message.test(html), "HTML error explains the failure");
  assert.ok(html.includes('href="/admin">Back to admin</a>'));
}
const connections = async (ctx) =>
  (await (await ctx.admin("/v1/admin/connections")).json()).connections;
const blobs = async (ctx) =>
  (await (await ctx.admin("/v1/admin/blobs")).json()).blobs;

export const checks = [
  {
    name: "admin: require admin credentials and reject connection tokens",
    async run(ctx) {
      for (const path of ["/v1/admin/blobs", "/v1/admin/connections"]) {
        await ctx.expectProblem(await ctx.request(path), 401, "UNAUTHORIZED");
        await ctx.expectProblem(
          await ctx.request(path, { token: "wrong" }),
          401,
          "UNAUTHORIZED",
        );
        await ctx.expectProblem(
          await ctx.request(path, {
            headers: { Authorization: basicAuth(ctx) },
          }),
          401,
          "UNAUTHORIZED",
        );
      }
      const blob = await ctx.createBlob("admin-auth");
      const { token } = await ctx.connect(blob);
      await ctx.expectProblem(
        await ctx.request("/v1/admin/blobs", { token }),
        401,
        "UNAUTHORIZED",
      );
      await ctx.expectProblem(
        await ctx.request("/v1/blobs", { token: ctx.adminSecret }),
        401,
        "UNAUTHORIZED",
      );
    },
  },
  {
    name: "admin: create, list and delete blobs with connection counts",
    async run(ctx) {
      const name = await ctx.createBlob("admin");
      await ctx.expectProblem(
        await ctx.admin("/v1/admin/blobs", { method: "POST", json: { name } }),
        409,
        "ALREADY_EXISTS",
      );
      for (const name of ["", "Invalid", "../bad", "a".repeat(64)]) {
        await ctx.expectProblem(
          await ctx.admin("/v1/admin/blobs", {
            method: "POST",
            json: { name },
          }),
          400,
          "INVALID",
        );
      }
      const blob = (await blobs(ctx)).find((blob) => blob.name === name);
      assert.deepEqual(Object.keys(blob).sort(), [
        "bytes",
        "connections",
        "created_at",
        "entries",
        "name",
      ]);
      assert.equal(blob.entries, 0);
      assert.equal(blob.bytes, 0);
      assert.equal(blob.connections, 0);
      assert.ok(Number.isFinite(Date.parse(blob.created_at)));
      assert.equal(
        (await ctx.admin(`/v1/admin/blobs/${name}`, { method: "DELETE" }))
          .status,
        204,
      );
      assert.ok(!(await blobs(ctx)).some((blob) => blob.name === name));
      await ctx.expectProblem(
        await ctx.admin(`/v1/admin/blobs/${unique("missing")}`, {
          method: "DELETE",
        }),
        404,
        "NOT_FOUND",
      );
    },
  },
  {
    name: "admin: connect per blob, list, record use and revoke without leaking tokens",
    async run(ctx) {
      const blob = await ctx.createBlob("connections");
      const label = unique("connection");
      const { id, token, install_command } = await ctx.connect(blob, label);
      const other = await ctx.connect(blob);
      assert.match(id, /^[0-9a-f]{16}$/);
      assert.ok(new RegExp(`^lb_${id}_[A-Za-z0-9_-]{43}$`).test(token));
      assert.ok(
        install_command ===
          `curl -fsSL ${ctx.url}/install.sh | sh -s -- ${token}`,
      );
      const listed = await ctx.admin("/v1/admin/connections");
      const text = await listed.text();
      assert.ok(!text.includes(token));
      assert.ok(!text.includes("token_hash"));
      const connection = JSON.parse(text).connections.find(
        (connection) => connection.id === id,
      );
      assert.deepEqual(Object.keys(connection).sort(), [
        "blob",
        "created_at",
        "id",
        "label",
        "last_used_at",
      ]);
      assert.equal(connection.blob, blob);
      assert.equal(connection.label, label);
      assert.equal(connection.last_used_at, null);
      assert.equal(
        (await blobs(ctx)).find((record) => record.name === blob).connections,
        2,
      );
      const visible = await (await ctx.request("/v1/blobs", { token })).json();
      assert.deepEqual(
        visible.blobs.map((record) => record.name),
        [blob],
      );
      const used = (await connections(ctx)).find((record) => record.id === id);
      assert.ok(Number.isFinite(Date.parse(used.last_used_at)));
      assert.equal((await ctx.request("/v1/blobs", { token })).status, 200);
      assert.equal(
        (await connections(ctx)).find((record) => record.id === id)
          .last_used_at,
        used.last_used_at,
      );
      assert.equal(
        (await ctx.admin(`/v1/admin/connections/${id}`, { method: "DELETE" }))
          .status,
        204,
      );
      await ctx.expectProblem(
        await ctx.request("/v1/blobs", { token }),
        401,
        "UNAUTHORIZED",
      );
      await ctx.expectProblem(
        await ctx.admin(`/v1/admin/connections/${id}`, { method: "DELETE" }),
        404,
        "NOT_FOUND",
      );
      assert.ok(!(await connections(ctx)).some((record) => record.id === id));
      assert.equal(
        (await blobs(ctx)).find((record) => record.name === blob).connections,
        1,
      );
      assert.equal(
        (await ctx.request("/v1/blobs", { token: other.token })).status,
        200,
      );
    },
  },
  {
    name: "admin: validate JSON and labels and reject connections to unknown blobs",
    async run(ctx) {
      const blob = await ctx.createBlob("validation");
      for (const path of [
        "/v1/admin/blobs",
        `/v1/admin/blobs/${blob}/connections`,
      ]) {
        for (const body of ["{", "null", "[]", "{}", '{"name":1,"label":1}']) {
          await ctx.expectProblem(
            await ctx.admin(path, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body,
            }),
            400,
            "INVALID",
          );
        }
      }
      for (const label of ["", "  ", "x".repeat(65)]) {
        await ctx.expectProblem(
          await ctx.admin(`/v1/admin/blobs/${blob}/connections`, {
            method: "POST",
            json: { label },
          }),
          400,
          "INVALID",
        );
      }
      await ctx.expectProblem(
        await ctx.admin(`/v1/admin/blobs/${unique("missing")}/connections`, {
          method: "POST",
          json: { label: "test" },
        }),
        404,
        "NOT_FOUND",
      );
    },
  },
  {
    name: "admin: deleting a blob revokes its connections and preserves other blobs",
    async run(ctx) {
      const blob = await ctx.createBlob("cascade");
      const otherBlob = await ctx.createBlob("preserved");
      const first = await ctx.connect(blob);
      const second = await ctx.connect(blob);
      const other = await ctx.connect(otherBlob);
      await ctx.expectProblem(
        await ctx.request(`/v1/blobs/${otherBlob}/entries`, {
          token: first.token,
        }),
        404,
        "NOT_FOUND",
      );
      assert.equal(
        (await ctx.admin(`/v1/admin/blobs/${blob}`, { method: "DELETE" }))
          .status,
        204,
      );
      const listed = await connections(ctx);
      assert.ok(!listed.some((connection) => connection.blob === blob));
      assert.ok(listed.some((connection) => connection.id === other.id));
      for (const { token } of [first, second])
        await ctx.expectProblem(
          await ctx.request("/v1/blobs", { token }),
          401,
          "UNAUTHORIZED",
        );
      assert.equal(
        (await ctx.request("/v1/blobs", { token: other.token })).status,
        200,
      );
      assert.equal(
        (
          await ctx.admin("/v1/admin/blobs", {
            method: "POST",
            json: { name: blob },
          })
        ).status,
        201,
      );
      assert.equal(
        (await blobs(ctx)).find((record) => record.name === blob).connections,
        0,
      );
      await ctx.expectProblem(
        await ctx.request("/v1/blobs", { token: first.token }),
        401,
        "UNAUTHORIZED",
      );
    },
  },
  {
    name: "admin: malformed, unknown and incorrect connection tokens are unauthorized",
    async run(ctx) {
      const blob = await ctx.createBlob("token-check");
      const { token } = await ctx.connect(blob);
      const wrongSecret = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
      for (const candidate of [
        undefined,
        "bad",
        "lb_123_secret",
        `lb_${"0".repeat(16)}_${"A".repeat(43)}`,
        wrongSecret,
      ]) {
        await ctx.expectProblem(
          await ctx.request("/v1/blobs", { token: candidate }),
          401,
          "UNAUTHORIZED",
        );
        await ctx.expectProblem(
          await ctx.request(`/v1/blobs/${blob}/entries`, { token: candidate }),
          401,
          "UNAUTHORIZED",
        );
      }
    },
  },
  {
    name: "admin: require Bearer auth and application/json on writes",
    async run(ctx) {
      const blob = await ctx.createBlob("media");
      for (const path of [
        "/v1/admin/blobs",
        `/v1/admin/blobs/${blob}/connections`,
      ]) {
        const body = JSON.stringify({
          name: unique("media"),
          label: unique("media"),
        });
        await ctx.expectProblem(
          await ctx.request(path, {
            method: "POST",
            headers: {
              Authorization: basicAuth(ctx),
              "Content-Type": "text/plain",
              Origin: "https://evil.invalid",
            },
            body,
          }),
          401,
          "UNAUTHORIZED",
        );
        for (const headers of [{}, { "Content-Type": "text/plain" }]) {
          await ctx.expectProblem(
            await ctx.admin(path, { method: "POST", headers, body }),
            415,
            "UNSUPPORTED_MEDIA_TYPE",
          );
        }
      }
      assert.equal(
        (
          await ctx.admin(`/v1/admin/blobs/${blob}/connections`, {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ label: unique("charset") }),
          })
        ).status,
        201,
      );
    },
  },
  {
    name: "console: sign-in page replaces Basic auth and sets security headers",
    async run(ctx) {
      for (const headers of [
        {},
        { Authorization: basicAuth(ctx) },
        { Authorization: `Bearer ${ctx.adminSecret}` },
      ]) {
        const response = await ctx.request("/admin", {
          headers,
          redirect: "manual",
        });
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/admin/login");
        assert.equal(response.headers.get("www-authenticate"), null);
      }
      const response = await ctx.request("/admin/login");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "same-origin");
      assert.equal(
        response.headers.get("content-security-policy"),
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      );
      const loginHtml = await response.text();
      assert.ok(loginHtml.includes('autocomplete="current-password"'));
      assert.ok(!loginHtml.includes('name="username"'));
      assert.ok(!loginHtml.includes('action="/admin/logout"'));
      const signedIn = await consoleRequest(ctx);
      assert.equal(signedIn.status, 200);
      const html = await signedIn.text();
      assert.ok(html.includes('aria-labelledby="blobs"'));
      assert.ok(html.includes('aria-labelledby="connections"'));
      assert.ok(html.includes('action="/admin/logout"'));
      assert.ok(!html.includes("<script"));
    },
  },
  {
    name: "console: login, cookie boundaries, and logout",
    async run(ctx) {
      for (const password of ["", "incorrect-password<&>"]) {
        const failed = await loginForm(ctx, { password });
        assert.equal(failed.status, 401);
        assert.equal(failed.headers.get("set-cookie"), null);
        assert.equal(failed.headers.get("www-authenticate"), null);
        const text = await failed.text();
        assert.match(text, /role="alert"/);
        assert.ok(!text.includes("incorrect-password"));
      }
      const oversized = await loginForm(ctx, { password: "a".repeat(9000) });
      assert.equal(oversized.status, 413);
      const duplicate = new URLSearchParams({ password: ctx.adminSecret });
      duplicate.append("password", "other");
      assert.equal((await loginForm(ctx, duplicate)).status, 400);
      // The next field is optional, for password managers and scripts.
      const bare = await loginForm(ctx, { password: ctx.adminSecret });
      assert.equal(bare.status, 303);
      assert.equal(bare.headers.get("location"), "/admin");

      const response = await login(ctx);
      const header = response.headers.get("set-cookie");
      assert.match(header, /HttpOnly/);
      assert.match(header, /SameSite=Lax/);
      assert.match(header, /Max-Age=43200/);
      assert.match(header, /Path=\//);
      if (ctx.url.startsWith("https:")) assert.match(header, /Secure/);
      assert.ok(!decodeURIComponent(header).includes(ctx.adminSecret));
      const Cookie = sessionCookie(response);
      const request = (path, init = {}) =>
        ctx.request(path, { ...init, redirect: "manual" });
      assert.equal(
        (await request("/admin", { headers: { Cookie } })).status,
        200,
      );
      assert.equal(
        (await request("/admin/login", { headers: { Cookie } })).status,
        303,
      );
      // The session is for the console only, never the admin API.
      await ctx.expectProblem(
        await ctx.request("/v1/admin/blobs", { headers: { Cookie } }),
        401,
        "UNAUTHORIZED",
      );
      // A GET never signs out (including link prefetches).
      assert.equal(
        (await request("/admin/logout", { headers: { Cookie } })).headers.get(
          "set-cookie",
        ),
        null,
      );
      const logout = await fetch(`${ctx.url}/admin/logout`, {
        method: "POST",
        redirect: "manual",
        headers: { Origin: ctx.url, Cookie },
      });
      assert.equal(logout.status, 303);
      assert.equal(logout.headers.get("location"), "/admin/login");
      assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
      assert.match(logout.headers.get("set-cookie"), /HttpOnly/);
    },
  },
  {
    name: "console: reject forged, expired, future, and wrong-origin sessions",
    async run(ctx) {
      const now = Math.floor(Date.now() / 1000);
      const status = async (Cookie) =>
        (
          await ctx.request("/admin", {
            headers: { Cookie },
            redirect: "manual",
          })
        ).status;
      assert.equal(await status(signedCookie(ctx, now)), 200);
      const name = cookieName(ctx.url);
      for (const Cookie of [
        `${name}=not-a-session`,
        `${name}=%E0%A4%A`,
        signedCookie(ctx, now - 43201),
        signedCookie(ctx, now + 3600),
        signedCookie(ctx, now, "previous-admin-password"),
        signedCookie(ctx, now, ctx.adminSecret, "https://another.example"),
      ])
        assert.equal(await status(Cookie), 303, Cookie);
    },
  },
  {
    name: "console: same-origin sign-in forms and safe post-login redirects",
    async run(ctx) {
      const Cookie = await adminCookie(ctx);
      for (const path of ["/admin/login", "/admin/logout"]) {
        for (const headers of [
          { "Sec-Fetch-Site": "cross-site" },
          { "Sec-Fetch-Site": "same-site" },
          { Origin: "https://attacker.example" },
          { Origin: "null" },
        ]) {
          const blocked = await fetch(`${ctx.url}${path}`, {
            method: "POST",
            redirect: "manual",
            headers: { Origin: ctx.url, Cookie, ...headers },
            body: new URLSearchParams({ password: ctx.adminSecret }),
          });
          assert.equal(blocked.status, 403, path);
          assert.equal(blocked.headers.get("set-cookie"), null);
          assert.ok(!(await blocked.text()).includes('action="/admin/logout"'));
        }
      }
      // Signed-out posts go to the sign-in page, never into the console.
      const signedOut = await fetch(`${ctx.url}/admin/blobs`, {
        method: "POST",
        redirect: "manual",
        headers: { Origin: ctx.url },
        body: new URLSearchParams({ name: unique("signed-out") }),
      });
      assert.equal(signedOut.status, 303);
      assert.equal(signedOut.headers.get("location"), "/admin/login");
      const deepPath = "/admin/blobs/example/connect";
      const redirected = await ctx.request(deepPath, { redirect: "manual" });
      assert.equal(
        redirected.headers.get("location"),
        `/admin/login?next=${encodeURIComponent(deepPath)}`,
      );
      const page = await (
        await ctx.request(`/admin/login?next=${encodeURIComponent(deepPath)}`)
      ).text();
      assert.ok(page.includes(`name="next" value="${deepPath}"`));
      assert.equal(
        (await login(ctx, deepPath)).headers.get("location"),
        deepPath,
      );
      for (const next of [
        "https://attacker.example/admin",
        "//attacker.example/admin",
        "/\\attacker.example/admin",
        "/admin/../install.sh",
        "/admin/login",
        "/admin/logout",
        "javascript:alert(1)",
      ]) {
        assert.equal(
          (await login(ctx, next)).headers.get("location"),
          "/admin",
          next,
        );
      }
    },
  },
  {
    name: "console: reject cross-origin connection forms and accept same-origin fetch metadata",
    async run(ctx) {
      const blob = await ctx.createBlob("origin");
      for (const origin of [
        null,
        "null",
        "https://example.invalid",
        `${ctx.url}.invalid`,
      ]) {
        assert.equal(
          (
            await consoleRequest(ctx, `/admin/blobs/${blob}/connections`, {
              method: "POST",
              origin,
              form: { label: "blocked" },
            })
          ).status,
          403,
        );
      }
      for (const site of ["cross-site", "same-site", "none"]) {
        assert.equal(
          (
            await consoleRequest(ctx, `/admin/blobs/${blob}/connections`, {
              method: "POST",
              headers: { "Sec-Fetch-Site": site },
              form: { label: "blocked" },
            })
          ).status,
          403,
          `Sec-Fetch-Site ${site} is rejected even with a matching Origin`,
        );
      }
      // Real browsers can send Origin: null on same-origin form posts; fetch
      // metadata is authoritative when present.
      const response = await consoleRequest(
        ctx,
        `/admin/blobs/${blob}/connections`,
        {
          method: "POST",
          origin: "null",
          headers: { "Sec-Fetch-Site": "same-origin" },
          form: { label: unique("metadata") },
        },
      );
      assert.equal(response.status, 200);
      assert.ok(
        /copy it now, it will not be shown again/i.test(await response.text()),
      );
      assert.equal(
        (await blobs(ctx)).find((record) => record.name === blob).connections,
        1,
      );
    },
  },
  {
    name: "console: Connect page and command identify one blob, escape labels and show tokens once",
    async run(ctx) {
      const blob = await ctx.createBlob("console-connect");
      const main = await (await consoleRequest(ctx)).text();
      assert.ok(main.includes(`href="/admin/blobs/${blob}/connect"`));
      const connect = await consoleRequest(ctx, `/admin/blobs/${blob}/connect`);
      assert.equal(connect.status, 200);
      const connectHtml = await connect.text();
      assert.ok(
        connectHtml.includes(`action="/admin/blobs/${blob}/connections"`),
      );
      assert.ok(connectHtml.includes('name="label"'));
      const label = `<img src=x onerror='x'>${unique("m")}`;
      const response = await consoleRequest(
        ctx,
        `/admin/blobs/${blob}/connections`,
        { method: "POST", form: { label } },
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const html = await response.text();
      assert.ok(!html.includes(label));
      assert.ok(html.includes("&lt;img src=x onerror=&#39;x&#39;&gt;"));
      assert.ok(html.includes(`liteblob-${blob}`));
      assert.ok(/copy it now, it will not be shown again/i.test(html));
      assert.ok(html.includes("HISTCONTROL=ignorespace"));
      const token = html.match(/lb_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/)?.[0];
      assert.ok(token, "command includes the one-time connection token");
      const listing = await (await consoleRequest(ctx)).text();
      assert.ok(!listing.includes(token));
      assert.ok(!listing.includes(label));
      assert.ok(listing.includes("&lt;img src=x onerror=&#39;x&#39;&gt;"));
      const id = token.split("_")[1];
      const confirmation = await consoleRequest(
        ctx,
        `/admin/connections/${id}/revoke`,
      );
      assert.equal(confirmation.status, 200);
      const revokeHtml = await confirmation.text();
      assert.ok(
        revokeHtml.includes(`action="/admin/connections/${id}/revoke"`),
      );
      assert.ok(!revokeHtml.includes(label));
      assert.ok(revokeHtml.includes("&lt;img src=x onerror=&#39;x&#39;&gt;"));
      assert.equal((await ctx.request("/v1/blobs", { token })).status, 200);
      assert.equal(
        (
          await consoleRequest(ctx, `/admin/connections/${id}/revoke`, {
            method: "POST",
            origin: "https://evil.invalid",
            form: {},
          })
        ).status,
        403,
      );
      assert.equal((await ctx.request("/v1/blobs", { token })).status, 200);
      const revoked = await consoleRequest(
        ctx,
        `/admin/connections/${id}/revoke`,
        { method: "POST", form: {} },
      );
      assert.equal(revoked.status, 303);
      assert.equal(revoked.headers.get("location"), "/admin");
      await ctx.expectProblem(
        await ctx.request("/v1/blobs", { token }),
        401,
        "UNAUTHORIZED",
      );
      assert.ok(
        !(await connections(ctx)).some((connection) => connection.id === id),
      );
    },
  },
  {
    name: "console: delete confirmation describes revoked connections and deletion revokes them",
    async run(ctx) {
      const blob = unique("console-delete");
      assert.equal(
        (
          await consoleRequest(ctx, "/admin/blobs", {
            method: "POST",
            form: { name: blob },
          })
        ).status,
        303,
      );
      const first = await ctx.connect(blob);
      const second = await ctx.connect(blob);
      const confirmation = await consoleRequest(
        ctx,
        `/admin/blobs/${blob}/delete`,
      );
      assert.equal(confirmation.status, 200);
      const html = await confirmation.text();
      assert.ok(html.includes("revokes 2 connections"));
      assert.ok(html.includes(`name="confirmation" value="${blob}"`));
      assert.ok((await blobs(ctx)).some((record) => record.name === blob));
      await expectConsoleError(
        await consoleRequest(ctx, `/admin/blobs/${blob}/delete`, {
          method: "POST",
          form: { confirmation: "wrong" },
        }),
        400,
        /Deletion was not confirmed/,
      );
      assert.equal(
        (
          await consoleRequest(ctx, `/admin/blobs/${blob}/delete`, {
            method: "POST",
            origin: null,
            form: { confirmation: blob },
          })
        ).status,
        403,
      );
      assert.ok((await blobs(ctx)).some((record) => record.name === blob));
      const deleted = await consoleRequest(ctx, `/admin/blobs/${blob}/delete`, {
        method: "POST",
        form: { confirmation: blob },
      });
      assert.equal(deleted.status, 303);
      assert.equal(deleted.headers.get("location"), "/admin");
      assert.ok(!(await blobs(ctx)).some((record) => record.name === blob));
      for (const { token } of [first, second])
        await ctx.expectProblem(
          await ctx.request("/v1/blobs", { token }),
          401,
          "UNAUTHORIZED",
        );
    },
  },
  {
    name: "console: render duplicate, invalid and missing-resource errors as HTML",
    async run(ctx) {
      const blob = await ctx.createBlob("console-errors");
      await expectConsoleError(
        await consoleRequest(ctx, "/admin/blobs", {
          method: "POST",
          form: { name: blob },
        }),
        409,
        /already exists/,
      );
      await expectConsoleError(
        await consoleRequest(ctx, `/admin/blobs/${blob}/connections`, {
          method: "POST",
          form: { label: " " },
        }),
        400,
        /Labels are 1-64 characters/,
      );
      for (const action of ["connect", "delete"]) {
        await expectConsoleError(
          await consoleRequest(
            ctx,
            `/admin/blobs/${unique("missing")}/${action}`,
          ),
          404,
          /not found/,
        );
      }
      await expectConsoleError(
        await consoleRequest(
          ctx,
          `/admin/connections/${unique("missing")}/revoke`,
        ),
        404,
        /not found/,
      );
      await ctx.expectProblem(
        await ctx.admin("/v1/admin/blobs", {
          method: "POST",
          json: { name: blob },
        }),
        409,
        "ALREADY_EXISTS",
      );
    },
  },
];
checks.push({
  name: "console: sign in with a UTF-8 admin password on a fresh Worker",
  async run() {
    const dir = await mkdtemp(join(tmpdir(), "liteblob-unicode-auth-"));
    const secret = `${crypto.randomUUID()}-café-東京`;
    const envFile = join(dir, ".dev.vars");
    await writeFile(envFile, `ADMIN_SECRET=${JSON.stringify(secret)}\n`, {
      mode: 0o600,
    });
    const reservation = createServer();
    await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const { port } = reservation.address();
    await new Promise((resolve) => reservation.close(resolve));
    const worker = spawn(
      process.execPath,
      [
        new URL(
          "../../../node_modules/wrangler/bin/wrangler.js",
          import.meta.url,
        ).pathname,
        "dev",
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--persist-to",
        join(dir, "state"),
        "--env-file",
        envFile,
        "--show-interactive-dev-session=false",
      ],
      {
        stdio: "ignore",
        // A shell ADMIN_SECRET would override the isolated Worker's .dev.vars.
        env: {
          ...process.env,
          ADMIN_SECRET: undefined,
          WRANGLER_SEND_METRICS: "false",
        },
      },
    );
    const exited = new Promise((resolve) => worker.once("exit", resolve));
    try {
      const origin = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < deadline && worker.exitCode === null) {
        try {
          if (
            (
              await fetch(`${origin}/healthz`, {
                signal: AbortSignal.timeout(500),
              })
            ).ok
          ) {
            ready = true;
            break;
          }
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(ready, "isolated Unicode-password Worker starts");
      const signedIn = await loginForm(
        { adminSecret: secret },
        { password: secret },
        {},
        origin,
      );
      assert.equal(signedIn.status, 303, "Unicode password signs in");
      const Cookie = sessionCookie(signedIn);
      assert.equal(
        (await fetch(`${origin}/admin`, { headers: { Cookie } })).status,
        200,
        "the session opens the console",
      );
    } finally {
      if (worker.exitCode === null && worker.signalCode === null)
        worker.kill("SIGTERM");
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
});
