import { assert, unique } from "../lib.mjs";

async function machineRoutesReady(ctx) {
  const response = await ctx.request("/v1/blobs");
  if (response.status !== 404) return true;
  const body = await response.json();
  assert.equal(body.detail, "No such route");
  console.log(
    "     pending worker A: machine routes, blob stats and destruction",
  );
  return false;
}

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
      if (await machineRoutesReady(ctx)) {
        await ctx.expectProblem(
          await ctx.request("/v1/blobs", { token: ctx.adminSecret }),
          401,
          "UNAUTHORIZED",
        );
      }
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
      if (!(await machineRoutesReady(ctx))) return;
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
      const ready = await machineRoutesReady(ctx);
      if (ready) {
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
      }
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
      if (ready)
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
      if (!(await machineRoutesReady(ctx))) return;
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
