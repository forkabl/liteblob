# Liteblob

> **A shared, permissioned organizational state kernel. One source of truth; many personalized applications; first-class agent access.**

**Status:** Implementation specification for a coding agent (v0/MVP)  
**Last updated:** 2026-11-09  
**Primary stack:** TypeScript, Cloudflare Workers, SQLite-backed Durable Objects, R2 for media, MCP, SQLite FTS5  
**Product name:** **Liteblob**

---

## 0. Instructions to the coding agent

Build a working, minimal version of Liteblob from this document. Optimize for a **small, correct core**, not maximal features or abstract extensibility.

1. **Start with the state kernel** and its automated tests, then HTTP, MCP, and a minimal UI. See §14 for the implementation sequence.
2. **Do not add** Postgres, Redis, Kafka, a graph database, a vector database, a VM, or R2 for Markdown. A single SQLite-backed Durable Object per organization is the initial database.
3. **Do not invent additional organizational object types or file formats.** Use the governed registry described below.
4. **Treat security and correctness as part of v0**: org isolation, permissions on every read/write/search/edge, optimistic concurrency, idempotency, and exportability.
5. Keep the core operations (`describe`, `get`, `query`, `search`, `mutate`) transport-independent. HTTP and MCP must share the exact same application service.
6. Jev is an **optional, asynchronous classifier** for suggesting *logical placement* and links. It must never decide physical storage, access grants, or other security-sensitive policy.
7. Implement one vertical slice end to end before any advanced indexing or UI generation: create document → suggest space → link task/comment → query in different views → use the same operations through MCP.
8. Mark explicitly any design decision or external API assumption that requires verification. Prefer small interfaces/adapters over guessing.

**Definition of MVP done:** Two authenticated users in the same organization can create and edit Markdown-backed objects; attach allowed images/videos through R2; link objects; receive permission-filtered FTS/graph results; access the same state through HTTP and MCP; render at least two views of the same query; and export/import a complete organization. An unauthorized user cannot infer private data through any endpoint.

---

## 1. The idea

Organizations currently maintain the same facts across applications such as Notion, Linear, Slack, spreadsheets, and bespoke dashboards. People repeatedly translate work into the structure required by each tool. The result is duplication, stale status, and organizational fatigue.

**Liteblob inverts the model:**

- The **organization owns one logical, durable, permissioned state graph**.
- People and agents create **objects**, connect them through **typed relations**, and change them through **validated operations**.
- All native rich text is **Markdown**; structured operational fields stay in typed JSON/SQL columns.
- Binary **images and videos live in private R2**, addressed through stable, permission-checked Liteblob asset URLs.
- Each person sees a **custom view** (board, table, document explorer, CLI/TUI, future agent-generated UI) over the *same* canonical objects.
- Agents access the same underlying capabilities through **MCP**, with the same identity and permissions as human clients.
- Organization can be **discovered after creation**, not required upfront: Jev may recommend where a document belongs and which existing objects it relates to.

**One-line thesis:** Liteblob is a portable organizational memory and coordination substrate, independent of its presentation layer.

### Important distinctions

- **Not a general-purpose filesystem:** Only governed object types and an explicit native content/media allowlist exist.
- **Not a Notion/Linear clone:** A task board and a document wiki are just two views of shared state.
- **Not an unstructured blob:** Every entity has identity, type, metadata, revisions, provenance, relationships, and permissions.
- **Not agent-autonomous governance:** Models can suggest associations, not redefine canonical truth or authorize themselves.
- **Not a synchronous replacement for existing SaaS on day one:** External integrations can first be read-only/reference-oriented. GitHub remains source of truth for its own commits and pull requests.

### Product principles

1. **One fact, many views.** No independent per-view copies of operational truth.
2. **Small set of primitives, governed types.** Flexibility in fields/relations and views, not uncontrolled schema proliferation.
3. **Graph-first, not folder-first.** A document can be relevant to multiple spaces; its primary home is a convenience, not its identity.
4. **Human-readable content, machine-queryable metadata.** Markdown bodies + typed state.
5. **Secure by default.** Least privilege applies to search, edges, assets, subscriptions, and agents.
6. **Simple to operate.** One Worker + one DO per org + R2 only for binary assets.
7. **Exportable and portable.** Organization should never become irretrievable because of Cloudflare-specific storage.
8. **Progressive intelligence.** First use deterministic search; use Jev for bounded probabilistic decisions; defer vector/graph-specialist infra.

---

## 2. High-level architecture

```text
  Human browser / CLI / TUI         AI agents / MCP clients
             |                               |
             +---------------+---------------+
                             |
                   Cloudflare Worker
             Auth | HTTP API | MCP | Routing
                             |
             org_id -> Durable Object ID
                             |
             +-------------------------------+
             | Organization Durable Object   |
             | SQLite-backed (one per org)   |
             |-------------------------------|
             | Objects + Markdown bodies     |
             | Typed relations / graph       |
             | Members, groups, grants       |
             | Types / saved views           |
             | Events + idempotency          |
             | SQLite JSON + FTS5            |
             | Jobs / placement suggestions  |
             +-------------------------------+
                      |              |
            R2 private media     Jev API (optional)
          images/videos only     logical placement hints
                      |
            Stable /assets/:id URLs
            authenticated via Worker
```

### Responsibilities

