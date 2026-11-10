# MCP research for Liteblob

Checked 2026-11-10. Scope: thoughts.md sections 6-8 (five `state.*` tools over Streamable HTTP from a Worker, delegated identity, shared ACL service).
Tags: **[V]** = verified against the cited official source on 2026-11-10. **[I]** = inferred, or based on a secondary source.

## TL;DR

1. The **current** MCP revision is **2026-07-28** (final, released 2026-07-28; RC was 2026-05-29). It is a breaking, **stateless** redesign: no `initialize`, no `Mcp-Session-Id`, no GET stream, no SSE resumability. There is no newer RC; the draft only has minor changes. [V] [versioning](https://modelcontextprotocol.io/specification/versioning), [releases](https://github.com/modelcontextprotocol/modelcontextprotocol/releases), [draft changelog](https://modelcontextprotocol.io/specification/draft/changelog)
2. Many clients in use still speak 2025-era MCP. For example, Claude Code only defaults to its 2026 runtime in some session types. Liteblob must be **dual-era**: serve 2026-07-28 natively, plus stateless 2025-11-25 fallback. SDK v2 `createMcpHandler` does both by default. [V] [Claude Code MCP docs](https://code.claude.com/docs/en/mcp), [Cloudflare handler API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)
3. Auth: the MCP server is an OAuth 2.1 resource server. It **MUST** serve RFC 9728 Protected Resource Metadata (PRM) and validate token audience (RFC 8707). Clients register through **CIMD (preferred)**. **DCR is deprecated, but you still need it** for Cursor and as a fallback. [V] [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
4. Dots in tool names are spec-legal, but the Claude API and OpenAI function names reject them, so clients rewrite them. Use `state_get`, not `state.get`. [V] [tools spec](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool-names), [Claude API](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use)
5. Use the **raw official SDK v2** (`@modelcontextprotocol/server` 2.4.x) plus **`@cloudflare/workers-oauth-provider`** 1.2.x. Do not use `McpAgent`: Cloudflare has deprecated and feature-frozen it, and the org DO already owns state. [V] [Cloudflare McpAgent](https://developers.cloudflare.com/agents/model-context-protocol/apis/agent-api/)

## 1. Spec revisions and Streamable HTTP

| Fact | Status | Source |
|---|---|---|
| Current revision is `2026-07-28`. Earlier revisions were 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05. | V | [versioning](https://modelcontextprotocol.io/specification/versioning), [GitHub releases](https://github.com/modelcontextprotocol/modelcontextprotocol/releases) |
| The draft after 2026-07-28 only bumps the CIMD reference to draft-03 and restores some `_meta` fields. Nothing breaking. | V | [draft changelog](https://modelcontextprotocol.io/specification/draft/changelog) |
| Protocol-level sessions and `Mcp-Session-Id` were removed (SEP-2567). Cross-call state goes in explicit server-minted handles passed as tool args. | V | [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) |
| `initialize` was removed (SEP-2575). Every request carries `_meta` with `io.modelcontextprotocol/protocolVersion`, `clientCapabilities` and (SHOULD) `clientInfo`. New mandatory RPC: `server/discover`. | V | [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog), [discover](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) |
| The GET stream and `resources/subscribe` were replaced by a `subscriptions/listen` POST stream. | V | [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) |
| SSE resumability (`Last-Event-ID`, event IDs) was removed. A broken stream means the client re-issues the request with a new ID. | V | [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) |
| Server-to-client requests (elicitation, sampling, roots) were replaced by MRTR: the server returns `resultType: "input_required"` and the client retries with `inputResponses` plus an opaque `requestState`. | V | [MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) |
| Every POST MUST carry `MCP-Protocol-Version` (it must equal the body `_meta` value, else `400` + `-32020 HeaderMismatch`), `Mcp-Method`, and `Mcp-Name` for `tools/call` and `resources/read`. Unknown method returns `404` + `-32601`. Unsupported version returns `400` + `-32022`. | V | [streamable-http](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) |
| Servers MUST validate `Origin` on all connections. A present but invalid Origin returns **403**. Authentication is SHOULD. | V | [streamable-http](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#security--endpoint) |
| A response is either a JSON body or a per-request SSE stream. Closing the stream means cancellation. A modern-only server answers GET/DELETE with `405` and ignores `Mcp-Session-Id` and `Last-Event-ID`. | V | [streamable-http](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#backward-compatibility) |
| A legacy (2025) client cannot talk to a modern-only server. It fails with `400` and has no fall-forward. A dual-era server MAY serve both on one endpoint. | V | [versioning matrix](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning#compatibility-matrix) |
| `tools/list` (and other list and read results) MUST carry `ttlMs` and `cacheScope` (`public` or `private`). Tools SHOULD be returned in deterministic order. The list may vary by authorization but not per connection. | V | [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#capabilities) |
| Deprecated: HTTP+SSE transport, Roots, Sampling, Logging, DCR. | V | [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog#deprecated) |
| Tasks moved out of core into the `io.modelcontextprotocol/tasks` extension (server returns `resultType: "task"`, client polls with `tasks/get`). | V | [tasks](https://modelcontextprotocol.io/extensions/tasks/overview) |

## 2. Authorization

### What a minimal compliant Liteblob must implement

As the resource server (`/mcp`):

- Return `401` with `WWW-Authenticate: Bearer resource_metadata="..."` (and optionally `scope="..."`) on a missing or invalid token. [V] [discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)
- Serve PRM (RFC 9728) with `resource` and at least one `authorization_servers` entry, at `/.well-known/oauth-protected-resource[/mcp]`. [V] [discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)
- Validate each token and its **audience** (RFC 8707). Accept only tokens issued for this resource. Never pass tokens through to anything else. Return `403` + `error="insufficient_scope"` for step-up. [V] [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#token-handling)

As the authorization server (AS):

- OAuth 2.1 with PKCE S256, advertising `code_challenge_methods_supported: ["S256"]`. [V] [Claude auth](https://claude.com/docs/connectors/building/authentication), [ChatGPT auth](https://developers.openai.com/apps-sdk/build/auth)
- RFC 8414 or OIDC discovery metadata. Clients MUST verify the metadata `issuer` matches. [V] [discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)
- RFC 9207 `iss` in authorization responses (SHOULD, expected to become MUST), with `authorization_response_iss_parameter_supported: true`. [V] [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#authorization-response-validation)
- Bind the `resource` parameter into the token. Clients MUST send it on both the authorize and token requests. [V] [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#resource-parameter-implementation)
- Client registration: CIMD (`client_id_metadata_document_supported: true`) is SHOULD. DCR is MAY and deprecated. [V] [client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)
- Rotate refresh tokens for public clients. Return `invalid_grant` for dead refresh tokens. Accept form-urlencoded at `/token`. [V] [Claude auth](https://claude.com/docs/connectors/building/authentication#token-refresh)

### How real clients connect today

| Client | Registration | Redirect | Notes | Source |
|---|---|---|---|---|
| Claude (web, Desktop, mobile, Cowork) | DCR and CIMD by default. Uses CIMD only if the AS advertises `client_id_metadata_document_supported: true` **and** `none` in `token_endpoint_auth_methods_supported`, otherwise DCR. | `https://claude.ai/api/mcp/auth_callback` | Needs a `401` to start sign-in. Uses only the first `authorization_servers` entry. Timeouts: 10 s on discovery, registration and token endpoints; 30 s on refresh. Egress from `160.79.104.0/21`. No `client_credentials`. | V [Claude auth](https://claude.com/docs/connectors/building/authentication) |
| Claude Code | Own CIMD (`https://claude.ai/oauth/claude-code-client-metadata`), DCR, or `--client-id`. Static `--header` bearer also works. | Loopback `http://localhost:<any>/callback` and `127.0.0.1`. Match ignoring the port. | Has a v1 runtime (SDK 1.x, 2025-era) and a v2 runtime (2026-07-28). v2 is the default only in some session types. | V [Claude auth](https://claude.com/docs/connectors/building/authentication#callback-urls), [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| ChatGPT | CIMD preferred, DCR supported. | `https://chatgpt.com/connector_platform_oauth_redirect` (when the AS supports RFC 9207) | Requires S256 to be advertised. Validates `iss`, `aud`, `exp`, scopes. Supports mTLS client certificates. No client_credentials or API keys. | V [ChatGPT auth](https://developers.openai.com/apps-sdk/build/auth) |
| Cursor | DCR (public client) or static client ID/secret. CIMD not documented. | `http://localhost:8787/callback` (desktop), `https://www.cursor.com/agents/mcp/oauth/callback` (web) | Supports Streamable HTTP and SSE. | V [Cursor MCP](https://cursor.com/docs/context/mcp) |

### Extensions

- **Enterprise-Managed Authorization** (`io.modelcontextprotocol/enterprise-managed-authorization`, Stable in ext-auth): the client trades an IdP ID token for an ID-JAG, then trades that at the MCP AS (JWT bearer grant). Okta (XAA), Ping, Descope and Keycloak (experimental) support it. `workers-oauth-provider` has an experimental option. [V] [EMA](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization), [ext-auth](https://github.com/modelcontextprotocol/ext-auth)
- Claude documents its own "Enterprise Managed Auth" auto-connect. The community client matrix does not mark Claude as supporting EMA, so the two sources disagree. Verify before relying on it. [I] [Claude auth](https://claude.com/docs/connectors/building/authentication#enterprise-authentication), [client matrix](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/extensions/client-matrix.mdx)
- **OAuth Client Credentials** extension (machine-to-machine): Claude and ChatGPT do not support it. [V] [Claude auth](https://claude.com/docs/connectors/building/authentication), [ChatGPT auth](https://developers.openai.com/apps-sdk/build/auth)
- Recommendation: defer both extensions past v0. [I]

## 3. Tool surface

| Topic | Finding | Status / source |
|---|---|---|
| Names | Spec: SHOULD be 1-128 chars from `[A-Za-z0-9_.-]`, case-sensitive. `admin.tools.list` is a spec example. | V [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool-names) |
| Names in practice | The Claude API requires `^[a-zA-Z0-9_-]{1,128}$` (no dots). Claude Code rewrites characters outside `[A-Za-z0-9_-]` to `_` in plugin tool names and drops tools whose full `mcp__server__tool` name exceeds 128 chars. OpenAI function names are reported to reject dots (`^[a-zA-Z0-9_-]{1,64}$`). | V [Claude API](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use), V [Claude Code](https://code.claude.com/docs/en/mcp), I [OpenAI forum](https://community.openai.com/t/clarifying-tool-name-rules-for-mcp-and-openai-apis/1365988) |
| Annotations | `readOnlyHint` (default false), `destructiveHint` (default true), `idempotentHint` (default false), `openWorldHint` (default true). Clients MUST treat them as untrusted. | V [schema.ts](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool) |
| Annotations in Claude Code | `readOnlyHint` lets read-only calls run in parallel. `readOnlyHint` or `idempotentHint` lets Claude Code retry once after a dropped connection. `_meta["anthropic/requiresUserInteraction"]: true` forces a prompt on every call. `_meta["anthropic/maxResultSizeChars"]` raises the 50k-char spill-to-file threshold (cap 500k). Output warning at 10k tokens, default cap 25k tokens. | V [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| Input schemas in Claude Code | Top-level property names must be 1-64 chars of `[A-Za-z0-9_.-]`, and the schema must be valid JSON Schema 2020-12, or Claude Code excludes the tool. | V [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| outputSchema / structuredContent | Any JSON Schema 2020-12 (SEP-2106). If an `outputSchema` is given, the server MUST conform to it. The server SHOULD also return the serialized JSON as a text block. | V [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#structured-content) |
| Errors | Business and validation errors use `isError: true` in the result, so the model can self-correct. Unknown tool or malformed request uses a JSON-RPC error. | V [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#error-handling) |
| Resource links | Tools may return `resource_link` items. These need not appear in `resources/list`. Resource-not-found is now `-32602`. | V [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#resource-links), [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) |
| Elicitation | Delivered through MRTR. It can only be sent if the client declared the capability. Form mode MUST NOT ask for secrets. On the legacy stateless lane, pushed elicitation fails immediately. Claude Code can auto-answer elicitations with hooks. | V [elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation), [CF handler](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), [Claude Code](https://code.claude.com/docs/en/mcp) |
| `requestState` | Attacker-controlled. MUST be integrity-protected (HMAC or AEAD) when it influences authz or logic. SHOULD bind principal, TTL and request digest. | V [MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr#server-requirements-basic-workflow) |
| Tasks | Extension. Client support: Claude (web) and Claude Code per the community matrix. Not needed for v0, since every Liteblob op is bounded and synchronous. | V [client matrix](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/extensions/client-matrix.mdx), I (not needed) |

**Implication for confirming mutations [I]:** elicitation is not a security control. It is unavailable to legacy clients, it is optional per client, and it can be auto-answered by hooks. The authoritative controls stay server-side: ACL, schema validation, `expected_version`, `idempotency_key`. Client approval UX comes from annotations (`destructiveHint`) and, in Claude Code, `requiresUserInteraction`.

## 4. TypeScript SDK (npm, 2026-11-10)

| Package | Version | Notes | Status / source |
|---|---|---|---|
| `@modelcontextprotocol/server` | 2.4.0 | SDK v2 split package. Implements 2026-07-28. Depends on `zod ^4.2.0`. Schemas via Standard Schema (Zod v4, Valibot, ArkType). Has a `workerd` export condition. | V npm, [typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) |
| `@modelcontextprotocol/client`, `core` | 2.4.0 | | V npm |
| `@modelcontextprotocol/sdk` | 1.32.2 | v1 line. Latest protocol it implements is 2025-11-25. Bug and security fixes for at least 6 months after the v2 release (2026-07-27). | V npm, package dist, [README](https://github.com/modelcontextprotocol/typescript-sdk) |

SDK v2 server exports used on Workers (verified in the 2.4.0 package typings):
- `createMcpHandler(factory, { legacy: 'stateless' | 'reject', responseMode, maxRequestBodySize })` returns `{ fetch(request, { authInfo }) }`. It builds a fresh server per request. `ctx.era` is `modern` or `legacy` and `ctx.authInfo` is passed through. The `legacy: 'stateless'` default serves 2025 clients statelessly (GET and DELETE return 405).
- `requireBearerAuth`, `oauthMetadataResponse` (PRM plus AS metadata), `originValidationResponse` / `hostHeaderValidationResponse`, and `CfWorkerJsonSchemaValidator` (a Workers-safe JSON Schema validator).

## 5. Cloudflare tooling and recommendation

| Fact | Status / source |
|---|---|
| `McpAgent` is **deprecated and feature-frozen**. Migrate to the stateless `createMcpHandler`. | V [McpAgent](https://developers.cloudflare.com/agents/model-context-protocol/apis/agent-api/) |
| `agents/mcp/server` `createMcpHandler` wraps the upstream SDK v2 handler and adds `route`, CORS, Origin and Host validation (default allowlist: localhost and `workers.dev`; set it explicitly for custom domains), and `authContext` / `getMcpAuthContext()`. `@modelcontextprotocol/server` is an exact-version optional peer (agents 0.33.0 pins 2.4.0). | V [handler API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), npm |
| The legacy lane has no sessions, no pushed elicitation, sampling or roots, and no tasks. | V [handler API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/) |
| `@cloudflare/workers-oauth-provider` 1.2.4: `OAuthAuthorizationServer` + `OAuthResourceServer` (recommended as two Workers over a Service Binding), or `OAuthProvider` (both roles in one Worker). Supports CIMD (`clientIdMetadataDocumentEnabled`, which needs the `global_fetch_strictly_public` compat flag), DCR, and RFC 8707 resource binding. Grants live in KV `OAUTH_KV` and are stored hashed. Props are encrypted. **Scopes are advertised but not enforced**: the handler must check them. | V [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), [CF authorization](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/), npm |
| Cloudflare states MCP is now fully stateless and needs no sticky sessions or session storage. | V [CF blog](https://blog.cloudflare.com/mcp-v2/) |

**Recommendation [I]:**
- Use **upstream `@modelcontextprotocol/server` `createMcpHandler` directly**, in `legacy: 'stateless'` mode, plus `workers-oauth-provider` (`OAuthProvider`, single Worker).
- Skip `agents` and `McpAgent`:
  - `McpAgent` is deprecated.
  - Liteblob's org DO already owns all state.
  - MCP needs no per-session state of its own.
  - `agents` is a large package whose exact peer pin couples Liteblob's SDK upgrades to Cloudflare's release cadence.
- Everything `agents` adds is about 20 lines with the upstream helpers: Origin and Host checks, CORS, and auth context. Write those explicitly and test them.
- Revisit if Liteblob later wants Code Mode or Cloudflare-specific features.

## 6. Practices from well-known remote MCP servers

| Server | Granularity and generic tools | Writes / approval | Token efficiency | Auth / endpoint |
|---|---|---|---|---|
| Notion | 71 `notion-*` tools. The core pair is `search` + `fetch`, renamed to plain `search`/`fetch` for OpenAI clients. Read-only SQL over data sources with params placeholders. `notion-get-tool-access` reports what the connection may do. [V] [faqs](https://developers.notion.com/guides/mcp/tools-faqs.md), [databases](https://developers.notion.com/guides/mcp/tools-databases-reference.md) | One tool per write. Deletes need `user_confirmed: true` + `destructiveHint`. A `warnings` array reports no-op edits. [V] [pages](https://developers.notion.com/guides/mcp/tools-pages-reference.md) | Markdown bodies. Truncation returns `unknown_block_ids` so the agent can fetch subtrees. Search capped at 50. Dropped filters reported in `notices`. [V] [search](https://developers.notion.com/guides/mcp/tools-search-reference.md) | OAuth built on `workers-oauth-provider`, DCR + CIMD, rotating refresh tokens. `https://mcp.notion.com/mcp`. [V] [client guide](https://developers.notion.com/guides/mcp/build-mcp-client.md) |
| Linear | snake_case `list_*`/`get_*`. The full list is unpublished. [V] [docs](https://linear.app/docs/mcp) | Separate `/mcp/readonly` endpoint, or the `read` OAuth scope. [V] [docs](https://linear.app/docs/mcp) | Says it cut tokens through better tool docs and server instructions. [V] [changelog](https://linear.app/changelog/2026-02-05-linear-mcp-for-product-management) | OAuth 2.1 + DCR, or API key bearer. `https://mcp.linear.app/mcp`. [V] [docs](https://linear.app/docs/mcp) |
| Atlassian Rovo | About 267 tools, but by default only a few primary ones are exposed: `discover` (search a deferred catalog) plus `executeRead`/`executeWrite`/`executeDestructive`. [V] [supported tools](https://support.atlassian.com/atlassian-rovo-mcp-server/docs/supported-tools/) | The execute tier drives client confirmation. Admins toggle permission groups mapped to OAuth scopes, with delete/manage off by default. Some writes preview first and only commit when asked. [V] [supported tools](https://support.atlassian.com/atlassian-rovo-mcp-server/docs/supported-tools/) | Deferred schemas keep context small. [V] | OAuth 2.1 or API token. `https://mcp.atlassian.com/v2/mcp`. [V] [getting started](https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/) |
| GitHub | Consolidated `*_read`/`*_write` tools with a `method` parameter, about 22 toolsets. [V] [README](https://github.com/github/github-mcp-server) | `--read-only` / `X-MCP-Readonly` overrides everything. Lockdown is a "best-effort content filter, not an authorization boundary". Headers can only tighten operator policy. [V] [server config](https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md) | `fields` projection, pagination. Compact DTOs that strip API URLs from protocol 2026-07-28. [V] [README](https://github.com/github/github-mcp-server) | OAuth or PAT. `https://api.githubcopilot.com/mcp/`. [V] |
| Supabase | About 35 tools. `execute_sql` is the generic query tool and `list_tables` handles introspection. Feature groups narrow the set. [V] [docs](https://supabase.com/docs/guides/getting-started/mcp) | `read_only=true` runs as a read-only DB role, enforced in storage. Destructive SQL triggers form elicitation, which can be skipped. Annotations flip with mode. [V] [source](https://github.com/supabase-community/supabase-mcp/blob/main/packages/mcp-server-supabase/src/tools/database-operation-tools.ts) | Results wrapped in `<untrusted-data-{uuid}>` fences against prompt injection, which Supabase calls "not foolproof". [V] [util.ts](https://github.com/supabase-community/supabase-mcp/blob/main/packages/mcp-server-supabase/src/tools/util.ts) | OAuth + DCR, or PAT. `https://mcp.supabase.com/mcp`. [V] |
| Cloudflare Code Mode | Two tools, `search` and `execute`, run model-written JS in an isolate. About 1k tokens of context versus about 1.17M for one tool per endpoint. [V] [blog](https://blog.cloudflare.com/code-mode-mcp/) | No per-operation approval, so authz lives in the host callback. [V] [guide](https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/) | Output capped at about 6k tokens with a truncation marker. [V] | OAuth 2.1. [V] |

**Lessons for Liteblob [I]:**
1. **Five generic tools is a proven shape.** It is close to Atlassian's discover/execute and Notion's search/fetch. Put schema detail in `state_describe` output, not in tool descriptions.
2. **Read-only must be a hard mode.** Enforce it through a scope that the kernel checks, not just by hiding tools. Headers or arguments may tighten access, never loosen it.
3. **Make risk visible inside mutate.** A single `state_mutate` cannot carry per-operation annotations. Compensate in three ways:
   - mark the tool `destructiveHint: true`;
   - require `expected_version` for update and delete;
   - optionally add a `dry_run: true` preview, following Atlassian's preview-then-commit and Notion's `user_confirmed`.
   Splitting out a separate destructive tool would break the "exactly five" rule, so revisit only if clients prompt too much or too little.
4. **Token defaults.** Use a `fields`/projection parameter, compact rows, cursors, and explicit truncation with the IDs to fetch next. Report dropped or unsupported filters in a `notices` array rather than failing.
5. **Fence user content.** `body_md`, titles and comments are untrusted input to the agent. Return them in clearly delimited fields, plus a nonce fence in the text fallback.
6. **Self-describing access.** `state_describe` should report which types and ops the caller may read or write, so the agent need not probe.

## 7. Spec corrections for thoughts.md

| thoughts.md | Problem | Fix |
|---|---|---|
| §8 "the 2026 draft revision differs from older HTTP+SSE/session examples" | Wrong on three counts. (1) 2026-07-28 is the **final, current** revision, not a draft. (2) HTTP+SSE was already deprecated in 2025-03-26. The real break is against **2025 Streamable HTTP**: sessions, `initialize`, the GET stream, resumability and server-to-client requests are gone. (3) It omits that 2025-era clients cannot talk to a modern-only server. [V] | Pin to 2026-07-28 **and** serve the 2025-11-25 stateless lane. Cite [versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning). |
| §8 tool names `state.describe` ... `state.mutate` | Spec-legal, but the Claude API and OpenAI reject dots, so clients rewrite or drop them. That makes permission rules and docs inconsistent across clients. [V]/[I] | Rename to `state_describe`, `state_get`, `state_query`, `state_search`, `state_mutate`. Keep the core op names unchanged. |
| §8 "user approval may be enforced by clients or a server-side policy" | Correct, but incomplete: annotations are untrusted hints, and elicitation is not universally available. [V] | Set annotations precisely (§8 below). Never rely on elicitation for safety. If a server-side approval policy is needed later, use MRTR elicitation only for modern clients that declare it, and fail closed otherwise. |
| §8 "Suggested resources: authorized individual objects as resources" | Resource reads are now cacheable results with `ttlMs` and `cacheScope`. Per-user data must be `cacheScope: "private"`. `resources/list` over an org graph is a fan-out and leakage risk. [V]/[I] | Defer resources in v0. Return `resource_link` items with `liteblob://` URIs from tools if useful. |
| §6/§8 "API tokens/OAuth represent delegated user principals" | Missing MCP specifics: audience-bound tokens (RFC 8707), PRM, CIMD + DCR, and no token passthrough. [V] | Add the auth checklist from §2. Bind `org_id` into the grant at consent (§8). |
| §8 "Implement proper authentication and `Origin` validation" | Correct (MUST, 403). Note that Origin-less non-browser clients are valid. [V] | Allowlist the Liteblob web origin(s). Reject other present Origins. |
| §14/§17 "MCP TypeScript SDK using current Streamable HTTP transport", "Zod (or equivalent)" | Ambiguous: `@modelcontextprotocol/sdk` (v1) does not implement 2026-07-28. [V] | Use `@modelcontextprotocol/server@2.4.x`. Use Zod **4** (SDK v2 depends on `zod ^4.2.0`). |
| §7 errors (`CONFLICT`, `IDEMPOTENCY_CONFLICT`) "same errors over MCP" | MCP has two error channels. [V] | Map kernel errors to `isError: true` results with a `structuredContent.error` `{code, message, current_version?}`. Use JSON-RPC errors only for protocol faults. Use HTTP 401/403 only for token or scope problems, never per-object ACL. Per-object denial must look like not-found. |
| §8 Subscriptions | Still right to keep realtime outside MCP. Note that MCP now has `subscriptions/listen`, but only for list-changed and resource-updated notifications. [V] | Keep as is. |
| §14 Phase 3 "integration test with a real MCP client" | Must cover both eras. [I] | Test with MCP Inspector, and with Claude Code using `MCP_SDK_GENERATION=v1` and `=v2` ([Claude Code](https://code.claude.com/docs/en/mcp)), plus negative ACL tests. |

## 8. Recommended minimal MCP + auth design for v0 [I]

**Endpoint**
- `POST https://<host>/mcp` in the gateway Worker.
- Pipeline: Host check, then Origin check (403), then `requireBearerAuth` (401 with `resource_metadata`), then `createMcpHandler(factory, { legacy: 'stateless' })`.
- No sessions, no DO for MCP, JSON responses (`responseMode: 'json'` or `auto`).

**Auth**
- Liteblob is its own AS, via `workers-oauth-provider` `OAuthProvider` in the same Worker.
- The `/authorize` page authenticates the human with the existing IdP. The user then **picks one org** and sees the client name and redirect host. On consent, the grant props hold `{ principal_id, org_id, scopes }`.
- Enable CIMD (`global_fetch_strictly_public`) and keep DCR on (Cursor, older clients).
- Advertise S256, `none` in `token_endpoint_auth_methods_supported` (Claude needs it to pick CIMD), and `iss`.
- Loopback redirects match any port.
- Rotate refresh tokens.

**Scopes**
- `liteblob:read` and `liteblob:write`. PRM `scopes_supported: ["liteblob:read","liteblob:write"]`.
- `state_mutate` without write scope returns `403 insufficient_scope`.
- Scope is checked in the handler (the library does not enforce it), then the kernel ACL runs exactly as for HTTP.

**Identity flow**
- `authInfo.extra` carries `{principal_id, org_id}`. The factory passes it to the shared kernel service. The DO revalidates membership.
- No `org_id` tool argument, so the model cannot switch tenants.
- Multi-org users add one connection per org. Optional later: a per-org MCP URL (`/o/<org>/mcp`) as a distinct `resource`.

**Tools**: static and deterministic order, `tools/list` with `cacheScope: "public"`. Each has `outputSchema`, and `structuredContent` plus a text fallback.

| Tool | Annotations | Notes |
|---|---|---|
| `state_describe` | readOnly, idempotent, openWorld false | Allowed types, fields, operators for this principal. Large: set `anthropic/maxResultSizeChars`. |
| `state_get` | readOnly, openWorld false | Bounded `include`, depth 2 or less. |
| `state_query` | readOnly, openWorld false | Typed DSL, limit at most 100, opaque cursor. Default compact projection (id, type, title, key fields). Bodies only on request. |
| `state_search` | readOnly, openWorld false | FTS snippets, permission-filtered, no hidden counts. |
| `state_mutate` | readOnly false, destructive true, idempotent true (because `idempotency_key` is **required**), openWorld false | The description warns it is consequential. `expected_version` is required for update and delete. Mark `anthropic/requiresUserInteraction` only if product wants a per-call prompt. Because it is idempotent, Claude Code can retry it safely. |

**Output budget**: keep default responses under about 10k tokens (Claude Code warning threshold), paginate, and return Markdown bodies only when asked. Add a `fields` projection, a `notices` array for dropped filters, and an optional `dry_run` on `state_mutate`. Fence user-authored text in the text fallback.

**Defer**: resources, prompts, elicitation, tasks, EMA, client credentials, `x-mcp-header`.

**Open decisions**
- `workers-oauth-provider` requires a KV namespace for grants. That is a fourth storage primitive beyond "Worker + DO + R2". Accept KV, or store grants in a dedicated auth DO.
- Whether directory listing (Claude or ChatGPT) is a goal. If so, plan for `oauth_anthropic_creds` and mTLS validation.
