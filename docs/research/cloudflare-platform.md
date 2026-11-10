# Cloudflare platform research for Liteblob

Checked 2026-11-10 against developers.cloudflare.com, the workerd source (`main`), the npm registry, and the sibling litegit project. Scope: one Worker + one SQLite-backed Durable Object (DO) per organization + private R2 for images/videos (see [thoughts.md](../thoughts.md) sections 2, 4, 5, 6, 12, 18).

Legend:

- **V** = verified, with the doc or source URL cited next to the claim.
- **I** = inferred: reasoning from verified facts, or from workerd source that may differ from production. Each needs an E2E check before we rely on it.
- **LG** = lesson from litegit production (file path cited).

## 1. SQLite-backed Durable Objects

### 1.1 Limits

| Limit | Value | Status |
|---|---|---|
| Storage per DO | 10 GB (decimal) | V [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| Storage per account | Unlimited on Paid; 5 GB total on Free | V [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| Number of DOs | Unlimited | V same |
| DO classes per account | 500 Paid / 100 Free | V same |
| String, BLOB, or row size | 8 MB | V same |
| SQL statement length | 100 KB | V same |
| Bound parameters per query | **100** | V same |
| Columns per table | 100 | V same |
| LIKE/GLOB pattern length | **50 bytes** | V same |
| Compound SELECT arms (UNION etc.) | **5** | I [workerd sqlite.c++ `setupSecurity`](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B) |
| Expression depth / trigger depth / VDBE ops per statement | 100 / 10 / 250,000 | I same source |
| Behavior when full | Writes fail with `SQLITE_FULL`; reads and deletes still work | V [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| CPU per request | 30 s default, configurable to 300,000 ms via `limits.cpu_ms`. Reset by each incoming request or WebSocket message | V same |
| Wall time | Unlimited for HTTP/RPC while the caller is connected; 15 min for alarm handlers | V same |
| Throughput | Soft limit of about 1,000 req/s per DO; beyond that, overloaded errors | V same |
| Simultaneous outgoing connections | 6 per request | V same |
| `blockConcurrencyWhile` timeout | 30 s; exceeding it resets the object | V [DO state](https://developers.cloudflare.com/durable-objects/api/state/) |
| Empty database size | About 12 KB | V [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |

Design consequences:

- **100 bound parameters (I).** ACL `IN (...)` lists and multi-row inserts must be chunked. Large ID sets can be passed as one JSON parameter and expanded with `json_each(?)`.
- **50-byte LIKE pattern (I).** A DSL `contains` operator implemented with `LIKE '%..%'` will reject longer needles. Use FTS5, or `instr()`, for text matching.
- **5-arm compound SELECT (I).** The query compiler must not emit long `UNION` chains.

### 1.2 API shape

- **`exec`.** `ctx.storage.sql.exec(query, ...bindings)` returns a `SqlStorageCursor` with `toArray()`, `one()` (throws unless exactly one row), `raw()`, `columnNames`, `rowsRead`, and `rowsWritten`. The row counters drive billing. V [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- **Multiple statements.** A query string can hold several statements, but the bindings apply to the last one only. V same
- **Cursors and `await`.** "Treat cursors that cross `await` boundaries as having no snapshot isolation guarantees." Consume cursors synchronously. V same
- **Database size.** `ctx.storage.sql.databaseSize` returns the size in bytes. V same
- **No raw transaction SQL.** `sql.exec` cannot run `BEGIN` or `SAVEPOINT`. V same
- **Synchronous KV.** `ctx.storage.kv` stores data in a hidden `__cf_kv` table, which is not readable through SQL. V same
- **Stubs.** `env.ORG.getByName(name)` returns a stub directly (since 2025-08-21). V [DO release notes](https://developers.cloudflare.com/durable-objects/release-notes/), [namespace API](https://developers.cloudflare.com/durable-objects/api/namespace/#getbyname)
- **RPC.** Payloads are limited to 32 MiB serialized. Larger data should be returned as a byte `ReadableStream`. Requires compatibility date 2024-04-03 or later. V [Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/)
- **RPC payload ownership (LG).** Never forward a received RPC result or stub through another RPC boundary. Return plain data. Forwarded stubs kept calls alive for minutes in litegit. See `litegit/docs/stage4-compaction.md` and [RPC lifecycle](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/).
- **Automatic retries (new, 2026-11-05).** The runtime retries failed DO `fetch()`/RPC calls up to 4 times by default, but only for errors raised before the call reached the DO. A method runs twice only if it is marked with `retryable()` from `cloudflare:durable-objects`. Per-stub `retry: {maxRetries, timeoutMs}`. Needs Wrangler 4.158.0 or later. V [changelog](https://developers.cloudflare.com/changelog/post/2026-11-05-durable-objects-automatic-retries/)
- **Retry hygiene.** Do not retry `.overloaded` errors. Create a fresh stub after an exception. V [DO error handling](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/)
- **Retry policy for Liteblob (I).** Mark `get`/`query`/`search`/`describe` as `retryable`. Leave `mutate` unmarked and rely on its idempotency key.

### 1.3 Transactions, input gates, and output gates

- **`transactionSync(cb)`.** The callback must be synchronous. A throw rolls the transaction back. V [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- **Implicit transactions.** Writes with no intervening `await` are committed atomically, so explicit transactions are "largely unnecessary". V same, and [storage API](https://developers.cloudflare.com/durable-objects/api/storage-api/)
- **Input gates.** While synchronous JS runs, no new events are delivered. Awaiting `fetch()`, R2, or other non-storage I/O opens the gate and lets other requests interleave. V [Rules of DOs](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)
- **Output gates.** Responses and outgoing fetches are held until pending writes are durable, so clients never see unpersisted confirmations. V same
- **Async `transaction()`.** The implementation runs the callback inside a critical section (input lock). Awaiting network I/O inside it would stall the whole org DO until the I/O finishes, much like `blockConcurrencyWhile`. A savepoint nested under it rolls back with it. I [workerd actor-state.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/api/actor-state.c%2B%2B)
- **Rule for Liteblob.** Do every mutation with `transactionSync`. Do authorization reads, version checks, writes, FTS updates, the event append, and the idempotency record in one synchronous block. Do all network I/O (R2 HEAD, Jev) before or after it, then re-check versions (optimistic check-and-set). Rules-of-DOs recommends exactly this. V [Rules of DOs](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)
- **`blockConcurrencyWhile`.** Use it only for constructor migrations, never across I/O. V same
- **Migration pattern (LG).** Litegit runs `transactionSync` inside `blockConcurrencyWhile` in the constructor, with a `schema_migrations(version)` table, and applies missing versions individually. See `litegit/worker/src/repository.ts` lines 200-230. The constructor runs again on every wake from hibernation, so keep it cheap. V [WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- **`deleteAll()`.** It is atomic. Since compatibility date 2026-02-24 it also clears the alarm. It cannot run inside a transaction. V [storage API](https://developers.cloudflare.com/durable-objects/api/storage-api/)

### 1.4 Extensions, FTS5, JSON, and foreign keys

- **Supported extensions.** FTS5 (including `fts5vocab`), the JSON extension, and math functions. V [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- **Virtual tables.** The source also allows `rtree`. Every other virtual table module is denied. I [workerd sqlite.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B)
- **FTS5 functions.** `match`, `highlight`, `bm25`, and `snippet` are allowlisted. I same
- **FTS5 tokenizers.** Only the built-in tokenizers are usable: `unicode61`, `ascii`, `porter`, and `trigram`. SQLite is 3.53.x, so `trigram` exists. Custom C tokenizers are impossible. I [workerd MODULE.bazel](https://github.com/cloudflare/workerd/blob/main/MODULE.bazel), [SQLite FTS5](https://www.sqlite.org/fts5.html)
- **External-content FTS tables and triggers.** `CREATE TRIGGER` is authorized for non-reserved names, and `recursive_triggers` is an allowed pragma. TEMP tables, TEMP triggers, and `ATTACH` are denied. Defensive mode is on, so FTS shadow tables cannot be written directly; use the FTS5 `'delete'` command. I [workerd sqlite.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B)
- **Recommended FTS layout.** Prefer maintaining FTS rows explicitly in the mutation code over triggers. It is easier to test and keeps `rowsWritten` visible.
- **JSON functions.** The `json_*` and `jsonb_*` families, `->`, `->>`, `json_each`, and `json_tree` are all allowlisted. I same
- **Foreign keys are ON by default.** workerd compiles SQLite with `SQLITE_DEFAULT_FOREIGN_KEYS=1`, and both `foreign_keys` and `defer_foreign_keys` are allowlisted pragmas. I [workerd BUILD.sqlite3](https://github.com/cloudflare/workerd/blob/main/build/BUILD.sqlite3), [sqlite.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B)
- **D1 behaves the same.** D1 is built on the same storage and documents FK enforcement by default plus `PRAGMA defer_foreign_keys`. V [D1 foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)
- **FK check.** Assert `PRAGMA foreign_keys` returns 1 in an E2E test on a deployed DO.
- **Other allowed pragmas.** `table_list`, `table_info`, `index_list`, `foreign_key_check`, `quick_check`, and `optimize`. Everything else is denied. I [workerd sqlite.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B)

### 1.5 Class declaration (wrangler)

- **Two equivalent forms.** `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["OrgState"] }]` works. So does the newer declarative `"exports": { "OrgState": { "type": "durable-object", "storage": "sqlite" } }` (2026-06-30).
- **One form only.** A Worker uses one of the two. After deploying with `exports`, it cannot go back to `migrations`. V [DO migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)
- **No KV-backed classes.** Accounts without an existing KV-backed DO namespace can no longer create one (2026-07-09). The storage type is immutable. V [changelog](https://developers.cloudflare.com/changelog/post/2026-07-09-restrict-new-kv-backed-namespaces/)
- **Choice for Liteblob.** Litegit uses `migrations` + `new_sqlite_classes` with Wrangler 4.158.0 (`litegit/worker/wrangler.jsonc`). Liteblob can start on `exports`. The current Wrangler is 4.159.0. V [npm registry](https://registry.npmjs.org/wrangler)

### 1.6 Point-in-time recovery (PITR)

- **What it restores.** The whole embedded database (SQL and KV) to any point in the last 30 days. V [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- **API.** `getCurrentBookmark()`, `getBookmarkForTime(ts)`, and `onNextSessionRestoreBookmark(bookmark)`. The last one returns an undo bookmark. Follow it with `ctx.abort()`. V same
- **Local development.** Not supported. V [storage API](https://developers.cloudflare.com/durable-objects/api/storage-api/)
- **History lag (LG).** History becomes available about 30-60 s after writes. Restore drills need margins of about 75 s on both sides of the target point. See `litegit/docs/decisions/0002-poc-results.md` and `litegit/docs/stage4-compaction.md`.
- **Restore rewinds security state (LG).** A restore rewinds *everything*, including revocations. Litegit hit "restores reviving revoked tokens". The fix was a separate auth DO that restore never touches, behind a durable restore fence (`litegit/docs/stage3-access.md`). This applies directly to Liteblob, whose memberships and grants live in the org DO (see Spec corrections).

### 1.7 Alarms

- **Basics.** One alarm per DO, with millisecond granularity. Alarms do not repeat, may fire more than once (handlers must be idempotent), and get a 15 min wall limit. V [storage API](https://developers.cloudflare.com/durable-objects/api/storage-api/), [Rules of DOs](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/), [limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- **Concurrency.** Only one alarm handler runs at a time, but foreground RPCs interleave with it. V [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/#alarm), LG `litegit/docs/dogfood-durability.md`
- **Single deadline (LG).** Multiplex the jobs (pending-upload expiry, Jev jobs, orphan GC) onto the single alarm by keeping the earliest pending deadline. See `litegit/docs/stage4-compaction.md` and `read-api.md`.

## 2. Realtime

| Option | Facts | Status |
|---|---|---|
| Hibernatable WebSockets on the org DO | `ctx.acceptWebSocket(ws, tags)` (max 10 tags of 256 chars each). Max 32,768 connections per DO. `getWebSockets(tag)`, `getTags`. Handlers `webSocketMessage`/`webSocketClose`/`webSocketError` | V [DO state](https://developers.cloudflare.com/durable-objects/api/state/) |
| | `serializeAttachment` up to 16,384 bytes per socket survives hibernation. In-memory state resets on wake | V [DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) |
| | `setWebSocketAutoResponse` (2,048 chars each way) answers pings without waking the DO and is not billed | V [DO state](https://developers.cloudflare.com/durable-objects/api/state/), [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| | Received messages up to 32 MiB. Incoming messages are billed as requests at 20:1. Outgoing messages are free | V [limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| | Hibernatable sockets survive normal deploys. Forced or immediate updates disconnect them | V [DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) |
| | Hibernation happens after about 10 s idle. Timers, `waitUntil`, and pending I/O block it | V [DO lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) |
| SSE from the DO | An open streaming response is an in-progress request, so the DO cannot hibernate. Duration accrues the whole time (0.125 GB x seconds) | I from [DO lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) + [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| SSE from the Worker | Workers HTTP duration has no hard limit, and duration is not billed on Workers. The Worker still needs a change source: polling the DO (adds DO requests) or a DO WebSocket fan-in (Worker-side outbound sockets do not hibernate) | V [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/); design is I |

**Recommendation (I).** Use hibernatable WebSockets on the org DO.

- **Connection setup.** The Worker authenticates, then passes `principal_id` and a session or credential ID to the DO. The DO stores them in the attachment, tags the socket `p:<principal>`, and sends only `{revision, affected visible object IDs}`.
- **Reconnect.** Clients reconnect with `?after=<seq>` and refetch through the normal API.
- **Revocation.** On membership or grant revocation, close the principal's sockets by tag.
- **Fallback.** Offer cursor-based long-polling on `/events?after=` instead of SSE for clients that cannot use WebSockets. Polling cost stays bounded and the DO keeps hibernating.
- **Batching.** Batch notifications every 50-100 ms. V [DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

## 3. R2

### 3.1 Limits

| Item | Value | Status |
|---|---|---|
| Object size | 4.995 TiB | V [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) |
| Single PUT | 4.995 GiB | V same |
| Multipart | Parts 5 MiB to 5 GiB, all parts except the last the same size, max 10,000 parts. Incomplete uploads auto-abort after 7 days | V [multipart](https://developers.cloudflare.com/r2/objects/multipart-objects/) |
| Multipart ETag | Not an MD5 of the object (`<hash>-<parts>`) | V same |
| Key length / metadata | 1,024 bytes / 8,192 bytes | V [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) |
| Writes to the same key | 1 per second, otherwise 429 | V same |
| Worker inbound request body | Set by the zone plan: 100 MB Free/Pro, 200 MB Business, up to 5 GB Enterprise | V [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Edge body buffering (LG) | The edge buffers the whole body before invoking the Worker and rejects bodies over about 100 MB; 95 MiB passed. See `litegit/docs/decisions/0001-stage-0.md` | LG |

### 3.2 Presigned URLs

- **Supported operations.** GET, HEAD, PUT, and DELETE. Expiry ranges from 1 s to 7 days. No POST form uploads. V [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
- **Credentials.** **The Worker R2 binding cannot create presigned URLs.** Sign with S3 API credentials using `aws4fetch` or AWS SDK v3. V same
- **Endpoint.** URLs work only on `<ACCOUNT_ID>.r2.cloudflarestorage.com`, not on custom domains. V same
- **Signed Content-Type.** A `Content-Type` included in the signature is enforced; a mismatch returns `403 SignatureDoesNotMatch`. With aws4fetch, set `allHeaders: true`. V same
- **Signed Content-Length (I).** Signing `Content-Length` should enforce the exact declared size the same way. Not documented; verify E2E.
- **Signed `If-None-Match: *`.** Conditional PutObject with `If-None-Match: *` is supported: "at most one write succeeds". V [R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)
- **Immutable keys (I).** Signing `If-None-Match: *` should make a presigned PUT unable to overwrite a key, which gives immutable keys.
- **Checksums.** The S3 compatibility page does not list `x-amz-checksum-sha256` for PutObject; only `Content-MD5` is listed. Do not rely on server-side SHA-256 validation. V [R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)
- **CORS.** Browser uploads need a bucket CORS policy (`wrangler r2 bucket cors set <bucket> --file cors.json`). Without one, presigned browser uploads fail. Expired URLs return 403 without CORS headers. V [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)
- **Bearer semantics.** Presigned URLs are bearer tokens. Use minutes-scale expiry. V [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
- **Credential scope (LG).** Litegit uses an R2 API token scoped to "Object Read & Write" on one bucket, delivered as Worker secrets, with `aws4fetch` 1.0.20 (`litegit/docs/dogfood.md`, `worker/src/s3.ts`). Liteblob needs the same S3 secrets, *only* for presigning.

### 3.3 Binding API (for complete, serve, and cleanup)

- **`get(key, {range, onlyIf})`.** `range` and `onlyIf` both accept `Headers` directly. All conditional headers are supported except `If-Range`. A failed precondition returns an `R2Object` without a body. V [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- **`head`, `delete`, `list`.** `head(key)`, `delete(keys)` (up to 1,000 keys), and `list` (up to 1,000 per page, with a cursor). V same
- **`put`.** Strongly consistent. Supports `onlyIf` and one checksum (md5, sha1, or sha256-512). Stream bodies need a known length (use `FixedLengthStream`). V same
- **Response headers.** Use `httpEtag` (quoted) in responses, and `object.range` describes the returned slice. V same

### 3.4 Serving private media through the Worker with Range support (video seeking)

The official example passes `range: request.headers` and `onlyIf: request.headers`, then calls `writeHttpMetadata` and sets `etag`. It does **not** build 206 responses. V [R2 Workers usage](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/)

Liteblob must do the following (I):

1. **Authorize.** Authorize through the DO and get `r2_key`, the verified MIME type, and the size.
2. **Fetch.** Call `env.MEDIA.get(r2_key, { range: request.headers, onlyIf: request.headers })`.
3. **Range response.** If `object.range` is present, return 206 with `Content-Range: bytes start-end/size` and `Accept-Ranges: bytes`.
4. **Conditional response.** If there is no body, return 304 for `If-None-Match` or 412 otherwise. Ignore `If-Range`, since it is unsupported, and serve 200.
5. **Headers.** Set `Content-Type` from the *verified* type (not R2 metadata), plus `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `Cache-Control: private, max-age=<short>`, and `Content-Disposition: inline` for allowlisted types only.
6. **No shared caching.** Never use the Cache API for authorized bytes.

**Presigned GET alternative (I).** After authorization, the Worker could instead return a 302 to a presigned GET valid for about 60 s. That moves bytes off the Worker, but the URL is shareable until it expires. Start with proxying. Streaming a body costs little CPU and egress is free. V [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

**Retries (LG).** R2 occasionally returns transient 500s on range reads. Use bounded retries for GET/HEAD and never auto-replay non-idempotent POSTs (`litegit/docs/decisions/0002-poc-results.md`, `stage4-compaction.md`).

### 3.5 Upload completion

- **Event notifications.** R2 event notifications deliver `object-create` (PutObject, CopyObject, CompleteMultipartUpload) and `object-delete` events to a Queue. Messages carry `bucket`, `object.key/size/eTag`, `action`, and `eventTime`. Rules filter by prefix and suffix, up to 100 rules per bucket. V [R2 event notifications](https://developers.cloudflare.com/r2/buckets/event-notifications/)
- **Queue cost.** Queues on Paid include 1M operations per month, then $0.40 per million. V [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- **Recommendation (I).** Keep the spec's explicit `complete` call as the primary path. It is synchronous and easy to test. Add event notifications later only as a backstop for clients that upload but never call `complete`. The pending-expiry alarm already covers cleanup.
- **Lifecycle rule (LG).** Add a bucket lifecycle rule `abort-multipart --abort-multipart-days 1` (`litegit/docs/dogfood.md`).

### 3.6 Upload path recommendation (I)

- **Images up to 10 MiB.** Upload through the Worker with the binding `put`, under the 100 MB edge cap. This avoids S3 credentials, CORS, and a separate `complete` step. The Worker sniffs the first bytes while streaming and writes with `onlyIf` plus a sha256 checksum.
- **Videos up to 250 MiB.** These exceed the Free/Pro 100 MB body cap, so they *must* go direct to R2 via a presigned single PUT (`Content-Type`, `Content-Length`, and `If-None-Match: *` signed, expiry around 10 min).
- **Multipart.** Not needed at 250 MiB, since a single PUT allows up to about 5 GiB. Add it only for resumable uploads.
- **One code path, if preferred.** Presign everything. The sniffing in section 4 then happens on `complete`.

## 4. Content-type sniffing

Magic bytes follow the WHATWG MIME Sniffing standard. V [mimesniff](https://mimesniff.spec.whatwg.org/)

| Type | Signature |
|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` at offset 0 |
| JPEG | `FF D8 FF` at offset 0 |
| WebP | `RIFF` at 0, any 4 bytes, `WEBPVP` at 8 |
| MP4 | Big-endian box size at 0 (a multiple of 4, at least 12, at most the available bytes), `ftyp` at 4. Brand `mp4` at 8, or `mp4` in the compatible brands from offset 16 in steps of 4 |
| WebM | `1A 45 DF A3` (EBML). Within bytes 4-38, find DocType ID `42 82`, skip the vint length, and expect `webm` |

How to apply it (I):

- **Read the head.** On `complete`, call `env.MEDIA.get(key, { range: { offset: 0, length: 4096 } })`, which costs one Class B op. Check the signature against the declared MIME and reject mismatches. Then `head` for the authoritative `size` and compare it with the declared size.
- **Mismatch handling.** Delete the object and mark the asset `rejected`.
- **QuickTime.** iPhone `.mov` files (`ftyp` brand `qt  `) fail the MP4 check. That is a product decision; keep it rejected in v0.
- **Images binding.** `env.IMAGES.info(stream)` returns `format`, `width`, `height`, and `fileSize`. It is free, accepts R2 streams, and handles inputs up to 20 MB, which makes it a cheap second check (decode-level) for images. V [Images bindings](https://developers.cloudflare.com/images/transform-images/bindings/)
- **SHA-256.** Verifying an uploaded object's SHA-256 means streaming it all through `crypto.DigestStream` in the Worker, about 250 MiB of CPU hashing per video. Make `sha256` server-computed and asynchronous (an alarm job), or drop it from v0. Multipart ETags are not content hashes.

## 5. Testing

- **The pool package was renamed.** **`@cloudflare/vitest-pool-workers` is deprecated**: "renamed to `@cloudflare/vitest-plugin`. This package will not receive future updates." It ended at 0.23.0 (2026-10-07). The current package is `@cloudflare/vitest-plugin` 1.6.1 (2026-11-09), with peer `vitest ^4.1.0 || ^5.0.0` (vitest latest is 5.1.0). V [npm registry](https://registry.npmjs.org/@cloudflare/vitest-pool-workers), [npm](https://registry.npmjs.org/@cloudflare/vitest-plugin)
- **Configuration.** `import { cloudflareTest } from "@cloudflare/vitest-plugin"` and `plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })]`. Bindings come from `env` and `exports` in `cloudflare:workers`. Types come from `@cloudflare/vitest-plugin/types`. V [first test](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/)
- **DO helpers.** `cloudflare:test` provides `runInDurableObject(stub, cb)`, `listDurableObjectIds(ns)`, `runDurableObjectAlarm(stub)`, and `evictDurableObject(stub)` (useful for testing constructor migrations and hibernation). V [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)
- **Known issues.** Storage is isolated per test *file*. DO WebSockets are not supported under isolation; the workaround is `--max-workers=1 --no-isolate`. Dynamic `import()` fails in DO handlers. Fake timers do not affect R2. Use Istanbul coverage, since V8 coverage is unsupported. V [known issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)
- **Not testable locally.** PITR is unsupported locally (V, see section 1.6). Presigned URLs need the S3 endpoint, which local Miniflare does not serve (I). Litegit used MinIO locally and real R2 remotely (`litegit/docs/poc.md`).
- **Versions.** miniflare `latest` is 4.20260730.0; workerd-matched builds ship as `5.x-beta`. Wrangler 4.159.0 bundles its own. V [npm](https://registry.npmjs.org/miniflare)
- **Litegit's approach (LG).** No Vitest. `node tests/e2e/run.mjs --target local|remote` drives `wrangler dev` and the deployed Worker, behind mise tasks per group (`litegit/mise.toml`). Lesson: "Local Wrangler hides several of these, so every gate was checked remotely" (`docs/decisions/0002-poc-results.md`).
- **Recommendation for Liteblob (I).** Follow the memory preference for minimal unit tests with E2E gates. Run a Node E2E harness (HTTP + a real MCP client) against `wrangler dev` and a dev deployment. Use `@cloudflare/vitest-plugin` only for kernel invariants that need `runInDurableObject` (rollback, FK, FTS consistency).

## 6. Pricing and a cost model

| Product | Included (Paid) | Overage | Status |
|---|---|---|---|
| Workers | $5/month base. 10M requests, 30M CPU-ms | $0.30/M requests, $0.02/M CPU-ms. No egress charge | V [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| DO requests | 1M/month | $0.15/M (WebSocket incoming messages at 20:1) | V [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO duration | 400,000 GB-s/month | $12.50/M GB-s. Billed on 128 MB while active or non-hibernatable-idle | V same |
| SQLite rows read | 25B/month | $0.001/M | V same |
| SQLite rows written | 50M/month | $1.00/M. Deletes count as writes | V same |
| SQLite storage | 5 GB-month | $0.20/GB-month. Billing scheduled from 2026-01-07 ("no earlier"); the page does not confirm it went live, so assume active | V same |
| R2 Standard | 10 GB-month, 1M Class A, 10M Class B | $0.015/GB-month, $4.50/M Class A, $0.36/M Class B. Egress free. Delete and abort are free | V [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |

Billing notes:

- **Class A vs B.** PutObject, all multipart calls, and ListObjects are Class A. GetObject and HeadObject are Class B. V [R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- **Indexes add written rows.** In D1, which shares the same model, each index on a written column adds at least one row written, and full scans bill every scanned row. V [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- **FTS5 shadow writes.** FTS5 shadow-table writes are probably counted too (I). Measure with `cursor.rowsWritten`.

**Model for one org with 100k objects (I; every input is an assumption)**

Assumptions:

- 10k documents at about 8 KB each.
- 90k other objects at about 1 KB each.
- 300k edges.
- 500k events at about 0.5 KB each.
- 20 GB of media.
- Traffic: 2M API reads/month, 100k mutations/month, 20k uploads/month, 1M media views/month.

| Line | Estimate |
|---|---|
| SQLite size | About 0.5-1 GB with FTS and indexes. Under the 5 GB included storage for the account's first few orgs; otherwise $0.10-0.20/month per org |
| Rows written | 100k mutations x about 15 rows (object + 3 indexes + FTS + event + idempotency) = 1.5M, within the included 50M |
| Rows read | 2M queries x about 500 rows = 1B, within the included 25B. An unindexed full scan (100k rows) per query would be 200B rows, about $175/month. Indexes and bounded queries are the real cost control |
| DO requests | About 2.1M, roughly $0.17 beyond the included amount |
| DO duration | Busy 8 h/day: 0.125 GB x 28,800 s x 30 = 108k GB-s, within the included amount. One non-hibernatable SSE stream open 24/7 adds about 324k GB-s per org, the whole allowance. Hibernatable WebSockets avoid this |
| R2 | 20 GB x $0.015 = $0.30 (after the 10 GB free tier, about $0.15). 20k Class A = $0.09. 1M Class B = $0.36. Egress $0 |
| Workers | $5 base. 3M requests and a few CPU-ms each, within the included amount |
| **Total** | **About $5-7/month for the first org**, dominated by the base fee. Marginal orgs cost cents unless they scan or hold SSE open |

## 7. Newer primitives (one line each)

| Primitive | Relevance |
|---|---|
| Workers AI | Possible on-platform replacement or fallback for Jev classification and later embeddings. Not needed in v0. [docs](https://developers.cloudflare.com/workers-ai/) (unverified detail) |
| Vectorize | The spec's later semantic index: 20M vectors per index, 1536 dims, 10 metadata indexes, 50k namespaces (one per org fits). The ACL must still be enforced in the DO. V [limits](https://developers.cloudflare.com/vectorize/platform/limits/) |
| AI Search | Managed indexing with custom metadata filters. Per-document permissions are not documented, so it conflicts with "never authorize via the index". Skip. V [docs](https://developers.cloudflare.com/ai-search/) |
| Containers | DO-addressed containers (Paid). The fit for later ffmpeg thumbnailing, transcoding, or malware scanning. Not v0. V [docs](https://developers.cloudflare.com/containers/) |
| Workflows | Durable multi-step jobs with retries. Could host the asset verify, hash, and thumbnail pipeline or export/import later. A DO alarm is enough for v0. V [docs](https://developers.cloudflare.com/workflows/) |
| Queues + R2 notifications | Backstop for orphaned uploads (section 3.5). V [R2 events](https://developers.cloudflare.com/r2/buckets/event-notifications/) |
| D1 read replication | D1-only, via the Sessions API with bookmarks. It does not apply to DO SQLite. Irrelevant unless a global directory moves to D1. V [D1 read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/) |
| DO Facets / Dynamic Workers | Child SQLite databases inside a supervisor DO for dynamically loaded code (open beta, Paid). The future sandbox for agent-generated view components (spec section 10). Not v0. V [facets](https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/) |
| Agents SDK / MCP | `agents` 0.33.0 bundles `@modelcontextprotocol/sdk` 1.32.2. Cloudflare's MCP guidance covers Streamable HTTP + OAuth with per-operation scopes and `insufficientScope()` step-up. Usable for the `/mcp` transport if it stays a thin adapter. V [MCP docs](https://developers.cloudflare.com/agents/model-context-protocol/), [npm](https://registry.npmjs.org/agents) |
| Images binding | Free `info()` validation and thumbnails from private R2 streams. V [Images bindings](https://developers.cloudflare.com/images/transform-images/bindings/) |
| Data Studio | Dashboard viewer and editor for DO SQLite data. Useful for ops, and also a privileged access path to document in the threat model. V [DO release notes](https://developers.cloudflare.com/durable-objects/release-notes/) |
| DO automatic retries / `retryable()` | See section 1.2. Relevant to `mutate` idempotency. V [changelog](https://developers.cloudflare.com/changelog/post/2026-11-05-durable-objects-automatic-retries/) |

## 8. Litegit lessons that transfer

All of these are LG. Paths are relative to `/Users/arhmjn/projects/forkabl/litegit`.

1. **Keep security state outside PITR.** A restore revived revoked tokens. Fixed with a separate auth DO plus a durable restore fence (`docs/stage3-access.md`, `docs/decisions/0002-poc-results.md`).
2. **Deletion grace exceeds the PITR window.** GC deletes storage objects only 31 days after their last reference. A restored DB must never point at deleted R2 bytes (`docs/dogfood-durability.md`).
3. **Token format.** `lgt_<16 hex id>_<43 b64url secret>`. Store only SHA-256. Use constant-time comparison for admin secrets (`worker/src/tokens.ts`, `auth.ts`).
4. **Bound inputs before `JSON.parse`.** Depth at most 8, at most 16,384 nodes, no duplicate keys, typed 413. Send `Cache-Control: no-store` on mutable responses (`docs/stage3-access.md`).
5. **Connections and retries.** At most 6 connections waiting for headers per invocation, shared across service-binding chains. Budget S3/R2 calls, retry GET/HEAD/DELETE and replayable PUT up to 3 times, and never replay POST (`docs/stage4-compaction.md`).
6. **Deploy discipline.** Use deploy profiles with a mode-0600 secrets file, run a smoke check after every deploy, keep dev hooks gated by `ENVIRONMENT=dev` (verified 404 in prod), and enable Worker logs and sampled traces (`docs/dogfood.md`).
7. **Test locally and remotely.** Every acceptance gate runs `--target local` and `--target remote`, because local Wrangler hides the edge body cap, PITR, and R2 flakiness (`docs/decisions/0002-poc-results.md`).
8. **Separate the private Worker.** Background work runs in a private RPC Worker without admin secrets (`docs/stage4-compaction.md`). Liteblob's Jev adapter could follow the same pattern.

## Spec corrections

| # | Spec location | Issue | Correction |
|---|---|---|---|
| 1 | Sections 5 and 6, memberships/grants in the org DO + section 12 PITR | **Risky.** PITR rewinds the whole DB, so a restore revives revoked memberships and grants and rewinds `events` and `idempotency`. Litegit hit exactly this | Keep principals, memberships, credential/token hashes, and a revocation epoch in a separate DO (or one per org) that is never PITR-restored, and check it on every request. Or define org restore as an admin operation behind a fence that re-applies post-restore revocations. Document that PITR is remote-only and lags 30-60 s |
| 2 | Section 4.5, "garbage-collected after a retention window" | **Risky.** If R2 bytes are deleted inside the 30-day PITR window, a restored DO references missing media | Retention of at least 31 days after an asset becomes unreferenced or rejected (litegit uses 31) |
| 3 | Section 5, "Enforce foreign key constraints if supported" | **Outdated hedge.** They are on by default (workerd `SQLITE_DEFAULT_FOREIGN_KEYS=1`; D1 documents the same) | Assume enforcement. Import must insert in dependency order or use `PRAGMA defer_foreign_keys = on` inside the transaction. `edges`/`grants` referencing objects means objects can never be hard-deleted without cascading, which fits soft delete but matters for the deferred physical purge |
| 4 | Section 5, "Avoid awaiting network calls inside a SQLite transaction" | **Understated.** | Make it structural: all mutations use `transactionSync` (awaits are impossible). Async `transaction()` holds the input lock across awaits and would stall the org. Do R2/Jev I/O outside, then re-validate versions |
| 5 | Section 4, presigned PUT for all uploads | **Incomplete.** The binding cannot presign. Presigning needs S3 API credentials as Worker secrets, works only on `<account>.r2.cloudflarestorage.com` (no custom domain), and needs bucket CORS | Plan for an R2 API token (object read/write, one bucket), `aws4fetch`, and CORS config. Sign `Content-Type`, `Content-Length`, and `If-None-Match: *` (immutable keys). Use minutes-scale expiry |
| 6 | Section 4, 250 MiB videos | Any route through the Worker hits the 100 MB Free/Pro request body cap | Videos must use direct presigned PUT. A single PUT handles up to about 5 GiB, so multipart is optional (5 MiB minimum part, equal sizes) |
| 7 | Section 4, "expected size/hash if provided" | Multipart ETags are not MD5. The R2 S3 API does not document SHA-256 checksum validation on PutObject. Hashing 250 MiB in the Worker costs CPU | Verify size via `head` and type via a ranged GET of the first bytes. Treat SHA-256 as server-computed asynchronously or defer it. Never trust client hashes for dedup (section 16 Q5) |
| 8 | Section 5 query DSL vs SQL limits | Not mentioned: 100 bound params, 50-byte LIKE patterns, 5 compound SELECT arms, 100 KB statements | Compile `in` with `json_each(?)`. Implement `contains` via FTS5 or `instr()`, not `LIKE`. Test the limits explicitly |
| 9 | Section 12 / section 8 realtime, "HTTP SSE endpoint" | SSE held on the DO prevents hibernation and bills duration for the whole connection | Prefer hibernatable WebSockets with principal-tagged sockets and an ID-only payload. Use long-poll `/events?after=` as the fallback, or SSE terminated in the Worker |
| 10 | Section 17, "Vitest + Cloudflare Workers testing runtime" | `@cloudflare/vitest-pool-workers` is deprecated | Use `@cloudflare/vitest-plugin` 1.6.x with Vitest 4.1+/5. DO WebSocket tests need `--no-isolate`. PITR and presigned URLs need remote E2E |
| 11 | Section 14 Phase 0, "Wrangler config with SQLite migration" | Two mutually exclusive config styles now exist | Pick `exports` (declarative, no way back) or `migrations` + `new_sqlite_classes`. Either way the class is SQLite-backed |
| 12 | Section 6, `idFromName(orgId)` | Fine, but `getByName` (2025-08) is simpler. DO calls now auto-retry pre-delivery failures | Use `getByName`. Mark only read methods `retryable()`. `mutate` relies on idempotency keys. Do not stack app-level retries on top of runtime retries |
| 13 | Section 18, "10 GB per DO on Paid, a smaller Free-plan allowance, 8 MB string/BLOB/row" | Correct. Clarify that Free is 5 GB *per account* total and that the CPU limit is 30 s per request (configurable to 5 min) | None |
| 14 | Sections 4 and 7, asset URL paths | `/api/assets/:id` (Markdown) vs `/v1/orgs/:orgId/assets/:id` (API) are inconsistent | Pick one stable form. The org must be derivable for routing, so either embed the org in the URL or encode the org in the asset ID |
| 15 | Section 4, `video/mp4` | iPhone recordings are often QuickTime `.mov` (brand `qt  `) and fail the MP4 signature | Explicit product decision. Reject in v0 and document it |

## Open risks

- **Large orgs (I).** A single DO is single-threaded with a soft limit of about 1,000 req/s. Full export of a 1 GB org must stream (RPC byte `ReadableStream`, 32 MiB message cap) and paginate across requests. Import of 100k objects must be chunked under the 30 s CPU budget per request, or raise `cpu_ms`.
- **Permission-filtered FTS (I).** BM25 ranking runs before ACL filtering, so the DO may need to scan many hidden hits to fill a page. That costs CPU and rows read, and returns no hidden counts. Benchmark at 100k objects in Phase 7.
- **Unverified behaviors (I).** All need E2E tests on a deployed Worker: signed `Content-Length` and `If-None-Match` on presigned PUTs, FK enforcement in production, FTS row billing, and SSE hibernation behavior.
- **Hibernation constructor cost.** The constructor, including the migration check, runs on every wake. Keep it O(1) when no migration is pending.
- **SQLite storage billing.** The docs still say "scheduled". Confirm on the account's invoice.