| Component | Owns | Does NOT own |
|---|---|---|
| Gateway Worker | Auth, tenant routing, HTTP/MCP transport, asset delivery, rate limits | Business rules or authoritative org state |
| Organization DO + SQLite | Canonical objects, Markdown, edges, grants, history, FTS, transactional writes | Large binary media |
| Private R2 bucket | Image/video bytes under opaque, immutable keys | Authorization decisions, Markdown documents, canonical graph |
| Jev adapter | Probabilistic placement/link suggestions | Physical storage selection, permissions, object-type creation |
| View renderer | Queries and declarative presentation | Independent copies of data or bypassable writes |

**Initial tenancy:** one DO per organization, keyed by stable opaque `org_id`; no sharding or cross-org graph joins in v0. DOs provide per-organization transactional coordination. The DO should be invoked internally by the Worker and should not trust client-supplied principal claims.

**Physical placement is deterministic:** Markdown, metadata, edges, grants, and history → DO SQLite. Allowed media bytes → R2. Jev only chooses/suggests **logical space or relationship**.

---

## 3. Domain model: seven kernel primitives

The *kernel* has seven concepts. Business objects such as tasks and documents are composed from these; they are not separate storage engines.

| Primitive | Meaning | Canonical representation |
|---|---|---|
| **Object** | Identity, type, title, structured fields, optional Markdown body | `objects` |
| **Relation** | A typed directed link between two objects | `edges` |
| **Asset** | Immutable uploaded image/video with verified metadata | `assets` metadata + R2 bytes |
| **Type** | Governed object schema and allowed fields/relations | Built-in code registry initially; extensible later |
| **Event** | Immutable record of a committed change, actor, and timestamp | `events` |
| **Permission** | Identities, memberships, groups, grants, visibility | `memberships`, `grants` (+ groups later) |
| **View** | Saved query + a renderer configuration | Object of built-in type `view` |

### Built-in organizational types (finite, explicitly allowlisted)

| Type | Purpose | Example required fields |
|---|---|---|
| `space` | Project/team/topic grouping; may contain overlapping objects | `title` |
| `person` | Profile of a collaborator (not a substitute for auth identity) | `title`, optional `user_id` |
| `group` | Collection of people for collaboration/access | `title` |
| `work_item` | Task, bug, request, milestone | `title`, `status` |
| `document` | Note, specification, proposal, knowledge page | `title`, Markdown body |
| `message` | Comment, reply, discussion content | Markdown body |
| `decision` | Selected approach with context/rationale | `title`, optional `status` |
| `view` | Saved query + declarative layout | `title`, `fields.query`, `fields.presentation` |

Notes:

- `asset` is a **kernel primitive** with metadata in a dedicated table, not a user-authored document format. Optionally expose its metadata as read-only object-like responses.
- Types `person` and `group` are organizational records. Actual auth principals and memberships must be represented separately; never infer access merely from a writable profile field.
- The type registry is **closed in v0**. Agents may set allowed fields, not invent `type = whatever`.
- A later version may support admin-reviewed custom types through schema versions; this is out of scope for MVP.
- A `message` is an editable object; an `event` is audit history. Never confuse them.
- **Avoid mandatory hierarchies.** A `document` can relate to multiple `space` objects without duplication.

### Initial relation registry

- `belongs_to`: object → space (zero or more allowed; optionally one `primary` edge)
- `assigned_to`: work_item → person
- `comments_on`: message → any allowed content object
- `replies_to`: message → message
- `references`: any ordinary content object → any visible linkable object
- `blocks`: work_item → work_item
- `depends_on`: work_item → work_item
- `decides_for`: decision → work_item / document / space
- `member_of`: person → group / space (**informational only**, not automatically an authorization grant)

Validate relation name, endpoint types, and actor's ability to read/link both endpoints. Specify directionality and enforce no duplicate exact edge; prevent self-edges for `blocks`/`depends_on`. Return only relations whose *both endpoints* are visible to the querying principal.

### Example object

```json
{
  "id": "obj_01J...",
  "type": "work_item",
  "title": "Implement payments API",
  "fields": { "status": "in_progress", "priority": "high" },
  "body": "## Notes\n\nUse the billing service...",
  "body_format": "markdown",
  "visibility": "space",
  "version": 3,
  "created_by": "usr_123",
  "created_at": "2026-11-09T10:00:00Z",
  "updated_at": "2026-11-09T10:05:00Z"
}
```

`body_format` is fixed to `markdown` when body is present; it is not a selectable arbitrary format. A comment is a `message` object with a `comments_on` edge to its target. A decision links to the project/task/document it informs.

---

## 4. Format and content policy

### Native authored content

- **Only Markdown** (`text/markdown`, UTF-8) for authored long-form text. Store as `objects.body` in SQLite.
- Structured fields (`status`, `priority`, due dates, layout data, type metadata) are JSON or real columns, **not parsed from prose**.
- Enforce an initial **256 KiB UTF-8 body limit** per object (a product guardrail, not a platform limit). Make configurable later.
- Sanitize Markdown rendering: raw HTML disallowed or stripped; prevent script execution and unsafe `javascript:` links. Never execute code fences.
- Link to objects using stable IDs/URLs, not an assumed directory path.
- Avoid ordinary arbitrary file creation (`.docx`, `.zip`, `.exe`, `.html`, etc.). Their appearance in an import should yield an explicit unsupported-format result, not opaque native blobs.

### Images/videos

