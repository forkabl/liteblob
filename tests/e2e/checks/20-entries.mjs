import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { assert, context, unique } from "../lib.mjs";

const MAX_BYTES = 1024 * 1024;
const entryUrl = (blob, path) => `/v1/blobs/${blob}/entries/${path}`;

function rawRequest(ctx, path, token, method = "PUT", body = "content") {
  const target = new URL(ctx.url);
  const transport = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const pending = transport.request(
      target,
      {
        path,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": "*",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: response.statusCode,
              headers: Object.fromEntries(
                Object.entries(response.headers)
                  .filter(([, value]) => value !== undefined)
                  .map(([name, value]) => [
                    name,
                    Array.isArray(value) ? value.join(", ") : value,
                  ]),
              ),
            }),
          ),
        );
      },
    );
    pending.on("error", reject);
    pending.setTimeout(10000, () =>
      pending.destroy(new Error("Raw request timed out")),
    );
    pending.end(body);
  });
}

async function localBlobStorage(ctx, blob) {
  if (process.env.LITEBLOB_URL) {
    console.log(
      "SKIP storage fault injection: requires local Wrangler Explorer",
    );
    return null;
  }
  const base = "/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces";
  const { result: namespaces } = await expectJson(await ctx.request(base));
  const account = namespaces.find((item) => item.class === "Account");
  const store = namespaces.find((item) => item.class === "BlobStore");
  assert.ok(account && store, "Local Explorer exposes both SQLite namespaces");
  async function query(namespace, name, sql, params = []) {
    const result = await expectJson(
      await ctx.request(`${base}/${namespace.id}/query`, {
        method: "POST",
        json: { durable_object_name: name, queries: [{ sql, params }] },
      }),
    );
    assert.equal(result.success, true);
    const { columns, rows } = result.result[0];
    return rows.map((row) =>
      Object.fromEntries(columns.map((column, index) => [column, row[index]])),
    );
  }
  const accountQuery = (sql, params) => query(account, "account", sql, params);
  const [record] = await accountQuery(
    "SELECT name, uid, created_at FROM blobs WHERE name = ?",
    [blob],
  );
  assert.ok(record);
  return {
    record,
    accountQuery,
    query: (sql, params) => query(store, record.uid, sql, params),
  };
}

async function directWorker() {
  // Reuse Wrangler's pinned bundler and runtime without adding test dependencies.
  const requireWrangler = createRequire(import.meta.resolve("wrangler"));
  const { build } = requireWrangler("esbuild");
  const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
  const config = JSON.parse(
    await readFile(new URL("../../../wrangler.jsonc", import.meta.url), "utf8"),
  );
  const bundle = await build({
    entryPoints: [new URL("../../../src/index.ts", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    target: "esnext",
  });
  const adminSecret = crypto.randomUUID();
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      name: unique("direct-e2e"),
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags ?? [],
      modules: [
        {
          type: "ESModule",
          path: "direct-e2e.mjs",
          contents: bundle.outputFiles[0].text,
        },
      ],
      bindings: { ADMIN_SECRET: adminSecret },
      durableObjects: {
        ACCOUNT: { className: "Account", useSQLite: true },
        BLOBS: { className: "BlobStore", useSQLite: true },
      },
      unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
      unsafeRegisterWorker: false,
      cf: false,
    }),
  );
  const url = await runtime.unsafeGetDirectURL();
  return {
    ctx: context({ url: url.origin, adminSecret }),
    stop: () => runtime.dispose(),
  };
}

async function setup(ctx) {
  const blob = await ctx.createBlob("entries");
  const connection = await ctx.connect(blob);
  const request = (path, options = {}) =>
    ctx.request(path, { ...options, token: connection.token });
  const write = (path, body, version = 0) =>
    request(entryUrl(blob, path), {
      method: "PUT",
      body,
      headers:
        version === 0
          ? { "If-None-Match": "*" }
          : { "If-Match": `"${version}"` },
    });
  return { blob, connection, request, write };
}

async function expectJson(response, status = 200) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text);
}

async function search(request, path, query) {
  const result = await expectJson(
    await request(`${path}?q=${encodeURIComponent(query)}`),
  );
  return result.hits;
}

