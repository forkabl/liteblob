import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, unique } from "../lib.mjs";

export const checks = [
  {
    name: "admin: require admin credentials and reject machine tokens",
    async run(ctx) {
      for (const path of ["/v1/admin/blobs", "/v1/admin/machines"]) {
        await ctx.expectProblem(await ctx.request(path), 401, "UNAUTHORIZED");
        await ctx.expectProblem(
          await ctx.request(path, { token: "wrong" }),
          401,
          "UNAUTHORIZED",
        );
      }
      const { token } = await ctx.addMachine();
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
    name: "admin: create, list, reject duplicates and delete blobs",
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
      await ctx.expectProblem(
        await ctx.admin(`/v1/admin/blobs/${unique("missing")}`, {
          method: "DELETE",
        }),
        404,
        "NOT_FOUND",
      );

      const response = await ctx.admin("/v1/admin/blobs");
      assert.equal(response.status, 200);
      const { blobs } = await response.json();
      const blob = blobs.find((blob) => blob.name === name);
      assert.deepEqual(Object.keys(blob).sort(), [
        "bytes",
        "created_at",
        "entries",
        "name",
      ]);
      assert.equal(blob.entries, 0);
      assert.equal(blob.bytes, 0);
      assert.ok(Number.isFinite(Date.parse(blob.created_at)));
      assert.equal(
        (await ctx.admin(`/v1/admin/blobs/${name}`, { method: "DELETE" }))
          .status,
        204,
      );
      const after = await (await ctx.admin("/v1/admin/blobs")).json();
      assert.ok(!after.blobs.some((blob) => blob.name === name));
    },
  },
  {
    name: "admin: validate JSON bodies and labels",
    async run(ctx) {
      for (const path of ["/v1/admin/blobs", "/v1/admin/machines"]) {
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
          await ctx.admin("/v1/admin/machines", {
            method: "POST",
            json: { label },
          }),
          400,
          "INVALID",
        );
      }
    },
  },
  {
    name: "admin: add, list and revoke machines without leaking tokens",
    async run(ctx) {
      const label = unique("admin-machine");
      const { id, token, install_command } = await ctx.addMachine(label);
      assert.match(id, /^[0-9a-f]{16}$/);
      assert.match(token, new RegExp(`^lb_${id}_[A-Za-z0-9_-]{43}$`));
      assert.equal(
        install_command,
        `curl -fsSL ${ctx.url}/install.sh | sh -s -- ${token}`,
      );
      const response = await ctx.admin("/v1/admin/machines");
      const text = await response.text();
      assert.ok(!text.includes(token));
      assert.ok(!text.includes("token_hash"));
      const machine = JSON.parse(text).machines.find(
        (machine) => machine.id === id,
      );
      assert.equal(machine.label, label);
      assert.equal(machine.last_used_at, null);

      assert.equal((await ctx.request("/v1/blobs", { token })).status, 200);
      const used = (
        await (await ctx.admin("/v1/admin/machines")).json()
      ).machines.find((machine) => machine.id === id);
      assert.ok(Number.isFinite(Date.parse(used.last_used_at)));
      assert.equal((await ctx.request("/v1/blobs", { token })).status, 200);
      const again = (
        await (await ctx.admin("/v1/admin/machines")).json()
      ).machines.find((machine) => machine.id === id);
      assert.equal(again.last_used_at, used.last_used_at);
      assert.equal(
        (await ctx.admin(`/v1/admin/machines/${id}`, { method: "DELETE" }))
          .status,
        204,
      );
      await ctx.expectProblem(
        await ctx.admin(`/v1/admin/machines/${id}`, { method: "DELETE" }),
        404,
        "NOT_FOUND",
      );
      assert.ok(
        !(await (await ctx.admin("/v1/admin/machines")).json()).machines.some(
          (machine) => machine.id === id,
        ),
      );
      await ctx.expectProblem(
        await ctx.request("/v1/blobs", { token }),
        401,
        "UNAUTHORIZED",
      );
    },
  },
  {
    name: "admin: malformed, unknown and incorrect machine tokens are unauthorized",
    async run(ctx) {
      const { token } = await ctx.addMachine();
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
          await ctx.request(`/v1/blobs/${unique("missing")}/entries`, {
            token: candidate,
          }),
          401,
          "UNAUTHORIZED",
        );
      }
      await ctx.expectProblem(
        await ctx.request(`/v1/blobs/${unique("missing")}/entries`, { token }),
        404,
        "NOT_FOUND",
      );
    },
  },
];

const basicAuth = (ctx) =>
  `Basic ${Buffer.from(`owner:${ctx.adminSecret}`).toString("base64")}`;
