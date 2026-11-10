# Liteblob: prior art and competitive landscape

Research date: 2026-11-10. Scope: products, adoption evidence, and kernel technology relevant to `docs/thoughts.md`.

Conventions: plain statements are sourced facts (URL inline). **Opinion:** marks my judgement. "(secondary)" marks claims that come only from press or aggregator sources, not the vendor's own docs.

## TL;DR

- The thesis "one permissioned graph of org context that humans and agents share via MCP" is **not novel in 2026**. Atlassian, Notion, Linear, Glean, Microsoft, Slack, Dust and Granola all ship some version of it, with far more data already inside.
- What is still unclaimed: a **small, portable, self-hostable kernel** (closed types, Markdown bodies, full export, no seats) that runs cheaply in the customer's own Cloudflare account. That is a narrow position, not a category.
- Flexible "one fact, many views" tools repeatedly stalled or were absorbed (Coda, Airtable, Quip, Height, Fibery's early churn). Opinionated, niche-first products (Linear) won.
- Kernel tech: keep authorization **inside the DO as SQL**. No off-the-shelf sync engine gives per-principal partial sync on Durable Objects. Whole-body `expected_version` is the weakest part of the spec for documents that agents edit.

---

## 1. Closest products

### 1.1 Data model comparison

| Product | Core model | Agent / MCP surface | Permission granularity | 2026 status |
|---|---|---|---|---|
| **Notion** | Everything is a block: id, type, properties, ordered `content` children, single `parent` pointer ([blog](https://www.notion.com/blog/data-model-behind-notion)) | Hosted MCP; Markdown read/write API with targeted `update_content` ([docs](https://developers.notion.com/reference/update-page-markdown)); Custom Agents (Feb 2026), External Agents, Workers (secondary: [dev.to](https://dev.to/grove_chatforest/the-notion-mcp-server-your-workspace-in-your-agents-hands-both-versions-21pb)) | Per page, inherited via `parent` pointer; teamspaces, groups | Dominant; >1M Custom Agents by May 2026 (secondary) |
| **Linear** | Fixed opinionated schema: issues, projects, cycles, initiatives, docs | Hosted MCP `mcp.linear.app/mcp`; agents install as app users (`actor=app`), get `delegate` not `assignee`, cannot lead projects ([docs](https://linear.app/developers/agents)); Linear Agent (Mar 2026) | Workspace + teams (private teams) | "Issue tracking is dead"; repositioned as "the shared product system that turns context into execution" ([linear.app/next](https://linear.app/next)) |
| **Atlassian Teamwork Graph / Rovo** | Graph of people, work, goals, code, content across Atlassian + connectors; >150B connections | Rovo MCP server and 300+ command CLI, open beta May 2026 ([IT Brief](https://itbrief.co.uk/story/atlassian-opens-teamwork-graph-to-third-party-ai-tools)) | "Subject to existing permissions" of source products | Shipping; enterprise distribution |
| **Anytype** | Objects, one Type each, Properties; types per space ([docs](https://doc.anytype.io/anytype-docs/getting-started/types)); local-first, any-sync CRDT | Local API on localhost; official [anytype-mcp](https://github.com/anyproto/anytype-mcp) | **Per space only**: "You cannot set permissions on a per-Object basis" ([docs](https://doc.anytype.io/anytype/collaborate/collaboration.md)) | Active (9k stars on anytype-ts); "local-first" claims disputed by some users |
| **Tana** | Nodes + supertags (typed templates of fields, extendable, multiple tags per node), search nodes as live queries ([docs](https://outliner.tana.inc/learn/features/supertags)) | Local MCP (alpha, desktop only) ([docs](https://tana.inc/docs/local-api-mcp)) | Workspace level | Original app renamed Tana Outliner; new team product centred on meetings + agents ([blog](https://outliner.tana.inc/blog/the-next-chapter-for-tana), [BYOA PR, Nov 2026](https://www.mynewsdesk.com/tana/pressreleases/tana-launches-bring-your-own-agent-to-the-meeting-your-ai-agents-do-the-work-while-you-talk-3475270)) |
| **Capacities** | Object types (person, book, project...) with properties | Third-party MCP only; Beta API retired Sept 2026 (secondary: [glama](https://glama.ai/mcp/servers/Nyrest/capacities-mcp-v2)) | Single user | Still single-player (secondary) |
| **Fibery** | User-defined databases, relations, formulas, workflows | Hosted MCP that can also **create databases, fields, relations, automations** ([docs](https://developers.fibery.com/guides/mcp/overview)) | Acts as the user | Niche (product teams) |
| **Coda** | Docs with tables, formulas, Packs | Coda Brain | Doc level | Acquired by Grammarly Dec 2024; bundle rebranded Superhuman ([Constellation](https://www.constellationr.com/insights/news/grammarly-gets-more-interesting-coda-superhuman-deals)) |
| **AFFiNE** | BlockSuite blocks, docs + whiteboard; y-octo CRDT ([Better Stack](https://betterstack.com/community/guides/linux/affine/)) | No official MCP found | Workspace | OSS, 74k stars |
| **Heptabase** | Cards on whiteboards, card links | Community MCP over backup files only; AI editing listed as upcoming ([wiki](https://wiki.heptabase.com/work-with-ai?lang=ja)) | Personal / shared whiteboards | Personal research tool |
| **Microsoft Loop / Fluid** | Fluid Framework shared objects; Loop components embedded in Teams/Outlook | Surfaces mainly as Copilot Pages, stored as `.loop` files in SharePoint Embedded ([ESPC](https://sharepointeurope.com/?p=87020)); Work IQ as the agent context layer ([Neowin](https://www.neowin.net/news/microsoft-introduces-work-iq-and-fabric-iq-unified-intelligence-layers-for-agentic-ai/)) | M365 / SharePoint | Absorbed into Copilot |
| **Glean** | Index + knowledge graph over 100+ SaaS sources | Remote MCP (search, chat, read_document, agents) enforcing user permissions ([docs](https://docs.glean.com/administration/platform/mcp/about)) | Mirrors source ACLs | Leading enterprise search |
| **Huly** (OSS) | One shared data model for issues, docs, chat, calendar ([Elest.io](https://blog.elest.io/self-host-huly-one-open-source-app-to-replace-jira-linear-and-notion/)) | n/a | Workspace | 28k stars; self-host is ~14 containers (Postgres/Cockroach, Elasticsearch, Redpanda) ([Railway](https://railway.com/deploy/huly-open-source-linear-slack-notion-alternative--huly-platform)) |

### 1.2 Lessons per product

| Product | Got right | Stalled / failed | Steal | Liteblob differs by |
|---|---|---|---|---|
| Notion | Uniform block model; Markdown API for agents; `update_content` does exact-match find/replace, fails on ambiguous matches, guards deletions | Custom Agents use **their own access**, and Notion warns "the agent may expose information the end user can't access directly" ([help](https://www.notion.com/help/custom-agents-sharing-and-permissions)) | Single permission parent ("ambiguity is unacceptable in a permissions system"); str_replace-style body edits | Graph-first, closed types, exportable, self-hosted; agents never get access the user lacks |
| Linear | Opinionated schema; agents as first-class actors with delegation; realtime co-editing of descriptions since Dec 2023 ([changelog mirror](https://linear-web.pages.dev/changelog/2023-12-06-editor-improvements)) | None; it is winning. Coding agents in >75% of enterprise workspaces, agents author ~25% of new issues (Linear's own figures, [linear.app/next](https://linear.app/next)) | `actor` vs `delegate`; scoped app installs; `PermissionChange` webhook | Cross-domain (docs, decisions, messages), not product-team only |
| Atlassian | Graph built from work people already do; distribution | Closed, Atlassian-centric, enterprise pricing | Benchmark framing: grounding cut tokens 48% (vendor claim) | Small, portable, own-your-data |
| Anytype | Typed objects; full ownership; offline | Per-space-only ACL: a CRDT/local-first design makes per-object secrecy hard | Type change keeps properties | Server-authoritative, per-object ACL possible |
| Tana | Supertags are the best "typed but flexible" UX | Pivoted from manual structuring toward meetings/agents that build the graph | Base types to help AI classify; graph built from capture | Closed registry, server-side, team-first |
| Fibery | Most expressive relational model; MCP can edit schema | Founder: "Fibery is very flexible and can be used for almost any industry" was the PMF problem; high beta churn ([Failory](https://www.failory.com/interview/fibery)) | Niche-first go-to-market | Deliberately closed schema |
| Coda / Airtable / Quip | Docs-as-apps, views over tables | Coda sold; Airtable cut ~20% (2022) and ~27% (2023) staff to refocus on enterprise ([Computerworld](https://www.computerworld.com/article/3706911/low-code-platform-provider-airtable-enacts-new-round-of-layoffs.html)); Quip retired, no renewals after 2027-03-01 ([SalesforceBen](https://www.salesforceben.com/salesforce-announces-end-of-life-for-quip/)) | n/a | Must not depend on users building schemas |
| Glean / Slack | Permission-aware retrieval as table stakes | Slack API terms (May 2025) bar bulk export, persistent indexes and LLM use of API data ([Hunton](https://www.hunton.com/insights/legal/salesforce-locks-down-slack-data-time-to-review-your-slack-api-terms)); Slack now pushes its own MCP + Real-time Search ([Slack](https://docs.slack.dev/changelog/2026/02/17/slack-mcp)) | Act-as-user everywhere | Native store, not an index of others |

### 1.3 "Agent-native workspace" and "company brain" entrants (2025-2026)

| Company | Pitch | Evidence |
|---|---|---|
| Dust | Multiplayer workspace for humans + agents over 100+ sources | $40M Series B, May 2026; ~3,000 orgs (secondary, [SiliconANGLE](https://siliconangle.com/?p=757505)) |
| Granola | Meeting notes -> team Spaces with access control, MCP (Feb 2026), enterprise API | $125M Series C at $1.5B, Mar 2026 ([Reworked](https://www.reworked.co/digital-workplace/granola-raises-125m-launches-enterprise-context-tools/)) |
| Modus | "Context Warehouse": mines GitHub, dbt, Jira, Snowflake into skills for agents | $10M seed, Jul 2026 ([The New Stack](https://thenewstack.io/modus-enterprise-context-warehouse/)) |
| Brain | Company memory + agents + governance | Press release only, Sep 2026 ([GlobeNewswire](https://www.globenewswire.com/news-release/2026/09/23/3367805/0/en/brain-launches-the-company-memory-that-makes-every-ai-in-the-business-worth-using.html)) |
| OpenAI | ChatGPT "company knowledge" over connectors | ([VentureBeat](https://venturebeat.com/ai/openai-launches-company-knowledge-in-chatgpt-letting-you-access-your-firms)) |
| Others | Taskade Genesis, Buda AI ([PR](https://www.prnewswire.com/news-releases/buda-ai-launches-cloud-native-multi-agent-workspace-to-transform-how-teams-work-with-artificial-intelligence-302831129.html)), HKUDS AgentSpace ([GitHub](https://github.com/HKUDS/AgentSpace)), Basic Memory (Markdown + graph + MCP, teams cloud, [docs](https://docs.basicmemory.com/start-here/what-is-basic-memory)) | Mostly vendor claims |

YC's Summer 2026 Request for Startups reportedly included "Company Brain" (secondary, e.g. [modelence](https://modelence.com/yc-rfs-summer-2026)). The current [ycombinator.com/rfs](https://www.ycombinator.com/rfs) no longer lists it.

### 1.4 Is the thesis already done?

**Opinion:** The idea of a shared, permissioned context layer for humans and agents is done, and it is crowded. Incumbents hold the data and ship MCP with act-as-user permissions (Atlassian, Notion, Linear, Glean, Slack). The *specific* combination is not done by anyone visible: closed typed graph, Markdown-native, exportable, one DO per org, self-hostable at near-zero idle cost. That combination is an architecture, not a user-facing reason to switch. Liteblob needs a wedge in which those properties matter to the buyer (see section 2).

---

## 2. Why "one fact, many views" struggles, and which wedge works

### Evidence

- **Flexibility hurts fit.** Fibery's founder named flexibility as the main problem and found PMF only after narrowing to product teams ([Failory](https://www.failory.com/interview/fibery)). Linear deliberately traded customization for opinionated defaults and grew bottom-up through eng teams (secondary, [Sacra](https://sacra.com/chat/h/f9fd4b6e-1d42-44fa-9e34-b5e612c2d92a/)).
- **General workspaces consolidate or exit.** Coda was sold (Dec 2024), Airtable cut staff and moved to enterprise, Quip is retiring, Loop now surfaces mainly as Copilot Pages, and Height (AI-first PM) shut down on 2025-09-24 ([AlternativeTo](https://alternativeto.net/news/2025/3/height-project-management-tool-to-shut-down-by-september-2025/)).
- **Manual structuring is the bottleneck, capture wins.** Tana moved from supertag-driven manual structure to meetings where agents build the graph. Granola grew from passive meeting capture to team context + MCP.
- **Permission models converge on containers.** Notion uses parent inheritance, Linear uses teams, Anytype uses spaces only. None of the successful products lead with per-object grants.
- **Ingesting other tools is getting harder for chat.** Slack forbids persistent copies and indexes of API data. Linear, Notion and GitHub still expose rich APIs and MCP.
- **Consolidation intent is low.** 79% of surveyed employees say their company has done nothing to consolidate tools (vendor survey, [Lokalise](https://lokalise.com/blog/blog-tool-fatigue-productivity-report/)). I found no rigorous study of migrations off Notion/Linear/Slack.

### Wedge options

| Wedge | Assessment (**Opinion**) |
|---|---|
| Replace Notion + Linear + Slack | Least credible. Huly already tries this in OSS, with heavy infrastructure. Switching cost is social, not technical |
| "Company brain" that syncs everything in | Crowded (Glean, Atlassian, Dust, Modus, OpenAI). Slack terms block it. Liteblob would be a worse index |
| **Agent-first coordination memory**: agents write plans, decisions, work items and handoffs here; humans review through views; external tools are referenced, not copied | Most credible. Agent writes are growing fast (Linear: 5x in 3 months) and have no natural home outside per-tool silos. Self-hosted, no seats, and agent-scale cost matter most here. Fits beside litegit |
| Views overlay on existing tools | Weak. No canonical state, so it can't keep the "one fact" promise |

---

## 3. Technical prior art for the kernel

### 3.1 Permission-aware full-text search

- **Post-filtering leaks.** A short page reveals hidden matches, and totals and scores come from the unfiltered set ([Mixpeek](https://www.mixpeek.com/blog/post-filtering-vector-search-leaks-data)).
- **Zanzibar-family options** are LookupResources (good below ~10k accessible items), CheckBulkPermissions loops (fetch candidates, check, repeat, cursor-based pagination), or a materialized local permission copy joined in SQL ([AuthZed](https://authzed.com/docs/spicedb/modeling/protecting-a-list-endpoint)). AuthZed also suggests empty results rather than 403 for fine-grained lists. OpenFGA recommends the same ListObjects-then-filter pattern ([OpenFGA](https://openfga.dev/docs/interacting/search-with-permissions)). Oso's "local authorization" compiles policy into SQL `WHERE` clauses over your own tables ([Oso](https://www.osohq.com/docs/develop/enforce/list-filtering)).
- **SQLite detail:** FTS5 `MATCH` does not accept an aliased table in joins. The workaround is a CTE or subquery, then a join ([SQLite forum](https://sqlite.org/forum/forumpost/5b303ab003f91660)).
- **Opinion:** With everything in one DO, Liteblob gets the "materialized permissions joined locally" option for free and with transactional consistency, which avoids Zanzibar's new-enemy problem. Two subtle leaks still need explicit handling. First, BM25 IDF is computed over all rows, hidden ones included, so never return raw scores. Second, any `total` or `has_more` must be computed after the ACL filter.

### 3.2 Will role + grant hold?

- **Fact:** Zanzibar ([paper](https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/)), SpiceDB and OpenFGA (6-7k stars each) model access as `(object, relation, subject)` tuples with userset rewrites. Their list-filtering cost depends heavily on model shape, and intersection/exclusion are expensive ([Auth0](https://auth0.com/blog/openfga-improved-listobjects-algorithm/)).
- **Opinion:** Roles + direct grants alone will not hold. Every successful product needs container inheritance (space/team) plus groups. Per-object grants only will produce grant sprawl, or everything set to `organization`. A small ReBAC subset is enough: `org role`, `space member (via group)`, `object -> primary space`, `explicit grant to user|group`. Implement it in-DO as one SQL visibility predicate, Oso-style. Store grants as tuples so an external engine stays possible later. Do not adopt an external authz service in v0: it adds a network hop and breaks single-transaction consistency.

### 3.3 Sync engines

| Engine | Server requirement | Runs on DO? | Per-principal partial sync | Fit for Liteblob |
|---|---|---|---|---|
| Zero 1.0 (Rocicorp) | Postgres + logical replication + `zero-cache`. Named queries resolved by your endpoint with auth context. Server mutators are authoritative ([docs index](https://zero.rocicorp.dev/llms.txt)) | No | Yes, via server-defined queries | Best **pattern** to copy; can't host on DO |
| Replicache | BYO push/pull backend | Possible (backend-agnostic) | You build it | Maintenance mode, open-sourced ([site](https://replicache.dev/)); Reflect retired Nov 2024 ([blog](https://rocicorp.dev/blog/retiring-reflect)) |
| ElectricSQL | Postgres, HTTP "shapes" | No | Via auth proxy | No |
| LiveStore | Event-sourced; `@livestore/sync-cf` with DO (DO SQLite default) ([docs](https://docs.livestore.dev/reference/syncing/sync-provider/cloudflare/)) | **Yes** | Not documented; syncs a store's whole event log | Only if one store = one permission scope |
| TinyBase | `WsServerDurableObject` + DO persister ([docs](https://tinybase.org/api/synchronizer-ws-server-durable-object/)) | **Yes** | No (whole MergeableStore) | Same limitation |
| Jazz | Node sync server (`jazz-run`) ([docs](https://jazz.tools/docs/sync-and-storage)); group-based permissions on CoValues | Not documented | Yes (groups) | Interesting permission model, wrong runtime |
| InstantDB | Triples in Postgres, Clojure server, CEL-style rules ([GitHub](https://github.com/instantdb/instant)) | No | Yes | Closest data model (typed graph + rules) |
| Yjs via y-partyserver | PartyServer on DO, one room per doc ([cloudflare/partykit](https://github.com/cloudflare/partykit)) | **Yes** | Per room | Good for live document bodies later |

**Opinion:** For v0, use the spec's approach: a revision cursor, plus visible changed IDs per principal, plus refetch. Model saved views as server-named queries that the DO re-evaluates on change, Zero-style. Note the DO soft limit of about 1,000 req/s per object and the 30 s default CPU per request ([limits](https://developers.cloudflare.com/durable-objects/platform/limits/)). Agent bursts plus realtime fan-out land on one single-threaded object.

### 3.4 Markdown collaborative editing

| Option | Notes |
|---|---|
| Yjs (+ y-prosemirror, y-codemirror) | Most mature (23k stars), runs on DO via y-partyserver. Rich-tree binding has schema-violation edge cases under concurrent deletes ([ProseMirror forum](https://discuss.prosemirror.net/t/prosemirror-crdts/1190/8)) |
| Automerge 3 | >10x memory cut; rich-text marks; schema still "work in progress" ([blog](https://automerge.org/blog/automerge-3/)) |
| Loro 1.x | Rich text, `loro-prosemirror` (works with Tiptap), built-in version history ([loro.dev](https://loro.dev/blog/v1.0)) |
| prosemirror-collab (central authority) | Argued simpler than CRDTs when a server exists anyway ([Moment](https://www.moment.dev/blog/lies-i-was-told-pt-2)). Fits a DO authority |
| Tiptap `@tiptap/markdown`, Milkdown (remark-based) | Bidirectional Markdown. Custom nodes need manual rules ([Tiptap](https://tiptap.dev/blog/release-notes/introducing-bidirectional-markdown-support-in-tiptap), [Milkdown](https://milkdown.dev)) |

**Risk of `expected_version` only (Opinion):** (1) Two open editors with autosave, or a human plus an agent, conflict on almost every save, and the agent's natural recovery is "re-read, rewrite everything", which is last-writer-wins by retry. (2) LLM full-body rewrites silently drop sections even without a conflict. (3) Linear found realtime co-editing necessary even for issue descriptions. Mitigation, in order: Notion-style `str_replace` edit ops (exact unique match, fail on ambiguity, deletion guard); server-side 3-way merge when hunks don't overlap; presence and soft locks; later, a per-document Yjs/collab DO that flushes canonical Markdown on idle.

---

## 4. OSS "typed graph on Durable Objects + MCP"

I found nothing mature. GitHub search on 2026-11-10 turned up these small, recent projects:

| Repo | What | Stars / created |
|---|---|---|
| [redopage/await](https://github.com/redopage/await) | Team workspace: channels, boards (board/table/calendar), docs, FTS inside a workspace DO, named agents as members, remote MCP with OAuth. **Closest to Liteblob** | 0 / 2026-10 |
| [daniellehonn/et-al](https://github.com/daniellehonn/et-al) | Workers + D1 FTS5 KB. Agents can only *propose* body edits (diff, human accepts); authorship kept per block | 1 / 2026-07 |
| [albri/mdplane](https://github.com/albri/mdplane) | Shared Markdown worklog in one DO, capability links, hash-checked entries | 4 / 2026-02 |
| [0xkaz/edgenote-ai](https://github.com/0xkaz/edgenote-ai) | Human + LLM notes on Workers + D1 via MCP/REST/web | 2 / 2026-05 |
| [anolilab/lunora](https://github.com/anolilab/lunora) | Convex-style typed realtime backend on DOs with an MCP server (infrastructure, not a product) | 295 / 2026-05 |
| Personal memory servers | e.g. [nmorton13/frank-memory](https://github.com/nmorton13/frank-memory) (DO + Vectorize), [orobsonn/segundo-cerebro](https://github.com/orobsonn/segundo-cerebro) (D1 + Vectorize) | <25 |

Mature graph-memory servers ([Basic Memory](https://github.com/basicmachines-co/basic-memory), [Graphiti](https://github.com/getzep/graphiti), [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service)) are single-user or local and don't run on DOs.

---

## Implications for Liteblob

1. **Pick the wedge explicitly: agent-first coordination memory, not tool replacement.** Rewrite §1 and the §15 demo around agents writing decisions, plans and work items that humans review in views. Make GitHub, Linear and Notion read-only *reference* connectors. Drop any plan to ingest Slack: its API terms forbid persistent indexes. Lead with "self-hosted in your Cloudflare account, no seats, agent-scale cost" as the reason to choose it, since the thesis alone does not differentiate.
2. **Pull space-based access into v0.** Make the primary `belongs_to` edge the single permission parent, following Notion's parent pointer. Secondary edges never confer access. Make groups real principals early. Keep direct grants as exceptions, stored as `(object, relation, subject)` tuples. Evaluate everything as one in-DO SQL visibility predicate. Do not add SpiceDB/OpenFGA.
3. **Define agent identity as delegation, not impersonation or its own access.** Effective permission = user ∩ agent scope. Record both `actor_id` and `on_behalf_of` in events. Adopt Linear's `delegate` vs `assignee` distinction. Avoid Notion Custom Agents' "agent's own access" model, which Notion itself warns leaks data. Consider et-al's proposal mode for agent edits to `decision` bodies.
4. **Replace whole-body `expected_version` for Markdown with edit operations.** Add an `edit_body` op with exact-unique `old_str`/`new_str` pairs, a deletion guard, and server-side 3-way merge when the base is stale but hunks don't overlap. Keep `expected_version` for fields. Choose a Markdown-native editor (Milkdown or CodeMirror) so the canonical body never round-trips through a lossy rich tree. Plan a per-document Yjs DO as a later live buffer.
5. **Specify the search leak model precisely.** Apply the ACL predicate in the same statement, before `LIMIT`. Run `snippet()` only on authorized rows. Return no totals, and no raw BM25 scores, because IDF includes hidden documents. Use keyset cursors. Add adversarial tests: a hidden-only term must give results indistinguishable from a nonexistent term.
6. **Don't adopt a sync engine. Copy Zero's shape.** No engine offers per-principal partial sync on DOs; LiveStore and TinyBase sync whole stores. Treat views as server-named queries. On commit, re-evaluate the affected subscriptions and push "changed IDs visible to you" with a revision.
7. **Benchmark agent-scale load in Phase 1, not Phase 7.** One single-threaded DO per org carries writes, FTS updates, ACL joins and fan-out, with a soft limit of about 1,000 req/s. Agent write volume is the growth vector (Linear: 5x in 3 months). Define the partition story, for example per-space DOs with an org directory, before the schema hardens.
8. **Treat the closed registry and Jev as risks to validate, not features.** Fibery and Coda show that open schemas hurt adoption. Tana and Anytype show that users still need *some* custom fields. Allow admin-defined typed fields per space early, or teams will bury structure in Markdown prose. Market evidence (Tana, Granola) says capture is the hard part, not placement. Jev should stay a small optional step, not the headline.