Allow v0 uploads of:

- Images: `image/png`, `image/jpeg`, `image/webp` (suggested max 10 MiB).
- Videos: `video/mp4`, `video/webm` (suggested max 250 MiB; make these policy constants).

All image/video **bytes** live in private R2; only metadata and authorization-relevant references live in the org DO. Keep R2 keys immutable and opaque, e.g. `org/<opaque-org-id>/assets/<asset-id>/<random-or-hash>`.

Markdown can reference **stable Liteblob endpoints**, not public R2 URLs:

```md
# Payment migration

![Architecture diagram](/api/assets/ast_abc123)

[Watch demo video](/api/assets/ast_def456)
```

The frontend may render known video asset links with an embedded player. URLs do not grant access; read authorization is enforced when each asset is requested. If serving through short-lived signed R2 URLs, they must be narrow, expiring, and issued only after authorization. Do not make the R2 bucket public.

**No PDFs in v0.** Later, PDF can be an imported/reference attachment in R2 with extracted Markdown for search, without becoming a native editable file format. SVG/GIF and arbitrary media are deferred pending sanitization/security policy.

### Asset upload lifecycle

1. `POST /v1/assets/uploads` with declared name, MIME, and size. Worker authenticates and asks org DO to authorize/create a `pending` asset record.
2. Return a short-lived scoped upload mechanism (presigned R2 PUT or multipart where appropriate). Client uploads directly to R2; never route large bytes through the DO.
3. Client calls `POST /v1/assets/:id/complete` (idempotent). Server verifies object exists, expected size/hash if provided, detected type/signature, and policy; mark `ready` in DO only after verification.
4. Authorized writer inserts `/api/assets/:id` into Markdown or links the asset as a reference.
5. Pending uploads expire; an idempotent cleanup process removes orphaned R2 objects. Immutable keys prevent overwrites. Assets with no references can be garbage-collected after a retention window (subject to audit/hold rules).

**Non-atomic boundary:** R2 upload and SQLite commit cannot be one distributed transaction. Use `pending → ready` states, idempotency keys, immutable keys, and explicit cleanup. Media is visible only in `ready` state and to authorized principals.

**Security:** inspect actual content signatures, do not trust file extension or declared MIME, enforce size/quotas, limit upload URL scope, block HTML/SVG execution paths, serve correct headers, and consider malware scanning/moderation as a later production gate.

---

## 5. Canonical SQLite schema (starting point)

This schema is illustrative and should be tightened with CHECK constraints, indices, migrations, and code-level validators. It is intentionally small. One DO's SQLite database belongs to **one organization**, so tenant IDs need not be repeated in every table. The Worker must route to the correct DO based on a verified organization membership.

```sql
CREATE TABLE IF NOT EXISTS objects (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '{}',
  body_md TEXT,
  visibility TEXT NOT NULL DEFAULT 'private',
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_objects_type ON objects(type, deleted_at);
CREATE INDEX IF NOT EXISTS idx_objects_owner ON objects(owner_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_objects_updated ON objects(updated_at);

CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES objects(id),
  relation TEXT NOT NULL,
  target_id TEXT NOT NULL REFERENCES objects(id),
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_id, relation, target_id)
);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id, relation);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id, relation);

CREATE TABLE IF NOT EXISTS memberships (
  principal_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id),
  principal_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(object_id, principal_id, capability)
);
CREATE INDEX IF NOT EXISTS idx_grants_object ON grants(object_id, principal_id);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  op TEXT NOT NULL,
  object_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT,
  r2_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ready_at TEXT
);

CREATE TABLE IF NOT EXISTS idempotency (
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(actor_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  last_error TEXT,
  run_after TEXT,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS object_fts USING fts5(
  object_id UNINDEXED,
  title,
  body,
  tokenize='unicode61'
);
```

### Important implementation clarifications

- **FTS is a derived index**, maintained in the *same SQLite transaction* as changes to `objects`. Do not let an FTS row become visible before its object commit. Documented SQLite FTS5 support is available in SQLite-backed DOs.
- Add indexes on frequently queried JSON paths only after inspecting query workload; v0 can filter indexed columns and a few known fields.
- Soft-delete objects (`deleted_at`), remove from active FTS, and filter deleted objects from every query. Restrict or reject edges pointing to deleted targets.
- The event log records a complete enough typed change payload for auditing/replay (including body changes or version references); do not log secret tokens or raw credentials. Current `objects` rows remain the source of truth in v0—**not full event sourcing**.
- Store SQL access behind a repository/service layer; do not construct SQL from arbitrary query strings. Use parameterized SQL, a validated allowlist of operators/fields, and bounded graph traversals.
- `memberships.role` and `grants.capability` use coded allowlists, e.g. `owner/admin/editor/viewer` and `read/write/share`; update these through protected admin operations, never by editing a `person` object.
- Add group-based grants only if needed for multi-user MVP; otherwise use organization roles plus direct per-object grants, and keep logical `group` objects informational until proper group membership authorization is implemented.
- Asset access should be tied to an explicit asset grant or a well-defined associated-object policy. Do **not** assume that anyone knowing an asset ID can read its bytes. For simplicity, v0 can copy visibility/owner at upload and optionally grant access on attachment with explicit validation.
- Type/view definitions as `objects` are legitimate, but only admins may edit shared view/type policy. Built-in type definitions live in code during MVP.
- Enforce foreign key constraints if supported in target DO SQLite runtime; independently validate referential integrity in the kernel for deterministic errors.

