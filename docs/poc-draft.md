# Liteblob POC (draft for review)

**Status:** Draft. Answer the open questions at the end, then rename to `poc.md`.
**Date:** 2026-11-11
**Supersedes for the POC:** the broader vision in [thoughts.md](thoughts.md), which stays as background only.

## The idea

A **blob** is durable storage that any agent session can attach to. Agents read and write it while they work, and the same blob can be shared with other agents and sessions. Each blob is one Cloudflare Durable Object.

No product features from Notion, Linear, Atlassian, or similar tools. No schema: people and agents create whatever they want inside a blob.

## What the POC proves

Two independent agent sessions attach to the same blob, write and read each other's work, search it, and never silently lose a write. The blob outlives both sessions.

## Model

A blob is a small set of **text entries addressed by path**, like a tiny filesystem:

```text
notes/plan.md
state/progress.json
log/session-2026-11-11.md
```

- Entry content is UTF-8 text (Markdown, JSON, plain text). No binary.
- Paths: up to 512 bytes, characters `a-z A-Z 0-9 . _ - /`, no leading `/`, no `.` or `..` segments.
- Entry size limit: 1 MiB (product guardrail; the platform row limit is 8 MB).
- Every entry has a `version` that increments on each change.

## Core components (in scope)

| Component | Responsibility |
|---|---|
| **Worker** | Blob creation, token check, routing to the blob's DO, MCP endpoint, plain HTTP API |
| **Blob DO** (one per blob, SQLite) | Entries, versions, FTS index, hashed tokens. All writes in `transactionSync` |
| **Search** | SQLite FTS5 over path and content, returns paths and snippets |
| **Access** | Per-blob read token and write token. Sharing a blob = handing over a token |
| **MCP** | Six tools over the same service the HTTP API uses |
| **E2E checks** | Scripts against `wrangler dev` and a deployed Worker; final check uses two real Claude Code sessions |

### Blob DO schema

```sql
CREATE TABLE entries (
  path TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',  -- informational label, not identity
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE entries_fts USING fts5(path, content, tokenize='unicode61');

CREATE TABLE tokens (
  hash TEXT PRIMARY KEY,      -- SHA-256 of the secret, never the secret itself
  access TEXT NOT NULL,       -- 'read' | 'write'
  created_at TEXT NOT NULL
);
```

FTS rows are written in the same transaction as `entries`. Deleting an entry deletes the row (no soft delete in the POC).

### Tokens and routing

- Token format: `lb_<blobId>_<secret>`. The Worker extracts `blobId`, routes to `idFromName(blobId)`, and the DO checks the secret's hash against `tokens`.
- `read` tokens allow list, read, search. `write` tokens also allow write, append, delete.
- A wrong or unknown token gets the same 401 whether or not the blob exists.

### Operations

| Operation | Behavior |
|---|---|
| `list(prefix?, cursor?, limit?)` | Paths with version, size, `updated_at`. Max 200 per page |
| `read(path)` | Content and version. Missing = not found |
| `write(path, content, expected_version?)` | Create or replace. With `expected_version`, mismatch returns `CONFLICT` and the current version. `expected_version: 0` means "must not exist" |
| `append(path, text)` | Appends to the entry, creating it if missing. Never conflicts, so many agents can log to one entry |
| `search(query, limit?)` | FTS5 match, returns path, version, snippet. Max 50 results |
| `delete(path, expected_version?)` | Removes the entry. Same conflict rule as `write` |

### HTTP API

```text
POST   /v1/blobs                         create blob -> { blob_id, read_token, write_token }
GET    /v1/blobs/:id/entries?prefix=     list
GET    /v1/blobs/:id/entries/<path>      read (ETag = version)
PUT    /v1/blobs/:id/entries/<path>      write (If-Match = expected version)
POST   /v1/blobs/:id/entries/<path>:append
DELETE /v1/blobs/:id/entries/<path>      delete (If-Match optional)
GET    /v1/blobs/:id/search?q=           search
GET    /v1/blobs/:id/export              all entries as NDJSON
POST   /mcp                              MCP endpoint, blob chosen by token
```

### MCP

- Tools: `blob_list`, `blob_read`, `blob_write`, `blob_append`, `blob_search`, `blob_delete`. Underscores, because the Claude and OpenAI APIs reject dots in tool names.
- Stateless Streamable HTTP via `@modelcontextprotocol/server` (implements spec 2026-07-28, with 2025-era client compatibility). Pin the exact version when scaffolding.
- Auth is a static bearer header, which Claude Code supports without OAuth:

  ```sh
  claude mcp add --transport http liteblob https://<worker>/mcp \
    --header "Authorization: Bearer lb_<blobId>_<secret>"
  ```

- Read and search tools carry `readOnlyHint`. Kernel errors return as tool results with `isError: true`.

### Stack

TypeScript, Wrangler, SQLite-backed DO, `@cloudflare/vitest-plugin` only where a test is cheaper than an E2E script. Tool versions via mise at the workspace root. Same conventions as Litegit.

## Out of scope for the POC

- Orgs, users, roles, per-entry permissions, OAuth
- Object types, typed relations, graph queries
- Views, web UI, boards
- Jev or any AI placement
- R2, images, video, binary content
- Realtime subscriptions
- Version history and audit log
- Import (export is in, because it is trivial)
- Rate limits and quotas beyond size limits

## E2E acceptance checks

1. Create a blob over HTTP; receive read and write tokens.
2. Write, read, list, search, append, delete through HTTP and through MCP; results match.
3. Two concurrent writes with the same `expected_version`: one succeeds, one gets `CONFLICT`.
4. Fifty concurrent appends to one entry: all fifty lines present.
5. Read token cannot write; a token for blob A cannot touch blob B; garbage token gets 401.
6. Deployed Worker: two separate Claude Code sessions attach the same blob. Session 1 writes a plan; session 2 finds it by search, reads it, and appends progress; session 1 sees the update.
7. Data survives Worker redeploy.

## Open questions

1. **Data shape:** text entries by path (proposed), or one document or log per blob?
2. **Sharing:** per-blob read and write bearer tokens (proposed), or identity-based access?
3. **Concurrency:** last write wins by default with optional `expected_version` and `append` (proposed), or always require `expected_version` on write?
4. **Who can create blobs:** anyone who can reach the Worker, or only holders of a deploy-level admin secret (proposed, to avoid abuse of a public URL)?
5. **Several blobs in one session:** one MCP server entry per blob (proposed, simplest), or one server with a `blob` argument on every tool and a token per blob?
6. **Token rotation and revocation:** needed in the POC, or later?
7. **History:** is keeping the previous versions of an entry needed in the POC, or is the current version enough?
8. **Deletion of a whole blob:** needed in the POC?
