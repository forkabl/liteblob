# Liteblob POC

**Status:** Agreed 2026-11-11. This is the build spec.
**Background:** [thoughts.md](thoughts.md) is the long-term vision. It is not the POC scope.

## Goal

A personal, self-hosted store that every agent session on every machine can attach to. You deploy it once to your own Cloudflare account. You connect a machine to a blob with one command. From then on, Claude Code and Codex on that machine can read, write, and search that blob over MCP.

Longer term, blobs become the unit you share across people and organizations. The POC is single-owner.

## What the POC proves

1. One-click (or one-command) deploy to a fresh Cloudflare account.
2. One command connects a machine to a blob; its agents see the MCP tools without further setup.
3. Two agent sessions share a blob, find each other's work by search, and never silently lose a write.
4. Data survives redeploys.

## Architecture

One Worker deployment with two Durable Object classes.

| Piece | Instances | Responsibility |
|---|---|---|
| **Worker** (stateless) | 1 deployment | Routing, auth, HTTP API, MCP endpoint, admin console, `install.sh` |
| **`Account` DO** | 1 (`idFromName("account")`) | Blob registry (name to internal id), blob-scoped connection tokens (hashed) |
| **`BlobStore` DO** | 1 per blob (`idFromName(blob.uid)`) | Entries, versions, FTS5 search |

- A request with a connection token makes one call to `Account` (verify the token and resolve its blob) and then one call to the `BlobStore` DO.
- Each blob has a random internal `uid`. Deleting a blob removes its registry row first, then wipes its DO with `deleteAll()`. Re-creating the same name gets a new `uid`, so stale data can never reappear.
- DOs are called through JS RPC, not `fetch`.
- All writes inside a DO run in `transactionSync`.

## Model

A blob is a named set of **text entries addressed by path**:

```text
notes/plan.md
state/progress.json
skills/review/SKILL.md
```

- **Blob names:** `^[a-z0-9][a-z0-9-]{0,62}$`.
- **Paths:** 1 to 512 bytes, characters `A-Z a-z 0-9 . _ - /`, no leading or trailing `/`, no empty, `.` or `..` segments.
- **Content:** UTF-8 text, at most 1 MiB per entry.
- **Version:** an integer that starts at 1 and increments on every change, including deletion. Versions never repeat for a path; re-creating an entry continues after its deleted version. Only the current version is kept.

### Concurrency

- **Overwriting needs the version you read.** `write` requires `expected_version`. Use `0` to create a new entry (fails if it exists). A mismatch returns `CONFLICT` with the current version, so the agent re-reads, merges, and retries. Nothing is lost silently.
- **`append` never conflicts.** It creates the entry if missing. Use it for logs and progress notes.
- **`delete`** takes an optional `expected_version`.

## Access

Single owner, no roles.

- **Admin secret:** a Worker secret, `ADMIN_SECRET`, set at deploy time. It unlocks the admin console and the admin API.
- **Connections:** a connection is a token scoped to exactly one blob, created from that blob's **Connect** action with a label (usually the machine, for example `macbook`). It can read and write only that blob; any other blob name gets `404`, exactly like a blob that does not exist. A machine that needs two blobs gets two connections. Revoking one connection does not affect the others, and deleting a blob revokes all its connections. Sharing a blob means handing over one of its connect commands.
- **Token format:** `lb_<id>_<secret>`, where `id` is 16 hex characters and `secret` is 43 base64url characters (32 random bytes). Only the SHA-256 of the full token is stored. The `id` is shown in the console and recorded as `updated_by` on writes.
- Missing, malformed, unknown, and revoked tokens all get the same `401`.

## HTTP API

JSON in and out, except entry bodies, which are raw text. Errors use RFC 9457 problem details (`application/problem+json`) with an extra `code` field and, for conflicts, `current_version`.

### Connection token (`Authorization: Bearer lb_...`)

```text
GET    /v1/blobs                              the token's blob (a one-item list)
GET    /v1/blobs/:blob/entries?prefix=&cursor=&limit=   list entries (max 200 per page)
GET    /v1/blobs/:blob/entries/<path>         read; body = content, ETag = "<version>"
PUT    /v1/blobs/:blob/entries/<path>         write; If-Match: "<version>" or If-None-Match: *
POST   /v1/blobs/:blob/entries/<path>         append; body = text to append
DELETE /v1/blobs/:blob/entries/<path>         delete; If-Match optional
GET    /v1/blobs/:blob/search?q=&limit=       search one blob (max 50)
GET    /v1/search?q=&limit=                   search the token's blob
GET    /v1/blobs/:blob/export                 all entries as NDJSON
```