### Versioned mutations

Every object update requires an `expected_version`. In one transaction:

1. Confirm user authorization and type/schema validation.
2. Compare current version against `expected_version`; return conflict if mismatched.
3. Apply the patch; increment version.
4. Update graph edges and FTS rows, if affected.
5. Append event(s) and record the idempotent response.
6. Commit, then notify subscribers after commit.

For multi-object `mutate`, apply every operation atomically inside the one org DO. If any operation fails validation/conflict/ACL, roll back all of it. Avoid awaiting network calls inside a SQLite transaction.

---

## 6. Security and permission model

### Tenancy and identity

- Identity provider authenticates humans; API tokens/OAuth represent delegated user principals for agents. No agent gets organization-wide superuser access by default.
- Worker derives `principal_id` and authorized `org_id` from **verified credentials**. Never trust a `user_id`, `org_id`, role, or grant passed by the client as identity.
- Worker routes to `env.ORG_STATE.idFromName(orgId)` (or another deterministic opaque mapping). DO revalidates authenticated internal claims and organization membership before reading/writing.
- Org administrators manage invites and roles. Cross-organization queries are not supported in v0.

### Simple v0 policy

- Roles: `owner`, `admin`, `editor`, `viewer`.
- Visibility: `private`, `organization`, `space` (requires a defined membership/grant policy; until implemented, treat space-only visibility as private, not permissive).
- A user may read an object only when an active membership plus visibility or explicit grant allows it.
- Writing additionally requires editor/admin capability (or direct object-level write grant), not just readable visibility.
- Creating an object is permitted only for authorized members and types; the creator owns it by default.
- Changing permissions/sharing requires explicit `share` or admin permission.
- Logical associations **do not automatically escalate permissions**. A private document linked to a public project stays private.

### Permission checks must apply to

- Direct `get`, `query`, `search`, previews, snippets, and aggregations.
- Every graph edge and expanded destination: never reveal hidden target IDs/titles through traversals.
- FTS results and counts; no leaked hidden-document hit counts.
- View execution: saved view definition never grants access to underlying objects.
- SSE/WebSocket subscriptions and event streams; filter events by the requesting principal at delivery time.
- Asset upload, finalize, read, sharing, and deletion.
- Jev candidate generation and external-data submission: candidates must be authorized; private content must not be transmitted to a third party without an explicit org policy/opt-in.
- MCP tools, with the **same** authorization service as the HTTP API.

Do not allow raw SQL from clients or agents. Avoid arbitrary graph fan-out, excessively large result sets, and unbounded expensive searches. Apply rate limits and per-org quotas at the gateway.

---

## 7. Query and mutation protocol

Design a backend-independent **typed JSON DSL**. The client never knows whether Liteblob uses DO SQLite, dedicated SQLite, or another store.

### Core operations

| Core operation | Responsibilities |
|---|---|
| `describe` | List allowed types, relation types, field schemas, query operators, and capabilities |
| `get` | Retrieve an authorized object by ID with optional bounded relation expansion |
| `query` | Typed filters, sorting, pagination, selected relation traversals |
| `search` | Full-text (FTS5) search, permission-filtered results/snippets |
| `mutate` | Atomic create/update/delete/link/unlink and safe administrative mutations |
| `subscribe` | Realtime authorized change feed over HTTP/WebSocket, **not** a required generic MCP tool |

### Examples

Query:

```json
{
  "type": "work_item",
  "where": { "status": { "eq": "blocked" } },
  "include": ["assigned_to", "belongs_to"],
  "order_by": [{ "field": "updated_at", "direction": "desc" }],
  "limit": 50,
  "cursor": null
}
```

Mutation:

```json
{
  "idempotency_key": "client-req-01J...",
  "operations": [
    {
      "op": "create",
      "client_id": "draft1",
      "type": "document",
      "title": "Billing migration plan",
      "body_md": "# Billing migration plan\n\nEvaluate providers.",
      "fields": {}
    },
    {
      "op": "link",
      "source": "$draft1",
      "relation": "belongs_to",
      "target": "obj_space_payments"
    }
  ]
}
```

Update:

```json
{
  "idempotency_key": "client-req-01K...",
  "operations": [{
    "op": "update",
    "id": "obj_123",
    "expected_version": 4,
    "patch": { "fields": { "status": "done" } }
  }]
}
```

**Contract decisions:**

- Max 100 results/page; opaque cursor. Max graph traversal depth 2 in v0.
- Allowlist query fields and operators (`eq`, `in`, `contains`, `gte`, `lte`, etc.) by type and field shape. Always bound work.
- Assign server-generated immutable IDs; client aliases only resolve within a single mutation batch.
- Version mismatch → stable `CONFLICT` error including current version but not hidden data.
- Same idempotency key + identical request returns original result; same key + changed request returns `IDEMPOTENCY_CONFLICT`.
- `delete` = soft delete and audit. Physical purge deferred and admin-only.
- All timestamps UTC, ISO 8601. Every returned result can carry a state revision/event sequence for consistent subscriptions.

### Suggested HTTP API