export const checks = [
  {
    name: "entries: create, read, replace and delete with HTTP validators",
    async run(ctx) {
      const { blob, connection, request, write } = await setup(ctx);
      const path = "notes/plan.md";
      const url = entryUrl(blob, path);
      const created = await write(path, "first plan");
      assert.equal(created.headers.get("etag"), '"1"');
      assert.equal(created.headers.get("location"), url);
      const entry = await expectJson(created, 201);
      assert.deepEqual(entry, {
        path,
        version: 1,
        size: 10,
        updated_by: connection.id,
        updated_at: entry.updated_at,
      });
      assert.ok(Number.isFinite(Date.parse(entry.updated_at)));
      const read = await request(entryUrl(blob, "notes%2Fplan%2Emd"));
      assert.equal(read.status, 200);
      assert.equal(
        read.headers.get("content-type"),
        "text/plain; charset=utf-8",
      );
      assert.equal(read.headers.get("etag"), '"1"');
      assert.equal(
        read.headers.get("cache-control"),
        "private, no-cache, no-transform",
      );
      assert.equal(
        read.headers.get("last-modified"),
        new Date(entry.updated_at).toUTCString(),
      );
      assert.equal(await read.text(), "first plan");
      for (const header of ['"1"', '"9", W/"1"', "*"]) {
        const cached = await request(url, {
          headers: { "If-None-Match": header },
        });
        assert.equal(cached.status, 304);
        assert.equal(cached.headers.get("etag"), '"1"');
        assert.equal(
          cached.headers.get("cache-control"),
          "private, no-cache, no-transform",
        );
        assert.equal(await cached.text(), "");
      }
      assert.equal(
        (await request(url, { headers: { "If-None-Match": '"9"' } })).status,
        200,
      );
      const replaced = await write(path, "new plan", 1);
      assert.equal(replaced.headers.get("etag"), '"2"');
      assert.equal((await expectJson(replaced)).version, 2);
      assert.equal(await (await request(url)).text(), "new plan");
      const conflict = await ctx.expectProblem(
        await request(url, {
          method: "DELETE",
          headers: { "If-Match": '"1"' },
        }),
        412,
        "CONFLICT",
      );
      assert.equal(conflict.current_version, 2);
      const removed = await request(url, {
        method: "DELETE",
        headers: { "If-Match": '"2"' },
      });
      assert.equal(removed.status, 204);
      assert.equal(await removed.text(), "");
      await ctx.expectProblem(await request(url), 404, "NOT_FOUND");
      await ctx.expectProblem(
        await request(url, { method: "DELETE" }),
        404,
        "NOT_FOUND",
      );
    },
  },
  {
    name: "entries: versions never repeat after deletion and recreation",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      const url = entryUrl(blob, "plan.md");
      await expectJson(await write("plan.md", "originalsearchterm"), 201);
      const staleTag = (await request(url)).headers.get("etag");
      assert.equal((await request(url, { method: "DELETE" })).status, 204);
      await ctx.expectProblem(await request(url), 404, "NOT_FOUND");
      const staleMissing = await ctx.expectProblem(
        await write("plan.md", "stale while deleted", 1),
        412,
        "CONFLICT",
      );
      assert.equal(staleMissing.current_version, 0);
      assert.deepEqual(
        await expectJson(await request(`/v1/blobs/${blob}/entries`)),
        { entries: [], cursor: null },
      );
      assert.deepEqual(
        await search(request, `/v1/blobs/${blob}/search`, "originalsearchterm"),
        [],
      );
      assert.equal(
        await (await request(`/v1/blobs/${blob}/export`)).text(),
        "",
      );
      const stats = (
        await expectJson(await ctx.admin("/v1/admin/blobs"))
      ).blobs.find((item) => item.name === blob);
      assert.equal(stats.entries, 0);
      assert.equal(stats.bytes, 0);
      const recreated = await expectJson(
        await write("plan.md", "new owner content"),
        201,
      );
      assert.equal(recreated.version, 3);
      for (const method of ["PUT", "DELETE"]) {
        const conflict = await ctx.expectProblem(
          await request(url, {
            method,
            headers: { "If-Match": staleTag },
            ...(method === "PUT" ? { body: "stale overwrite" } : {}),
          }),
          412,
          "CONFLICT",
        );
        assert.equal(conflict.current_version, 3);
      }
      assert.equal(await (await request(url)).text(), "new owner content");
      assert.equal((await request(url, { method: "DELETE" })).status, 204);
      const appended = await expectJson(
        await request(url, { method: "POST", body: "recreated by append" }),
      );
      assert.equal(appended.version, 5);
      assert.equal(await (await request(url)).text(), "recreated by append");
    },
  },
  {
    name: "entries: required and conflicting write preconditions",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      const url = entryUrl(blob, "preconditions.txt");
      await ctx.expectProblem(
        await request(url, { method: "PUT", body: "missing precondition" }),
        428,
        "PRECONDITION_REQUIRED",
      );
      const missing = await ctx.expectProblem(
        await write("preconditions.txt", "missing entry", 8),
        412,
        "CONFLICT",
      );
      assert.equal(missing.current_version, 0);
      await expectJson(await write("preconditions.txt", "original"), 201);
      for (const version of [0, 9]) {
        const conflict = await ctx.expectProblem(
          await write("preconditions.txt", "lost write", version),
          412,
          "CONFLICT",
        );
        assert.equal(conflict.current_version, 1);
      }
      for (const headers of [
        { "If-Match": "1" },
        { "If-Match": 'W/"1"' },
        { "If-Match": '"9007199254740992"' },
        { "If-Match": '"1"', "If-None-Match": "*" },
        { "If-None-Match": '"1"' },
      ]) {
        await ctx.expectProblem(
          await request(url, {
            method: "PUT",
            body: "bad precondition",
            headers,
          }),
          400,
          "INVALID",
        );
      }
      assert.equal(await (await request(url)).text(), "original");
      assert.equal((await request(url, { method: "DELETE" })).status, 204);
    },
  },
  {
    name: "entries: append creates entries and preserves exact UTF-8 text",
    async run(ctx) {
      const { blob, connection, request } = await setup(ctx);
      const url = entryUrl(blob, "progress/log.txt");
      const first = await request(url, { method: "POST", body: "\uFEFFhéllo" });
      assert.equal(first.headers.get("etag"), '"1"');
      const created = await expectJson(first);
      assert.equal(created.size, Buffer.byteLength("\uFEFFhéllo"));
      assert.equal(created.updated_by, connection.id);
      const second = await request(url, { method: "POST", body: "世界\n" });
      assert.equal(second.headers.get("etag"), '"2"');
      const updated = await expectJson(second);
      assert.equal(updated.size, Buffer.byteLength("\uFEFFhéllo世界\n"));
      const bytes = await (await request(url)).arrayBuffer();
      assert.equal(Buffer.from(bytes).toString("utf8"), "\uFEFFhéllo世界\n");
      const empty = await request(entryUrl(blob, "empty.txt"), {
        method: "POST",
        body: "",
      });
      assert.equal((await expectJson(empty)).size, 0);
    },
  },
  {
    name: "entries: ordered pagination, literal prefixes and opaque cursors",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      const longPrefix = `${"x".repeat(70)}_/`;
      const paths = [
        "notes",
        "notes/c.txt",
        "notes/a.txt",
        "notes/b.txt",
        "note_x.txt",
        "noteax.txt",
        `${longPrefix}one.txt`,
        `${longPrefix}two.txt`,
      ];
      await Promise.all(
        paths.map(async (path) => expectJson(await write(path, path), 201)),
      );
      const listed = [];
      let cursor;
      do {
        const params = new URLSearchParams({ limit: "2" });
        if (cursor) params.set("cursor", cursor);
        const page = await expectJson(
          await request(`/v1/blobs/${blob}/entries?${params}`),
        );
        assert.ok(page.entries.length <= 2);
        assert.ok(page.entries.every((entry) => !("content" in entry)));
        listed.push(...page.entries.map((entry) => entry.path));
        assert.notEqual(page.cursor, cursor);
        cursor = page.cursor;
      } while (cursor !== null);
      assert.deepEqual(listed, [...paths].sort());
      for (const prefix of [
        "notes",
        "notes/",
        "note_",
        "note_x.txt",
        longPrefix,
      ]) {
        const params = new URLSearchParams({ prefix, limit: "1" });
        const found = [];
        let more;
        do {
          const page = await expectJson(
            await request(`/v1/blobs/${blob}/entries?${params}`),
          );
          found.push(...page.entries.map((entry) => entry.path));
          more = page.cursor !== null;
          if (more) params.set("cursor", page.cursor);
        } while (more);
        assert.deepEqual(
          found,
          paths.filter((path) => path.startsWith(prefix)).sort(),
        );
      }
      const empty = await expectJson(
        await request(`/v1/blobs/${blob}/entries?prefix=absent/`),
      );
      assert.deepEqual(empty, { entries: [], cursor: null });
      await ctx.expectProblem(
        await request(`/v1/blobs/${blob}/entries?cursor=%%%`),
        400,
        "INVALID",
      );
      const blobs = await expectJson(await request("/v1/blobs"));
      const record = blobs.blobs.find((item) => item.name === blob);
      assert.deepEqual(Object.keys(record).sort(), ["created_at", "name"]);
    },
  },
  {
    name: "entries: pagination rejects cursors that do not decode to valid paths",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      await expectJson(await write("cursor.txt", "content"), 201);
      for (const cursor of [
        "%%%",
        "",
        btoa("../invalid"),
        btoa("a".repeat(513)),
        btoa("a b"),
      ]) {
        const query = new URLSearchParams({ cursor });
        await ctx.expectProblem(
          await request(`/v1/blobs/${blob}/entries?${query}`),
          400,
          "INVALID",
        );
      }
    },
  },
  {
    name: "entries: FTS uses stable explicit entry IDs",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      await expectJson(await write("first.txt", "firstuniqueterm"), 201);
      await expectJson(await write("second.txt", "seconduniqueterm"), 201);
      await expectJson(await write("third.txt", "thirduniqueterm"), 201);
      const storage = await localBlobStorage(ctx, blob);
      if (!storage) return;
      const before = await storage.query(
        "SELECT id, path FROM entries ORDER BY path",
      );
      const schema = await storage.query("PRAGMA table_info(entries)");
      assert.ok(
        schema.some(
          (column) =>
            column.name === "id" &&
            column.type === "INTEGER" &&
            column.pk === 1,
        ),
      );
      assert.equal(
        (await request(entryUrl(blob, "first.txt"), { method: "DELETE" }))
          .status,
        204,
      );
      await storage.query("DELETE FROM entries WHERE deleted = 1");
      assert.deepEqual(
        await storage.query("SELECT id, path FROM entries ORDER BY path"),
        before.filter((row) => row.path !== "first.txt"),
      );
      assert.equal(
        (
          await search(request, `/v1/blobs/${blob}/search`, "seconduniqueterm")
        )[0].path,
        "second.txt",
      );
      assert.equal(
        (
          await search(request, `/v1/blobs/${blob}/search`, "thirduniqueterm")
        )[0].path,
        "third.txt",
      );
      assert.deepEqual(
        await search(request, `/v1/blobs/${blob}/search`, "firstuniqueterm"),
        [],
      );
    },
  },
  {
    name: "entries: full-text search, hostile queries and index updates",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      const url = `/v1/blobs/${blob}/search`;
      await expectJson(
        await write(
          "notes/deploy-plan.md",
          "deploy the release plan foo-bar AND café",
        ),
        201,
      );
      await expectJson(await write("other.txt", "deploy unrelated"), 201);
      const hits = await search(request, url, "deploy plan");
      assert.equal(hits.length, 1);
      assert.equal(hits[0].path, "notes/deploy-plan.md");
      assert.equal(hits[0].blob, blob);
      assert.equal(hits[0].version, 1);
      assert.equal(typeof hits[0].rank, "number");
      assert.match(hits[0].snippet, /\[.*\]/);
      assert.equal((await search(request, url, "foo-bar")).length, 1);
      assert.equal((await search(request, url, "cafe")).length, 1);
      for (const hostile of [
        '"',
        "-",
        "*",
        "AND",
        "(",
        'foo"bar',
        "NEAR(a b)",
        "\0",
      ]) {
        const response = await request(
          `${url}?q=${encodeURIComponent(hostile)}`,
        );
        assert.ok(
          [200, 400].includes(response.status),
          `hostile query returned ${response.status}`,
        );
        if (response.status === 400)
          await ctx.expectProblem(response, 400, "INVALID");
        else assert.ok(Array.isArray((await response.json()).hits));
      }
      await ctx.expectProblem(await request(`${url}?q=`), 400, "INVALID");
      await expectJson(
        await write("notes/deploy-plan.md", "replacementword", 1),
      );
      assert.equal((await search(request, url, "foo-bar")).length, 0);
      assert.equal(
        (await search(request, url, "replacementword"))[0].version,
        2,
      );
      await expectJson(
        await request(entryUrl(blob, "notes/deploy-plan.md"), {
          method: "POST",
          body: " appendedword",
        }),
      );
      assert.equal((await search(request, url, "appendedword"))[0].version, 3);
      assert.equal((await search(request, url, "deploy plan")).length, 1);
      assert.equal(
        (
          await request(entryUrl(blob, "notes/deploy-plan.md"), {
            method: "DELETE",
          })
        ).status,
        204,
      );
      assert.equal((await search(request, url, "replacementword")).length, 0);
      assert.equal((await search(request, url, "deploy plan")).length, 0);
    },
  },
  {
    name: "entries: blob listing and search cover only the connection's blob",
    async run(ctx) {
      const first = await setup(ctx);
      const second = await setup(ctx);
      const term = unique("scopedsearch").replaceAll("-", "");
      await expectJson(await first.write("first.txt", term), 201);
      await expectJson(await first.write("another.txt", term), 201);
      await expectJson(await second.write("second.txt", term), 201);
      for (const own of [first, second]) {
        const result = await expectJson(await own.request("/v1/blobs"));
        assert.equal(result.blobs.length, 1);
        assert.deepEqual(Object.keys(result.blobs[0]).sort(), [
          "created_at",
          "name",
        ]);
        assert.equal(result.blobs[0].name, own.blob);
        assert.ok(Number.isFinite(Date.parse(result.blobs[0].created_at)));
        const hits = await search(own.request, "/v1/search", term);
        const expectedPaths =
          own === first ? ["another.txt", "first.txt"] : ["second.txt"];
        assert.deepEqual(hits.map((hit) => hit.path).sort(), expectedPaths);
        assert.ok(hits.every((hit) => hit.blob === own.blob));
        assert.deepEqual(
          hits,
          await search(own.request, `/v1/blobs/${own.blob}/search`, term),
        );
      }
      for (const path of ["/v1/search", `/v1/blobs/${first.blob}/search`]) {
        const limited = await expectJson(
          await first.request(`${path}?q=${term}&limit=1`),
        );
        assert.equal(limited.hits.length, 1);
        assert.equal(limited.hits[0].blob, first.blob);
      }
      for (const query of ['"', "-", "*", "AND", "("]) {
        assert.ok(
          Array.isArray(await search(first.request, "/v1/search", query)),
        );
      }
    },
  },
  {
    name: "entries: connections cannot access another existing blob on any route",
    async run(ctx) {
      const first = await setup(ctx);
      const second = await setup(ctx);
      const content = unique("protectedcontent");
      await expectJson(await second.write("protected.txt", content), 201);
      const listUrl = `/v1/blobs/${second.blob}/entries`;
      const before = await expectJson(await second.request(listUrl));
      const read = await second.request(entryUrl(second.blob, "protected.txt"));
      assert.equal(read.status, 200);
      assert.equal(await read.text(), content);
      for (const [path, options] of [
        [listUrl, {}],
        [entryUrl(second.blob, "protected.txt"), {}],
        [
          entryUrl(second.blob, "created.txt"),
          {
            method: "PUT",
            body: "forbidden create",
            headers: { "If-None-Match": "*" },
          },
        ],
        [
          entryUrl(second.blob, "protected.txt"),
          {
            method: "PUT",
            body: "forbidden overwrite",
            headers: { "If-Match": '"1"' },
          },
        ],
        [
          entryUrl(second.blob, "protected.txt"),
          { method: "POST", body: "forbidden append" },
        ],
        [
          entryUrl(second.blob, "protected.txt"),
          { method: "DELETE", headers: { "If-Match": '"1"' } },
        ],
        [
          `/v1/blobs/${second.blob}/search?q=${encodeURIComponent(content)}`,
          {},
        ],
        [`/v1/blobs/${second.blob}/export`, {}],
      ]) {
        await ctx.expectProblem(
          await first.request(path, options),
          404,
          "NOT_FOUND",
        );
      }
      assert.deepEqual(await expectJson(await second.request(listUrl)), before);
      const unchanged = await second.request(
        entryUrl(second.blob, "protected.txt"),
      );
      assert.equal(unchanged.status, 200);
      assert.equal(unchanged.headers.get("etag"), '"1"');
      assert.equal(await unchanged.text(), content);
      await ctx.expectProblem(
        await second.request(entryUrl(second.blob, "created.txt")),
        404,
        "NOT_FOUND",
      );
      assert.deepEqual(await search(first.request, "/v1/search", content), []);
      const exported = await second.request(`/v1/blobs/${second.blob}/export`);
      assert.equal(exported.status, 200);
      const entries = (await exported.text())
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(entries.length, 1);
      assert.equal(entries[0].path, "protected.txt");
      assert.equal(entries[0].content, content);
      assert.equal(entries[0].version, 1);
    },
  },
  {
    name: "entries: deleting a blob revokes its connections and preserves other connections",
    async run(ctx) {
      const first = await setup(ctx);
      const second = await setup(ctx);
      const additional = await ctx.connect(first.blob);
      await expectJson(await first.write("old.txt", "first blob content"), 201);
      await expectJson(
        await second.write("keep.txt", "second blob content"),
        201,
      );
      assert.equal(
        (await ctx.admin(`/v1/admin/blobs/${first.blob}`, { method: "DELETE" }))
          .status,
        204,
      );
      for (const connection of [first.connection, additional]) {
        for (const path of [
          "/v1/blobs",
          "/v1/search?q=content",
          entryUrl(first.blob, "old.txt"),
          entryUrl(second.blob, "keep.txt"),
        ]) {
          await ctx.expectProblem(
            await ctx.request(path, { token: connection.token }),
            401,
            "UNAUTHORIZED",
          );
        }
      }
      assert.equal(
        await (await second.request(entryUrl(second.blob, "keep.txt"))).text(),
        "second blob content",
      );
      assert.deepEqual(
        (await expectJson(await second.request("/v1/blobs"))).blobs.map(
          (record) => record.name,
        ),
        [second.blob],
      );
      assert.equal(
        (await expectJson(await second.write("keep.txt", "still writable", 1)))
          .version,
        2,
      );
      const listed = await expectJson(await ctx.admin("/v1/admin/connections"));
      assert.ok(
        listed.connections.some(
          (connection) => connection.id === second.connection.id,
        ),
      );
      assert.ok(
        !listed.connections.some((connection) =>
          [first.connection.id, additional.id].includes(connection.id),
        ),
      );
    },
  },
  {
    name: "entries: streamed NDJSON export spans pages and preserves content",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      const url = `/v1/blobs/${blob}/export`;
      const empty = await request(url);
      assert.equal(empty.status, 200);
      assert.equal(await empty.text(), "");
      const paths = Array.from(
        { length: 105 },
        (_, i) => `export/${String(i).padStart(3, "0")}.txt`,
      );
      await Promise.all(
        paths.map(async (path) =>
          expectJson(await write(path, `line one\n${path}\n"世界"`), 201),
        ),
      );
      const response = await request(url);
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("content-type"),
        "application/x-ndjson",
      );
      assert.equal(
        response.headers.get("content-disposition"),
        `attachment; filename="${blob}.ndjson"`,
      );
      const text = await response.text();
      assert.ok(text.endsWith("\n"));
      const entries = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        entries.map((entry) => entry.path),
        paths,
      );
      for (const entry of entries) {
        assert.equal(entry.content, `line one\n${entry.path}\n"世界"`);
        assert.equal(entry.size, Buffer.byteLength(entry.content));
        assert.equal(entry.version, 1);
      }
    },
  },
  {
    name: "entries: export large blobs without exceeding RPC message limits",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      const body = "x".repeat(MAX_BYTES);
      const paths = Array.from(
        { length: 33 },
        (_, index) => `large/${index}.txt`,
      );
      for (const path of paths) await expectJson(await write(path, body), 201);
      const response = await request(`/v1/blobs/${blob}/export`);
      assert.equal(response.status, 200);
      const decoder = new TextDecoder();
      const found = [];
      let pending = "";
      for await (const chunk of response.body) {
        pending += decoder.decode(chunk, { stream: true });
        let newline = pending.indexOf("\n");
        while (newline !== -1) {
          const entry = JSON.parse(pending.slice(0, newline));
          assert.equal(entry.content, body);
          assert.equal(entry.size, MAX_BYTES);
          found.push(entry.path);
          pending = pending.slice(newline + 1);
          newline = pending.indexOf("\n");
        }
      }
      assert.equal(pending + decoder.decode(), "");
      assert.deepEqual(found, [...paths].sort());
    },
  },
  {
    name: "entries: simultaneous replacements allow exactly one writer",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      await expectJson(await write("race.txt", "original"), 201);
      const responses = await Promise.all([
        write("race.txt", "writer a", 1),
        write("race.txt", "writer b", 1),
      ]);
      assert.deepEqual(
        responses.map((response) => response.status).sort(),
        [200, 412],
      );
      const failed = responses.find((response) => response.status === 412);
      assert.equal(
        (await ctx.expectProblem(failed, 412, "CONFLICT")).current_version,
        2,
      );
      const winner = await expectJson(
        responses.find((response) => response.status === 200),
      );
      assert.equal(winner.version, 2);
      const read = await request(entryUrl(blob, "race.txt"));
      assert.equal(read.headers.get("etag"), '"2"');
      assert.ok(["writer a", "writer b"].includes(await read.text()));
    },
  },
  {
    name: "entries: fifty simultaneous appends retain every line",
    async run(ctx) {
      const { blob, request } = await setup(ctx);
      const url = entryUrl(blob, "concurrent/log.txt");
      const lines = Array.from({ length: 50 }, (_, i) => `line-${i}\n`);
      const results = await Promise.all(
        lines.map(async (line) =>
          expectJson(await request(url, { method: "POST", body: line })),
        ),
      );
      assert.deepEqual(
        results.map((entry) => entry.version).sort((a, b) => a - b),
        Array.from({ length: 50 }, (_, i) => i + 1),
      );
      const read = await request(url);
      assert.equal(read.headers.get("etag"), '"50"');
      assert.deepEqual(
        (await read.text()).trimEnd().split("\n").sort(),
        lines.map((line) => line.trimEnd()).sort(),
      );
    },
  },
  {
    name: "entries: byte limits reject oversized writes and append results atomically",
    async run(ctx) {
      const { blob, connection, request, write } = await setup(ctx);
      await ctx.expectProblem(
        await write("large.txt", "a".repeat(MAX_BYTES + 1)),
        413,
        "TOO_LARGE",
      );
      await ctx.expectProblem(
        await request(entryUrl(blob, "large.txt")),
        404,
        "NOT_FOUND",
      );
      const body = "é".repeat(MAX_BYTES / 2);
      assert.equal(
        (await expectJson(await write("large.txt", body), 201)).size,
        MAX_BYTES,
      );
      await ctx.expectProblem(
        await request(entryUrl(blob, "large.txt"), {
          method: "POST",
          body: "b",
        }),
        413,
        "TOO_LARGE",
      );
      const read = await request(entryUrl(blob, "large.txt"));
      assert.equal(read.headers.get("etag"), '"1"');
      assert.equal(await read.text(), body);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_BYTES).fill(97));
          controller.enqueue(new Uint8Array([98]));
          controller.close();
        },
      });
      const chunked = await fetch(
        `${ctx.url}${entryUrl(blob, "chunked.txt")}`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${connection.token}`,
            "If-None-Match": "*",
          },
          body: stream,
          duplex: "half",
        },
      );
      await ctx.expectProblem(chunked, 413, "TOO_LARGE");
    },
  },
  {
    name: "entries: reject oversized declared bodies before decoding and reject invalid UTF-8",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      await ctx.expectProblem(
        await write("declared.txt", new Uint8Array(MAX_BYTES + 1).fill(0xff)),
        413,
        "TOO_LARGE",
      );
      for (const bytes of [[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80]]) {
        await ctx.expectProblem(
          await write("utf8.txt", new Uint8Array(bytes)),
          400,
          "INVALID",
        );
        await ctx.expectProblem(
          await request(entryUrl(blob, "utf8.txt"), {
            method: "POST",
            body: new Uint8Array(bytes),
          }),
          400,
          "INVALID",
        );
      }
      await ctx.expectProblem(
        await request(entryUrl(blob, "utf8.txt")),
        404,
        "NOT_FOUND",
      );
    },
  },
  {
    name: "entries: raw dot segments are rejected before URL normalization",
    async run() {
      // Wrangler's proxy normalizes paths; use workerd's direct HTTP socket.
      const fixture = await directWorker();
      const ctx = fixture.ctx;
      try {
        const { blob, connection, request, write } = await setup(ctx);
        for (const path of [
          "a/../x.md",
          "a/%2e%2e/x.md",
          "a/./x.md",
          "./x.md",
          "a/%2E/x.md",
          "a/.%2e/x.md",
          "a/%2e./x.md",
        ]) {
          await ctx.expectProblem(
            await rawRequest(ctx, entryUrl(blob, path), connection.token),
            400,
            "INVALID",
          );
        }
        assert.deepEqual(
          await expectJson(await request(`/v1/blobs/${blob}/entries`)),
          { entries: [], cursor: null },
        );
        await expectJson(
          await write(".hidden/foo..bar.md", "valid dotted path"),
          201,
        );
        assert.equal(
          await (await request(entryUrl(blob, ".hidden/foo..bar.md"))).text(),
          "valid dotted path",
        );
      } finally {
        await fixture.stop();
      }
    },
  },
  {
    name: "entries: invalid paths fail and unknown blobs return problems on every route",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      for (const path of [
        "",
        "a//b",
        "a/",
        "%2Fleading",
        "%2E%2E%2Fsecret",
        "a%2F.%2Fb",
        "a%20b",
        "caf%C3%A9",
        "bad%",
        "%252F",
        "a".repeat(513),
      ]) {
        await ctx.expectProblem(await write(path, "invalid"), 400, "INVALID");
        await ctx.expectProblem(
          await request(entryUrl(blob, path)),
          400,
          "INVALID",
        );
      }
      assert.equal(
        (await expectJson(await write("a".repeat(512), "valid"), 201)).version,
        1,
      );
      const unknown = unique("missing");
      for (const [path, options] of [
        [`/v1/blobs/${unknown}/entries`, {}],
        [entryUrl(unknown, "entry.txt"), {}],
        [
          entryUrl(unknown, "entry.txt"),
          { method: "PUT", body: "text", headers: { "If-None-Match": "*" } },
        ],
        [entryUrl(unknown, "entry.txt"), { method: "POST", body: "text" }],
        [entryUrl(unknown, "entry.txt"), { method: "DELETE" }],
        [`/v1/blobs/${unknown}/search?q=word`, {}],
        [`/v1/blobs/${unknown}/export`, {}],
      ]) {
        await ctx.expectProblem(await request(path, options), 404, "NOT_FOUND");
      }
    },
  },
  {
    name: "entries: destroyed blob IDs reject requests that resolved before deletion",
    async run(ctx) {
      const { blob, write } = await setup(ctx);
      await expectJson(await write("old.txt", "old content"), 201);
      const storage = await localBlobStorage(ctx, blob);
      if (!storage) return;
      assert.equal(
        (await ctx.admin(`/v1/admin/blobs/${blob}`, { method: "DELETE" }))
          .status,
        204,
      );
      // Restore only the stale registry reference to model a caller that already resolved it.
      const { name, uid, created_at } = storage.record;
      await storage.accountQuery(
        "INSERT INTO blobs (name, uid, created_at) VALUES (?, ?, ?)",
        [name, uid, created_at],
      );
      try {
        const connection = await ctx.connect(blob);
        const request = (path, options = {}) =>
          ctx.request(path, { ...options, token: connection.token });
        for (const [path, options] of [
          [entryUrl(blob, "old.txt"), {}],
          [
            entryUrl(blob, "new.txt"),
            {
              method: "PUT",
              body: "orphan",
              headers: { "If-None-Match": "*" },
            },
          ],
          [entryUrl(blob, "old.txt"), { method: "POST", body: "orphan" }],
          [entryUrl(blob, "old.txt"), { method: "DELETE" }],
          [`/v1/blobs/${blob}/entries`, {}],
          [`/v1/blobs/${blob}/search?q=old`, {}],
          [`/v1/blobs/${blob}/export`, {}],
        ]) {
          const error = await ctx.expectProblem(
            await request(path, options),
            404,
            "NOT_FOUND",
          );
          assert.equal(error.detail, "Blob not found");
        }
        const stats = (
          await expectJson(await ctx.admin("/v1/admin/blobs"))
        ).blobs.find((record) => record.name === blob);
        assert.equal(stats.entries, 0);
        assert.equal(stats.bytes, 0);
        assert.deepEqual(
          await storage.query(
            "SELECT name FROM sqlite_master WHERE name IN ('entries', 'entry_search', 'schema_migrations')",
          ),
          [],
        );
      } finally {
        assert.equal(
          (await ctx.admin(`/v1/admin/blobs/${blob}`, { method: "DELETE" }))
            .status,
          204,
        );
      }
    },
  },
  {
    name: "entries: deleting and re-creating a blob clears entries, search and statistics",
    async run(ctx) {
      const { blob, request, write } = await setup(ctx);
      await expectJson(await write("old.txt", "oldsearchterm"), 201);
      const before = await expectJson(await ctx.admin("/v1/admin/blobs"));
      const stats = before.blobs.find((item) => item.name === blob);
      assert.equal(stats.entries, 1);
      assert.equal(stats.bytes, Buffer.byteLength("oldsearchterm"));
      assert.equal(
        (await ctx.admin(`/v1/admin/blobs/${blob}`, { method: "DELETE" }))
          .status,
        204,
      );
      await ctx.expectProblem(
        await request(entryUrl(blob, "old.txt")),
        401,
        "UNAUTHORIZED",
      );
      await expectJson(
        await ctx.admin("/v1/admin/blobs", {
          method: "POST",
          json: { name: blob },
        }),
        201,
      );
      const renewed = await ctx.connect(blob);
      const renewedRequest = (path, options = {}) =>
        ctx.request(path, { ...options, token: renewed.token });
      await ctx.expectProblem(await request("/v1/blobs"), 401, "UNAUTHORIZED");
      assert.deepEqual(
        await expectJson(await renewedRequest(`/v1/blobs/${blob}/entries`)),
        { entries: [], cursor: null },
      );
      assert.equal(
        (
          await search(
            renewedRequest,
            `/v1/blobs/${blob}/search`,
            "oldsearchterm",
          )
        ).length,
        0,
      );
      assert.equal(
        await (await renewedRequest(`/v1/blobs/${blob}/export`)).text(),
        "",
      );
      const after = await expectJson(await ctx.admin("/v1/admin/blobs"));
      const empty = after.blobs.find((item) => item.name === blob);
      assert.equal(empty.entries, 0);
      assert.equal(empty.bytes, 0);
      assert.equal(
        (
          await expectJson(
            await renewedRequest(entryUrl(blob, "old.txt"), {
              method: "PUT",
              body: "fresh",
              headers: { "If-None-Match": "*" },
            }),
            201,
          )
        ).version,
        1,
      );
    },
  },
];