- `PUT` without `If-Match` or `If-None-Match: *` returns `428 Precondition Required`.
- A precondition mismatch returns `412` with `code: "CONFLICT"` and `current_version`. Write responses return the new `ETag`.

### Admin (`Authorization: Bearer <ADMIN_SECRET>`)

```text
GET    /v1/admin/blobs                              list blobs with entry count, size and connection count
POST   /v1/admin/blobs                {name}        create blob
DELETE /v1/admin/blobs/:blob                        delete blob, its entries and its connections
POST   /v1/admin/blobs/:blob/connections {label}    connect; returns the token once and the install command
GET    /v1/admin/connections                        list connections (id, label, blob, created, last used)
DELETE /v1/admin/connections/:id                    revoke connection
```

The connection response includes `install_command`, which contains a secret. Keep it out of shell history: use a leading space with `HISTCONTROL=ignorespace` or `ignoreboth`, or delete the history line.

### Other routes

```text
GET    /admin           admin console (HTTP Basic auth, password = ADMIN_SECRET)
GET    /install.sh      install script (public, contains no secrets)
POST   /mcp             MCP endpoint for the token's blob
GET    /healthz         liveness
```

## MCP

- One MCP server per connection, so one per blob on each machine. The token decides the blob; no tool takes a `blob` argument, so agents never choose where to save.
- Tools: `list_entries`, `read_entry`, `write_entry`, `append_entry`, `delete_entry`, `search`. The server instructions name the blob.
- Built on `@modelcontextprotocol/server` 2.4.0 `createMcpHandler` in stateless mode, serving both the 2026-07-28 protocol and the 2025-era stateless fallback.
- Auth is the connection token as a static bearer header. No OAuth.
- Read tools carry `readOnlyHint`; `delete_entry` carries `destructiveHint`. Domain errors (`CONFLICT`, `NOT_FOUND`, ...) return as tool results with `isError: true` and `structuredContent.error`.
- MCP and HTTP call the same service layer (`src/service.ts`).

## Connecting a machine to a blob

A blob's **Connect** action in the console asks for a label and returns a one-liner:

```sh
curl -fsSL https://<worker>/install.sh | sh -s -- lb_<id>_<secret>
```

The script verifies the token against `/v1/blobs`, which also names its blob, then registers an MCP server named `liteblob-<blob>` at user scope in Claude Code and Codex, if each is installed. It replaces an existing entry for the same blob and leaves other `liteblob-*` entries alone, so one machine can hold several blobs.

## Admin console

One server-rendered HTML page, no framework, no build step, no client-side JavaScript beyond what forms need. It lists blobs (create, connect, delete) and connections (revoke). Connecting shows the install command once. Deleting and revoking go through a confirmation page. State-changing requests check that `Origin` matches the Worker's origin.

## Deploy

- The Worker lives at the repository root so the "Deploy to Cloudflare" button can deploy it. The button needs a **public** repository; until then, deploy with `npm run deploy`.
- `.dev.vars.example` declares `ADMIN_SECRET`, so the deploy flow prompts for it. `package.json` describes it under `cloudflare.bindings`.
- Durable Object migrations are declared in `wrangler.jsonc`.

## Stack

TypeScript 7, Wrangler, Hono for routing, Zod 4 for input validation, Biome for format and lint. Node comes from the workspace-root mise config. No unit tests unless a check cannot be expressed end to end.

## E2E acceptance gates

Scripts in `tests/e2e/` run against `wrangler dev` or a deployed URL (`LITEBLOB_URL`).

**Gate A, local (`wrangler dev`):**

1. Admin creates a blob and a connection; the token works for that blob only, and the admin secret does not work as a connection token (and vice versa).
2. Write, read, list, search, append, delete, and export through HTTP and through MCP (official MCP client) give the same results.
3. Two concurrent writes with the same `expected_version`: exactly one succeeds, the other gets `CONFLICT`.
4. Fifty concurrent appends to one entry: all fifty lines present.
5. Revoked, unknown, and malformed tokens get `401`. Unknown blob gets `404`.
6. Deleting a blob removes its data; re-creating the name starts empty.
7. Size and path limits are enforced.

**Gate B, deployed:**

1. Deploy from a clean checkout with `npm run deploy`; smoke check passes.
2. `install.sh` configures Claude Code and Codex on this machine.
3. Two separate Claude Code sessions share a blob: session 1 writes a plan, session 2 finds it by search, reads it, and appends progress; session 1 sees the update.
4. Data survives a redeploy.

**Gate C, one-click:** the Deploy to Cloudflare button deploys a working instance (requires a public repository).

## Out of scope

Orgs, multiple users, roles, per-blob permissions, OAuth, real-time updates, version history, binary content, R2, import, rate limits, and syncing entries to local files.