```text
GET    /v1/orgs/:orgId/schema
GET    /v1/orgs/:orgId/objects/:id
POST   /v1/orgs/:orgId/query
POST   /v1/orgs/:orgId/search
POST   /v1/orgs/:orgId/mutate
GET    /v1/orgs/:orgId/events/stream  [authorized SSE / later]
POST   /v1/orgs/:orgId/assets/uploads
POST   /v1/orgs/:orgId/assets/:id/complete
GET    /v1/orgs/:orgId/assets/:id
GET    /v1/orgs/:orgId/export
POST   /v1/orgs/:orgId/import             [admin-only; optional initial CLI]
POST   /mcp                            [remote MCP transport]
```

Route structure can be simplified, but auth, request/response schemas, and service methods must be shared across transports.

---

## 8. MCP architecture

MCP is a **transport/adapter for the kernel**, not an alternative state store or permission layer.

Expose exactly five named tools in v0:

```text
state.describe
state.get
state.query
state.search
state.mutate
```

Tool inputs and outputs mirror the typed core service schemas. Do not expose `sql.exec`, direct R2 access, raw org dumps, or a generic arbitrary code execution tool. Tools are scoped to an authenticated organization and user.

Suggested resources (optional for v0):

- Read-only schema/type metadata resources.
- Authorized individual objects as resources, with stable Liteblob URIs.

**Transport:** Use the current MCP Streamable HTTP specification supported by the selected SDK (the 2026 draft revision differs from older HTTP+SSE/session examples). Implement proper authentication and `Origin` validation for network-exposed endpoints. For production remote clients, follow the current MCP OAuth/authorization guidance; dev-only tokens must not accidentally become production public credentials.

**Write controls:** Even an authenticated agent must pass schema validation, ACL, optimistic concurrency, and idempotency checks. The MCP tool description should warn about consequential mutations; user approval may be enforced by clients or a server-side policy for high-impact operations.

**Subscriptions:** Start with regular HTTP SSE or hibernatable DO WebSockets; filter per principal. Don't pretend that an arbitrary long-lived `state.subscribe` MCP tool is guaranteed portable across clients.

---

## 9. Jev: intelligent placement, not infrastructure placement

A core user experience is creating a new document **without selecting a folder/project**. Liteblob first stores it safely, then offers possible logical homes and relationships.

### Policy

1. Save new object in an unorganized **inbox** state/space owned by creator (no mandatory `belongs_to` edge).
2. Use FTS5, titles, explicit metadata, and existing edges to retrieve a small set of **authorized candidate spaces and related objects**.
3. If organization opted in to external classification, send a compact, redacted state and candidate labels/descriptions to Jev via a server-side adapter.
4. Jev returns a **bounded choice with probabilities** and optional related classification questions.
5. Record suggestions (candidate IDs, scores, model version, input fingerprint, decision time) in jobs/event metadata, not as authoritative relationships.
6. In v0, require user review to apply the selected `belongs_to`/`references` links. Once calibrated, low-risk auto-placement can be gated by both absolute score and top-two margin; never allow Jev to grant access or share content.
7. When Jev fails, times out, or has ambiguous probabilities, keep the object in inbox; the user's save succeeds regardless.

### Example provider request (verify against configured provider docs)

```http
POST https://jev-ai.org/api/v1/systemone/
Authorization: Bearer <server-side JEV_API_KEY>
Content-Type: application/json
Idempotency-Key: <stable-key>
```

```json
{
  "model": "jev-1.13",
  "state": {
    "title": "Payment gateway migration proposal",
    "excerpt": "Comparing Stripe and Razorpay for billing checkout.",
    "candidates": ["payments", "billing", "engineering", "inbox"]
  },
  "questions": {
    "primary_space": {
      "type": "choice",
      "instructions": "Choose the best logical home; use inbox if none fit.",
      "criteria": {
        "payments": "Payment integrations and gateways",
        "billing": "Billing operations and invoices",
        "engineering": "General engineering platform",
        "inbox": "No clearly appropriate space"
      }
    }
  }
}
```

This is a **logical organizational placement** request; backend storage is already chosen: Markdown in DO, media in R2. Never ask Jev where to physically store files.

Jev provider interfaces may differ (`jev-ai.org` and other independent services exist). Use `JEV_BASE_URL`, `JEV_API_KEY`, a typed provider adapter, and tests with mocked responses. Observe provider-specific maximum questions/options and retry/error contracts. Do not hard-code assumptions about the response shape without parsing against documentation. Keep secrets only in Worker bindings, never client-side or in logs.

### Later Jev capabilities

- Recommend links (`references`, `belongs_to`, perhaps `decides_for`).
- Suggest document vs decision vs work item **from existing allowed types only**.
- Rank ambiguous candidates and route to human review.
- Calibrate accuracy from user corrections. Track precision of suggestions rather than trusting self-reported provider confidence.

**Privacy rule:** Jev is a third-party processor. Only send organizational content when organization policy permits it; redact secrets/PII and minimize input. No invisible exfiltration of private documents.

---

## 10. Views and personalized presentation

A **view** is an object containing a validated query and presentation configuration, not independent business data.

```json
{
  "type": "view",
  "title": "My blockers",
  "fields": {
    "query": {
      "type": "work_item",
      "where": { "status": { "eq": "blocked" } },
      "limit": 50
    },
    "presentation": {
      "kind": "board",
      "group_by": "assigned_to",
      "columns": ["title", "priority", "updated_at"]
    }
  }
}
```

**V0 renderers:**

