// MCP endpoint, driven by the official MCP client over Streamable HTTP in both
// protocol eras: 2026-07-28 (modern) and the 2025-11-25 stateless fallback (legacy).
// Every token is scoped to one blob, so no tool takes a blob argument.

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { assert } from "../lib.mjs";

const ERAS = {
  modern: { version: "2026-07-28", options: { pin: "2026-07-28" } },
  legacy: { version: "2025-11-25", options: "legacy" },
};

const TOOLS = {
  list_entries: { readOnlyHint: true },
  read_entry: { readOnlyHint: true },
  search: { readOnlyHint: true },
  write_entry: { readOnlyHint: false, destructiveHint: false },
  append_entry: { readOnlyHint: false, destructiveHint: false },
  delete_entry: { readOnlyHint: false, destructiveHint: true },
};

/** Creates a blob and a connection to it. */
async function connectedBlob(ctx) {
  const blob = await ctx.createBlob("mcp");
  return { blob, ...(await ctx.connect(blob)) };
}

/** Connects an MCP client with the given token, in the given era. */
async function connect(ctx, era, token) {
  const client = new Client(
    { name: "liteblob-e2e", version: "0.0.0" },
    { versionNegotiation: { mode: ERAS[era].options } },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(`${ctx.url}/mcp`),
    {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    },
  );
  await client.connect(transport);
  assert.equal(client.getProtocolEra(), era);
  assert.equal(client.getNegotiatedProtocolVersion(), ERAS[era].version);
  return client;
}