async function consoleRequest(
  ctx,
  path = "/admin",
  { method = "GET", form, origin = ctx.url, headers = {} } = {},
) {
  return fetch(`${ctx.url}${path}`, {
    method,
    redirect: "manual",
    headers: {
      Authorization: basicAuth(ctx),
      ...(method === "POST" && origin !== null ? { Origin: origin } : {}),
      ...headers,
    },
    ...(form ? { body: new URLSearchParams(form) } : {}),
  });
}

checks.push(
  {
    name: "console: require Basic auth and set security headers",
    async run(ctx) {
      for (const headers of [
        {},
        { Authorization: "Basic YmFkOmJhZA==" },
        { Authorization: `Bearer ${ctx.adminSecret}` },
      ]) {
        const response = await ctx.request("/admin", { headers });
        assert.equal(response.status, 401);
        assert.equal(
          response.headers.get("www-authenticate"),
          'Basic realm="Liteblob admin", charset="UTF-8"',
        );
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("referrer-policy"), "no-referrer");
        assert.equal(
          response.headers.get("content-security-policy"),
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        );
      }
      const response = await consoleRequest(ctx);

      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /<ul>/);
      assert.match(html, /name="name"/);
      assert.match(html, /name="label"/);
      assert.ok(!html.includes("<script"));
    },
  },
  {
    name: "console: reject cross-origin writes and accept same-origin fetch metadata",
    async run(ctx) {
      for (const origin of [
        null,
        "null",
        "https://example.invalid",
        `${ctx.url}.invalid`,
      ]) {
        const response = await consoleRequest(ctx, "/admin/machines", {
          method: "POST",
          origin,
          form: { label: "blocked" },
        });
        assert.equal(response.status, 403);
      }
      const response = await consoleRequest(ctx, "/admin/machines", {
        method: "POST",
        origin: null,
        headers: { "Sec-Fetch-Site": "same-origin" },
        form: { label: unique("metadata") },
      });
      assert.equal(response.status, 200);
      assert.ok(
        (await response.text()).includes(
          "Copy it now, it will not be shown again",
        ),
        "show the one-time token warning",
      );
    },
  },
  {
    name: "console: create and confirm deletion through forms",
    async run(ctx) {
      const name = unique("console");
      const created = await consoleRequest(ctx, "/admin/blobs", {
        method: "POST",
        form: { name },
      });
      assert.equal(created.status, 303);
      assert.equal(created.headers.get("location"), "/admin");
      const refused = await consoleRequest(ctx, `/admin/blobs/${name}/delete`, {
        method: "POST",
        form: { confirmation: "wrong" },
      });
      assert.equal(refused.headers.get("cache-control"), "no-store");
      assert.equal(refused.headers.get("referrer-policy"), "no-referrer");
      await expectConsoleError(refused, 400, /Deletion was not confirmed/);

      const html = await (await consoleRequest(ctx)).text();
      assert.ok(html.includes(name));
      assert.ok(html.includes(`href="/admin/blobs/${name}/delete"`));
      const confirm = await consoleRequest(ctx, `/admin/blobs/${name}/delete`);
      assert.equal(confirm.status, 200);
      const confirmHtml = await confirm.text();
      assert.match(confirmHtml, /cannot be undone/);
      assert.ok(confirmHtml.includes(`name="confirmation" value="${name}"`));
      const deleted = await consoleRequest(ctx, `/admin/blobs/${name}/delete`, {
        method: "POST",
        form: { confirmation: name },
      });
      assert.equal(deleted.status, 303);
      assert.equal(deleted.headers.get("location"), "/admin");
      assert.ok(!(await (await consoleRequest(ctx)).text()).includes(name));
    },
  },
  {
    name: "console: show a machine token once, escape labels and revoke access",
    async run(ctx) {
      const label = `<img src=x onerror='x'>${unique("m")}`;
      const response = await consoleRequest(ctx, "/admin/machines", {
        method: "POST",
        form: { label },
      });
      assert.equal(response.status, 200);
      const result = await response.text();
      assert.ok(
        result.includes("Copy it now, it will not be shown again"),
        "show the one-time token warning",
      );
      assert.ok(
        result.includes("Run this on <strong>"),
        "show the destination machine instruction",
      );
      assert.ok(!result.includes(label));
      assert.ok(result.includes("&lt;img src=x onerror=&#39;x&#39;&gt;"));
      assert.ok(
        result.includes("It contains a secret"),
        "warn about keeping the token out of shell history",
      );
      assert.ok(result.includes("HISTCONTROL=ignorespace"));
      const token = result.match(/lb_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/)?.[0];
      assert.ok(token, "result includes the one-time machine token");
      const id = token.split("_")[1];

      const listing = await (await consoleRequest(ctx)).text();
      assert.ok(!listing.includes(token));
      assert.ok(!listing.includes(label));
      assert.ok(listing.includes("&lt;img src=x onerror=&#39;x&#39;&gt;"));
      const confirm = await consoleRequest(ctx, `/admin/machines/${id}/revoke`);
      assert.equal(confirm.status, 200);
      const confirmHtml = await confirm.text();
      assert.ok(!confirmHtml.includes(label));
      assert.match(confirmHtml, /lose access immediately/);
      assert.equal((await ctx.request("/v1/blobs", { token })).status, 200);
      const revoked = await consoleRequest(
        ctx,
        `/admin/machines/${id}/revoke`,
        { method: "POST", form: {} },
      );
      assert.equal(revoked.status, 303);
      assert.equal(revoked.headers.get("location"), "/admin");
      const machines = (await (await ctx.admin("/v1/admin/machines")).json())
        .machines;
      assert.ok(!machines.some((machine) => machine.id === id));
      await ctx.expectProblem(
        await ctx.request("/v1/blobs", { token }),
        401,
        "UNAUTHORIZED",
      );
    },
  },
);