- **List/table** (required).
- **Board/Kanban** (required).
- Simple **Markdown document reader/editor** (required).
- Graph explorer, timeline, polished dashboard, custom TUI, and arbitrary generated React components can follow later.

A view query always runs under the viewer's current permissions. A saved view authored by an admin does *not* expose admin-accessible objects to other users.

The web UI can include a small command/query composer, object explorer, document editor, relation picker, inbox/review screen, and a view switcher. It need not mimic Notion or Linear. It should demonstrate **the same three work items shown differently to two users with no synchronization code between applications**.

**No arbitrary agent-generated executable UI in v0.** Agents may compose a constrained declarative view spec; the renderer validates it. If custom components are introduced later, run them in a sandbox with capability-scoped APIs.

---

## 11. Search, graph, and future indexing

### V0: DO SQLite only

- Structured filters via indexed columns and validated JSON fields.
- Full-text over Markdown titles/bodies with **FTS5**.
- Relationship traversals via `edges` and bounded SQL joins/recursive queries.
- Return only authorized objects/edges/snippets, never private hit counts.

### Not needed at launch

- Separate graph database.
- Vector DB, vector embeddings, semantic reranking.
- Dedicated VM with native SQLite extensions.
- Cross-org materialized views, graph sharding, streaming ETL.

### Later migration seams

Keep `SearchIndex` / `QueryService` interfaces independent of SQLite. If semantic discovery becomes necessary, add Cloudflare Vectorize or a separate service as an *optional derived index*. Keep vector index revisions and permissions aligned with canonical DO state; semantic retrieval may be eventually consistent and must not authorize new access.

If a huge organization outgrows a single DO, partition by coherent namespace/team/project with explicit cross-partition semantics. **Do not prematurely shard**: a single-org DO enables atomic graph mutations and easy joins.

---

## 12. Event history, realtime, durability, portability

### History

- Every committed mutation appends typed events with actor, operation, target, changed fields, timestamp, and sequence.
- Keep enough information for audit/history and selected restore operations. Large documents may motivate snapshot/patch compaction later.
- Comments/messages are objects, not entries in the event log.

### Realtime

- After commit, publish organization revision and authorized affected object IDs.
- Use a DO hibernatable WebSocket or an HTTP SSE endpoint; a client reconnects using a cursor/event sequence to recover missed changes.
- Reauthorize on reconnect and before sending data. Do not send raw audit payloads to ordinary viewers.
- Treat realtime as an optimization; fetching current state must always be correct.

### Backups/export

Cloudflare's point-in-time recovery is useful but **not an independent organization export**.

Provide an admin-only portable export with:

```text
liteblob-export/
  manifest.json                 # schema version, org metadata, checksums
  objects.ndjson                 # ids, types, fields, body, revisions
  edges.ndjson
  memberships.ndjson            # subject to safe export policy
  grants.ndjson
  events.ndjson                 # optional for lightweight v0 export; required for full history export
  assets.ndjson                 # logical asset metadata
  media/                         # only if full export selected; otherwise references
    <asset-id>.<extension>
```

Exports must exclude credential secrets and access tokens. Build an import validation path that verifies IDs, schema, hashes, relationships, and permissions before making data live. For the first version, a small CLI/scripted export and importer is acceptable; it must be tested, not merely described.

### Consistency model

- Within one DO, SQLite mutations are transactionally consistent.
- Media bytes in R2 plus their DO metadata use a two-phase pending/ready workflow, not a mythical distributed transaction.
- Jev suggestions/jobs are eventually consistent and **never** block the canonical write.
- Clients should use `expected_version` and revision sequence to handle concurrent edits and fresh reads.

---

## 13. Non-goals and consciously deferred features

- Arbitrary file storage / full cloud drive replacement.
- Rich-text proprietary editor formats, Office documents, PDFs as native editables, binary attachments other than allowed image/video.
- Multiple databases, bespoke index infrastructure, graph/vector DB, VMs, queues, complex microservices.
- Full event sourcing or Git-like global branching/merging.
- General workflow/automation engine; approvals beyond basic protected mutations.
- Federation/cross-org edges and distributed transactions.
- Realtime collaborative CRDT Markdown editing (initial optimistic concurrency instead).
- Arbitrary React/code generation by agents.
- Native mobile app and extensive enterprise integrations.
- AI assigning permissions, changing security policies, or creating arbitrary types.

These are roadmap possibilities, not MVP prerequisites.

---

## 14. Implementation plan / milestones

Keep phases small, independently testable, and shipped in order.

### Phase 0 — Scaffold + contracts

- [ ] Create a TypeScript monorepo with Worker, Durable Object, shared schemas/core, web app, tests, and docs.
- [ ] Use Wrangler config with SQLite migration for org DO and private R2 binding.
- [ ] Define Zod (or equivalent) schemas for every built-in type/relation, API operation, and typed error.
- [ ] Seed fixture org containing spaces, people, a handful of work items, documents, messages, decisions, and two users with different permissions.
- [ ] Document exact supported API request/response shape and authorization approach.

**Deliverable:** Local dev Worker/DO runs with schema initialization and contract tests.

### Phase 1 — Secure state kernel

- [ ] Implement `objects`, `edges`, memberships/grants, audit events, and idempotency tables.
- [ ] Implement auth → principal → verified org routing.
- [ ] `describe`, `get`, `query`, and transactional `mutate` with version checks.
- [ ] Implement permission filtering for direct reads, edges, and counts.
- [ ] Test concurrent update conflict, rollback on multi-op failure, duplicate idempotency, cross-org access denial.