/** Calls a tool that must succeed and returns its structured result. */
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result)}`);
  assert.deepEqual(
    JSON.parse(result.content[0].text),
    result.structuredContent,
  );
  return result.structuredContent;
}

/** Calls a tool that must fail with a domain error and returns that error. */
async function callError(client, name, args, code) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(
    result.isError,
    true,
    `${name} should fail: ${JSON.stringify(result)}`,
  );
  const error = result.structuredContent?.error;
  assert.equal(error?.code, code, `${name}: ${JSON.stringify(result)}`);
  assert.deepEqual(
    JSON.parse(result.content[0].text),
    result.structuredContent,
  );
  return error;
}

/** A raw MCP POST, for checks on the HTTP layer in front of the protocol. */
function rawPost(ctx, { token, origin } = {}) {
  const headers = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  if (origin) headers.Origin = origin;
  return ctx.request("/mcp", {
    method: "POST",
    token,
    headers,
    json: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "raw", version: "0.0.0" },
      },
    },
  });
}

async function expectUnauthorized(response) {
  assert.equal(response.status, 401, await response.text());
  assert.equal(
    response.headers.get("www-authenticate"),
    'Bearer realm="liteblob"',
  );
}

const perEra = (name, run) =>
  Object.keys(ERAS).map((era) => ({
    name: `${name} (${era})`,
    run: (ctx) => run(ctx, era),
  }));

export const checks = [
  ...perEra(
    "mcp: tools/list returns the six tools, none takes a blob, instructions name the blob",
    async (ctx, era) => {
      const { blob, token } = await connectedBlob(ctx);
      const client = await connect(ctx, era, token);
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name).sort(),
        Object.keys(TOOLS).sort(),
      );
      for (const tool of tools) {
        assert.ok(tool.description, `${tool.name} has a description`);
        assert.doesNotMatch(tool.description, /\bblobs?\b/);
        assert.deepEqual(tool.annotations, {
          ...TOOLS[tool.name],
          openWorldHint: false,
        });
        assert.ok(
          !("blob" in (tool.inputSchema.properties ?? {})),
          `${tool.name} takes no blob`,
        );
        assert.equal(tool.inputSchema.additionalProperties, false);
      }
      const write = tools.find((tool) => tool.name === "write_entry");
      assert.deepEqual(write.inputSchema.required.sort(), [
        "content",
        "expected_version",
        "path",
      ]);
      // Validation runs in the tool, but the advertised schema keeps every constraint.
      const version = write.inputSchema.properties.expected_version;
      assert.equal(version.type, "integer");
      assert.equal(version.minimum, 0);
      assert.ok(version.description);
      const instructions = client.getInstructions() ?? "";
      assert.match(instructions, new RegExp(`'${blob}'`));
      assert.match(instructions, /expected_version/);
      await client.close();
    },
  ),

  ...perEra(
    "mcp: write, read, list, search, append, delete",
    async (ctx, era) => {
      const { blob, token } = await connectedBlob(ctx);
      const client = await connect(ctx, era, token);
      const path = "notes/plan.md";
      const marker = `zebra${Date.now()}`;

      const created = await call(client, "write_entry", {
        path,
        content: `# Plan\n${marker}\n`,
        expected_version: 0,
      });
      assert.equal(created.version, 1);

      const read = await call(client, "read_entry", { path });
      assert.equal(read.content, `# Plan\n${marker}\n`);
      assert.equal(read.version, 1);

      const updated = await call(client, "write_entry", {
        path,
        content: `# Plan v2\n${marker}\n`,
        expected_version: 1,
      });
      assert.equal(updated.version, 2);

      const page = await call(client, "list_entries", { prefix: "notes/" });
      assert.deepEqual(
        page.entries.map((entry) => [entry.path, entry.version]),
        [[path, 2]],
      );
      assert.equal(page.cursor, null);

      const { hits } = await call(client, "search", { query: marker });
      assert.deepEqual(
        hits.map((hit) => [hit.blob, hit.path]),
        [[blob, path]],
      );

      await call(client, "append_entry", { path: "log.md", content: "one\n" });
      const appended = await call(client, "append_entry", {
        path: "log.md",
        content: "two\n",
      });
      assert.equal(appended.version, 2);
      const log = await call(client, "read_entry", { path: "log.md" });
      assert.equal(log.content, "one\ntwo\n");

      await call(client, "delete_entry", { path, expected_version: 2 });
      await call(client, "delete_entry", { path: "log.md" });
      await callError(client, "read_entry", { path }, "NOT_FOUND");
      const none = await call(client, "list_entries", { prefix: "zzz/" });
      assert.deepEqual(none.entries, []);
      assert.match(none.note, /^No entries in '.+' start with 'zzz\/'\.$/);
      const empty = await call(client, "list_entries", {});
      assert.deepEqual(empty.entries, []);
      assert.match(empty.note, /^The blob '.+' is empty\. Use write_entry/);
      await client.close();
    },
  ),

  {
    name: "mcp: parity with HTTP on the token's blob",
    async run(ctx) {
      const { blob, token } = await connectedBlob(ctx);
      const client = await connect(ctx, "modern", token);
      const entry = (path) =>
        `/v1/blobs/${blob}/entries/${path.split("/").map(encodeURIComponent).join("/")}`;

      // Written over MCP, read over HTTP.
      await call(client, "write_entry", {
        path: "a/from-mcp.md",
        content: "hello from mcp\n",
        expected_version: 0,
      });
      const viaHttp = await ctx.request(entry("a/from-mcp.md"), { token });
      assert.equal(viaHttp.status, 200);
      assert.equal(await viaHttp.text(), "hello from mcp\n");
      assert.equal(viaHttp.headers.get("etag"), '"1"');

      // Written over HTTP, read over MCP.
      const put = await ctx.request(entry("a/from-http.md"), {
        method: "PUT",
        token,
        headers: { "If-None-Match": "*", "Content-Type": "text/plain" },
        body: "hello from http\n",
      });
      assert.equal(put.status, 201, await put.text());
      const viaMcp = await call(client, "read_entry", {
        path: "a/from-http.md",
      });
      assert.equal(viaMcp.content, "hello from http\n");
      assert.equal(viaMcp.version, 1);

      // Same listing and the same search hits on both surfaces.
      const listHttp = await ctx.request(
        `/v1/blobs/${blob}/entries?prefix=a/`,
        { token },
      );
      assert.equal(listHttp.status, 200);
      assert.deepEqual(
        await call(client, "list_entries", { prefix: "a/" }),
        await listHttp.json(),
      );
      const { hits } = await call(client, "search", { query: "hello" });
      assert.equal(hits.length, 2);
      for (const path of [`/v1/blobs/${blob}/search`, "/v1/search"]) {
        const searchHttp = await ctx.request(`${path}?q=hello`, { token });
        assert.equal(searchHttp.status, 200);
        assert.deepEqual({ hits }, await searchHttp.json());
      }
      await client.close();
    },
  },

  ...perEra("mcp: a token sees only its own blob", async (ctx, era) => {
    const a = await connectedBlob(ctx);
    const b = await connectedBlob(ctx);
    const marker = `okapi${Date.now()}`;
    const clientB = await connect(ctx, era, b.token);
    await call(clientB, "write_entry", {
      path: "secret/b.md",
      content: `only in b ${marker}`,
      expected_version: 0,
    });
    await clientB.close();

    const clientA = await connect(ctx, era, a.token);
    assert.deepEqual(
      (await call(clientA, "search", { query: marker })).hits,
      [],
    );
    assert.deepEqual((await call(clientA, "list_entries", {})).entries, []);
    await callError(
      clientA,
      "read_entry",
      { path: "secret/b.md" },
      "NOT_FOUND",
    );
    // A stale habit of naming the blob is rejected, never redirected.
    const error = await callError(
      clientA,
      "read_entry",
      { blob: b.blob, path: "secret/b.md" },
      "INVALID",
    );
    assert.match(error.message, /blob/);
    // A's writes land in A only.
    await call(clientA, "write_entry", {
      path: "secret/b.md",
      content: "a's own entry",
      expected_version: 0,
    });
    await clientA.close();
    const fromB = await ctx.request(`/v1/blobs/${b.blob}/entries/secret/b.md`, {
      token: b.token,
    });
    assert.equal(await fromB.text(), `only in b ${marker}`);
  }),

  ...perEra(
    "mcp: CONFLICT is a tool error with current_version",
    async (ctx, era) => {
      const { token } = await connectedBlob(ctx);
      const client = await connect(ctx, era, token);
      const args = { path: "state.json", content: "{}" };
      await call(client, "write_entry", { ...args, expected_version: 0 });
      await call(client, "write_entry", { ...args, expected_version: 1 });

      const stale = await callError(
        client,
        "write_entry",
        { ...args, expected_version: 1 },
        "CONFLICT",
      );
      assert.equal(stale.current_version, 2);
      const exists = await callError(
        client,
        "write_entry",
        { ...args, expected_version: 0 },
        "CONFLICT",
      );
      assert.equal(exists.current_version, 2);
      const deleteStale = await callError(
        client,
        "delete_entry",
        { path: "state.json", expected_version: 1 },
        "CONFLICT",
      );
      assert.equal(deleteStale.current_version, 2);
      await client.close();
    },
  ),

  ...perEra(
    "mcp: schema violations are INVALID tool errors, unknown tools are protocol errors",
    async (ctx, era) => {
      const { token } = await connectedBlob(ctx);
      const client = await connect(ctx, era, token);
      const write = { path: "a.md", content: "x" };
      for (const [name, args, field] of [
        ["write_entry", { ...write, expected_version: -1 }, "expected_version"],
        [
          "write_entry",
          { ...write, expected_version: 1.5 },
          "expected_version",
        ],
        [
          "write_entry",
          { ...write, expected_version: "0" },
          "expected_version",
        ],
        ["write_entry", { path: "a.md", expected_version: 0 }, "content"],
        ["write_entry", { ...write, expected_version: 0, blob: "x" }, "blob"],
        [
          "delete_entry",
          { path: "a.md", expected_version: -1 },
          "expected_version",
        ],
        ["read_entry", {}, "path"],
        ["read_entry", { path: "../etc" }, "Paths"],
        ["list_entries", { limit: 0 }, "limit"],
        ["search", { query: "x", limit: 51 }, "limit"],
      ]) {
        const error = await callError(client, name, args, "INVALID");
        assert.match(error.message, new RegExp(field), JSON.stringify(error));
      }
      assert.deepEqual((await call(client, "list_entries", {})).entries, []);
      await assert.rejects(
        client.callTool({ name: "no_such_tool", arguments: {} }),
      );
      await assert.rejects(
        client.callTool({ name: "list_blobs", arguments: {} }),
      );
      await client.close();
    },
  ),

  {
    name: "mcp: missing, malformed, unknown, revoked and admin tokens get HTTP 401",
    async run(ctx) {
      const { id, token } = await connectedBlob(ctx);
      assert.equal((await rawPost(ctx, { token })).status, 200);

      await expectUnauthorized(await rawPost(ctx));
      await expectUnauthorized(await rawPost(ctx, { token: "lb_nope" }));
      await expectUnauthorized(
        await rawPost(ctx, { token: `lb_${"0".repeat(16)}_${"A".repeat(43)}` }),
      );
      await expectUnauthorized(await rawPost(ctx, { token: ctx.adminSecret }));

      const revoke = await ctx.admin(`/v1/admin/connections/${id}`, {
        method: "DELETE",
      });
      assert.equal(revoke.status, 204, await revoke.text());
      await expectUnauthorized(await rawPost(ctx, { token }));

      // The official client surfaces the 401 as a connect failure.
      await assert.rejects(connect(ctx, "modern", token));
      await assert.rejects(connect(ctx, "legacy", token));
    },
  },

  {
    name: "mcp: deleting the blob makes its tokens 401",
    async run(ctx) {
      const { blob, token } = await connectedBlob(ctx);
      const client = await connect(ctx, "modern", token);
      await call(client, "write_entry", {
        path: "doomed.md",
        content: "x",
        expected_version: 0,
      });
      await client.close();
      const removed = await ctx.admin(`/v1/admin/blobs/${blob}`, {
        method: "DELETE",
      });
      assert.equal(removed.status, 204, await removed.text());
      await expectUnauthorized(await rawPost(ctx, { token }));
      await assert.rejects(connect(ctx, "legacy", token));
      // Re-creating the name does not revive the old token.
      await ctx.admin("/v1/admin/blobs", {
        method: "POST",
        json: { name: blob },
      });
      await expectUnauthorized(await rawPost(ctx, { token }));
    },
  },

  {
    name: "mcp: a foreign Origin gets 403, the Worker's own origin is allowed",
    async run(ctx) {
      const { token } = await connectedBlob(ctx);
      const foreign = await rawPost(ctx, {
        token,
        origin: "https://evil.example",
      });
      assert.equal(foreign.status, 403, await foreign.text());
      const opaque = await rawPost(ctx, { token, origin: "null" });
      assert.equal(opaque.status, 403, await opaque.text());
      // Checked before auth, so a cross-site request learns nothing about tokens.
      assert.equal(
        (await rawPost(ctx, { origin: "https://evil.example" })).status,
        403,
      );
      const own = await rawPost(ctx, { token, origin: ctx.url });
      assert.equal(own.status, 200, await own.text());
      // Origin is checked before method dispatch, so other methods get 403 too.
      for (const method of ["GET", "DELETE", "OPTIONS"]) {
        const response = await ctx.request("/mcp", {
          method,
          token,
          headers: { Origin: "https://evil.example" },
        });
        assert.equal(
          response.status,
          403,
          `${method}: ${await response.text()}`,
        );
      }
    },
  },

  {
    name: "mcp: GET, DELETE and OPTIONS get 405",
    async run(ctx) {
      const { token } = await connectedBlob(ctx);
      for (const method of ["GET", "DELETE", "OPTIONS"]) {
        const response = await ctx.request("/mcp", { method, token });
        assert.equal(
          response.status,
          405,
          `${method}: ${await response.text()}`,
        );
        assert.equal(response.headers.get("allow"), "POST");
      }
    },
  },
];