async function expectConsoleError(response, status, message) {
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(
    response.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  const html = await response.text();
  assert.match(html, /<!doctype html>/);
  assert.match(html, message);
  assert.match(html, /href="\/admin">Back to admin<\/a>/);
  return html;
}

checks.push({
  name: "console: render duplicate, invalid and missing-resource errors as HTML",
  async run(ctx) {
    const name = await ctx.createBlob("console-errors");
    await expectConsoleError(
      await consoleRequest(ctx, "/admin/blobs", {
        method: "POST",
        form: { name },
      }),
      409,
      /already exists/,
    );
    await expectConsoleError(
      await consoleRequest(ctx, "/admin/machines", {
        method: "POST",
        form: { label: "  " },
      }),
      400,
      /Labels are 1-64 characters/,
    );
    const missing = unique("console-missing");
    await expectConsoleError(
      await consoleRequest(ctx, `/admin/blobs/${missing}/delete`, {
        method: "POST",
        form: { confirmation: missing },
      }),
      404,
      /not found/,
    );
    const api = await ctx.admin("/v1/admin/blobs", {
      method: "POST",
      json: { name },
    });
    await ctx.expectProblem(api, 409, "ALREADY_EXISTS");
  },
});

checks.push({
  name: "admin: require Bearer auth and application/json on writes",
  async run(ctx) {
    for (const path of ["/v1/admin/blobs", "/v1/admin/machines"]) {
      const payload = JSON.stringify({
        name: unique("media-type"),
        label: unique("media-machine"),
      });
      await ctx.expectProblem(
        await ctx.request(path, { headers: { Authorization: basicAuth(ctx) } }),
        401,
        "UNAUTHORIZED",
      );
      await ctx.expectProblem(
        await ctx.request(path, {
          method: "POST",
          headers: {
            Authorization: basicAuth(ctx),
            "Content-Type": "text/plain",
            Origin: "https://evil.invalid",
          },
          body: payload,
        }),
        401,
        "UNAUTHORIZED",
      );
      await ctx.expectProblem(
        await ctx.admin(path, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: payload,
        }),
        415,
        "UNSUPPORTED_MEDIA_TYPE",
      );
      await ctx.expectProblem(
        await ctx.admin(path, {
          method: "POST",
          body: payload,
        }),
        415,
        "UNSUPPORTED_MEDIA_TYPE",
      );
    }
    const name = unique("charset");
    assert.equal(
      (
        await ctx.admin("/v1/admin/blobs", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ name }),
        })
      ).status,
      201,
    );
  },
});

checks.push({
  name: "console: accept a UTF-8 admin password on a fresh Worker",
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
      const Authorization = `Basic ${Buffer.from(`any-user:${secret}`, "utf8").toString("base64")}`;
      const response = await fetch(`${origin}/admin`, {
        headers: { Authorization },
      });
      assert.equal(
        response.status,
        200,
        "Unicode Basic password authenticates",
      );
      assert.equal(
        (
          await fetch(`${origin}/v1/admin/blobs`, {
            headers: { Authorization },
          })
        ).status,
        401,
        "Basic remains console-only",
      );
    } finally {
      if (worker.exitCode === null && worker.signalCode === null)
        worker.kill("SIGTERM");
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
});