**Deliverable:** Two users operate on one typed graph without silent overwrites or permission leaks.

### Phase 2 — FTS and document workflow

- [ ] Add FTS5 indexing and permissions-aware search.
- [ ] Implement Markdown create/edit/read, render sanitization, size limits, and revision history.
- [ ] Add `inbox` unplaced-object handling and manual relation creation.
- [ ] Build a minimal web explorer/document editor.

**Deliverable:** New Markdown documents are searchable and linkable without choosing a folder.

### Phase 3 — MCP

- [ ] Implement MCP Streamable HTTP with SDK/transport pinned to a current spec revision.
- [ ] Expose five state tools over the same service methods.
- [ ] Authenticate delegated identity/org and enforce the same ACL rules as HTTP.
- [ ] Add integration test with a real MCP client and a negative permission test.

**Deliverable:** Agent can inspect schemas, search, read, and safely mutate authorized organizational state.

### Phase 4 — R2 media

- [ ] Add private R2 binding and `assets` metadata.
- [ ] Upload intent, presigned/scoped upload, validation, ready/pending state, private download.
- [ ] Add stable asset URLs inside Markdown, image display, video links/embeds.
- [ ] Add orphan/expired upload cleanup and unauthorized media tests.

**Deliverable:** A document with an image and a video works; URLs are durable, assets aren't public.

### Phase 5 — Jev placement assistant

- [ ] Implement `PlacementPolicy` adapter, provider config, mocked tests, request privacy filters.
- [ ] Candidate retrieval from authorized spaces and related objects via FTS/edges.
- [ ] Background suggestions job that does not delay document save.
- [ ] Show suggested primary space/secondary links, probability distribution, accept/reject/correct UX.
- [ ] Keep audit trail of user corrections for evaluation.

**Deliverable:** User pastes an unorganized proposal; system suggests sensible logical placement without silently changing access.

### Phase 6 — Multiple views + realtime

- [ ] Save `view` objects with declarative query/presentation.
- [ ] Build table and board over the same query.
- [ ] Add authorized change feed and UI refresh or WebSocket/SSE subscriptions.
- [ ] Test two users with different views and ACL scopes observing the same authorized mutations.

**Deliverable:** Personalized presentations share one canonical state.

### Phase 7 — Portability and hardening

- [ ] Export/import manifest, objects, edges, events, grants, asset metadata, optional media.
- [ ] Implement restore tests (including ID and access integrity).
- [ ] Add rate limits, quotas, content/asset size policy, monitoring, job retries, secrets handling.
- [ ] Benchmark 100k objects, several hundred thousand edges, 10k Markdown documents, concurrent reads/writes.
- [ ] Document operational recovery, deployments, migrations, threat model, and cost assumptions.

**Deliverable:** Credible pilot-ready system, not just a demo.

---

## 15. Acceptance tests / success criteria

### Correctness and security (must pass)

- [ ] Only permitted built-in object types can be created; arbitrary `type` is rejected.
- [ ] Only Markdown is accepted as editable native body content.
- [ ] Images/videos can only be stored in R2; MIME/size policies enforced.
- [ ] Every object write increments version and creates an event atomically.
- [ ] Simultaneous edits to the same version yield one success and a conflict, not a lost update.
- [ ] Multi-op mutation failure rolls back **all** object/edge/FTS changes.
- [ ] Repeating an idempotent mutation doesn't duplicate work; changed payload with same key is rejected.
- [ ] Unauthorized users cannot retrieve objects, edges, search snippets, counts, event contents, or media.
- [ ] A saved view does not elevate a reader's permissions.
- [ ] MCP and HTTP return equivalent results and errors for the same principal.
- [ ] Jev never changes ACLs, physical storage, or allowed type registry; classification failure doesn't fail save.
- [ ] Private media is not retrievable through guessed IDs or direct public R2 URLs.
- [ ] A full organization export/import round trip maintains referential integrity and permissions.

### Experience (validate in an end-to-end demo)

1. Alice creates a Markdown proposal with no folder/project.
2. She uploads an architecture image and demo video to R2 and inserts stable asset links.
3. Jev suggests `Payments` as a logical home from authorized candidates; Alice accepts.
4. Bob discovers it through authorized search and adds a `message` comment.
5. An agent using MCP reads the proposal and creates a linked `work_item` using delegated permissions.
6. Alice sees the item in a board; Bob sees the same item in a table; both see updates reflected without manually syncing applications.
7. A third user without access fails to see the document, comment, edge, search result, or media asset.

### Product metrics (pilot)

- Number of duplicated entries avoided vs current workflow.
- Time spent categorizing/organizing a new document.
- Jev recommendation acceptance/correction rate (track by candidate cohort, not claimed confidence).
- Percentage of state operations that successfully use the generic API rather than one-off endpoints.
- p50/p95 latency for query, FTS, mutation, and first UI update; rate of conflicts and permission failures.
- Organization storage growth, DO CPU/storage usage, R2 bandwidth/media cost.

---

## 16. Architectural decisions and open questions

### Agreed defaults for MVP

| Decision | Choice | Reason |
|---|---|---|
| Canonical org metadata/state | SQLite-backed Durable Object | One transaction boundary and per-org isolation |
| Tenancy | One DO per organization | Simple graph joins, no distributed writes |
| Native body | Markdown only | Portable, readable, agent-friendly |
| Image/video bytes | Private R2 | Binary size, access, and lifecycle separation |
| Files that are authored | Governed object types | Prevent chaotic arbitrary file/type sprawl |
| Search | SQLite FTS5 | Simple, already supported |
| Graph | `edges` in SQLite | Fast enough to validate product thesis |
| Vector | None in v0 | Unproven need |
| Organization placement | Jev suggestions | Reduce manual organization without compromising correctness |
| Physical storage choice | Deterministic | Model should not choose security/durability architecture |
| MCP | Adapter over shared kernel | No separate agent backend |
| UI | Declarative saved views | Personalized without untrusted generated code |
| Concurrency | Object revisions + transactional batch | Simpler than CRDT/global event sourcing |

### Open questions (don't block initial implementation)

1. **Access semantics for spaces:** Should joining a space grant read access to every object linked to it? Start with explicit grants or simple org/private scopes; do not silently infer inheritance.
2. **Groups:** When should `group` objects become actual auth groups? Keep auth membership separate until enforcement is built.
3. **Primary home:** Should each object have exactly one primary `belongs_to` and unlimited secondary links? Start with zero-or-one marked primary, but don't require it.
4. **Jev auto-placement:** After collecting corrections, what thresholds and fallback policies yield acceptable accuracy?
5. **Media dedup:** Should SHA-256 dedup be scoped per org? Avoid cross-tenant information leaks.
6. **History retention:** How long to keep full body revisions within DO storage budget? Add compact snapshots/archive only when usage justifies it.
7. **Large orgs:** At what observed storage/CPU/query threshold should one organization be partitioned or moved onto dedicated SQLite infrastructure?
8. **External connectors:** First likely candidate is GitHub read/reference integration; never silently clone an external source of truth.
9. **Collaboration:** Do we need simultaneous CRDT editing, or is version checking enough for early teams?
10. **Portable format:** How should export pack schema versions evolve while preserving backward compatibility?

---

## 17. Suggested repository layout

```text
liteblob/
  apps/
    worker/                # HTTP gateway, auth, MCP endpoint, asset API
    web/                   # minimal object explorer + doc editor + views
  packages/
    contracts/             # schemas, error codes, API/MCP types
    core/                  # authz, validation, query, mutation services
    state-do/              # organization Durable Object + SQL migrations
    jev/                   # optional provider adapter + placement policies
    ui/                    # declarative view renderer primitives
  migrations/              # migration files/versioning strategy
  fixtures/                # canonical test organization
  tests/
    unit/
    integration/
    e2e/
    security/
  docs/
    adr/                   # design choices
    api.md
    operations.md
  wrangler.jsonc
  README.md
```

This is a suggested structure, not a mandate. Keep package boundaries simple if a monorepo would slow down the prototype.

### Suggested engineering stack

- TypeScript throughout (shared contract types).
- Cloudflare Workers, Wrangler, SQLite-backed Durable Objects.
- R2 binding for private media.
- Validation with Zod or comparable schema library.
- MCP TypeScript SDK using current Streamable HTTP transport.
- Minimal React/Vite web UI, or a simpler alternative if faster.
- Vitest + Cloudflare Workers testing runtime / end-to-end tests.
- No ORM required initially; parameterized SQL behind repository functions may be clearer for the small schema.

### Initial deliverable checklist for coding agent

The first meaningful PR should contain:

- Running Worker + org DO + migrations.
- Core object CRUD, edges, ACL, event history, version checking and idempotency.
- Tests for org isolation, ACL edge/search privacy, transaction rollback, and concurrency.
- `/schema`, `/objects/:id`, `/query`, `/search`, `/mutate` API contract.
- Seed fixture + developer README with local setup and test commands.

**Then** add MCP, Markdown UI, media, Jev, multiple presentations, and export as above.

---

## 18. Reference documentation (verify before implementing provider specifics)

- Cloudflare Durable Objects overview: https://developers.cloudflare.com/durable-objects/
- SQLite-backed DO Storage API and supported FTS5/JSON: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- Durable Objects limits (limits can change): https://developers.cloudflare.com/durable-objects/platform/limits/
- Cloudflare R2: https://developers.cloudflare.com/r2/
- MCP specification and Streamable HTTP: https://modelcontextprotocol.io/specification/
- Jev decision API (provider-specific contract; see `choice` questions): https://jev-ai.org/docs/

**As checked 2026-11-09:** Cloudflare docs describe a 10 GB limit per SQLite-backed Durable Object on Paid, a smaller Free-plan allowance, an 8 MB maximum SQL string/BLOB/row, and FTS5 support. These are provider limits, **not product targets**; Liteblob's Markdown body limit is intentionally much smaller. The coding agent must recheck current Cloudflare and MCP docs when implementing SDKs, networking, and auth.

---

## 19. Final product statement

**Liteblob lets an organization keep one shared, permissioned graph of work and knowledge. Its native content is Markdown; its images and videos are private, linked assets. Humans interact through personalized interfaces; agents use MCP; both act on the exact same canonical state. Intelligent placement helps information find context without forcing people to manually organize every new item.**

The thing to prove first is not infinite customization. It is that **different people can work in their preferred interfaces without duplicating, synchronizing, or reorganizing the same facts across tools**.
