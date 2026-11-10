# Jev decision API - research for Liteblob placement

Checked 2026-11-10. Scope: `docs/thoughts.md` section 9 (Jev placement) and the section 18 reference to `https://jev-ai.org/docs/`.

Labels used below:

- **verified** - read on the cited page (or observed from a live HTTP response) on 2026-11-10.
- **inferred** - my reading or conclusion, not stated by the source.
- **unknown** - looked for, not found.

No authenticated calls were made. Nobody created an account and no API key was used. Every response shape below comes from published docs and examples, not from requests we made.

---

## 1. TL;DR

1. `jev-ai.org` exists and serves the exact endpoint the spec names. It is **not** the maker of Jev. It is an unnamed third-party **reseller** of TypeSafe AI's Jev model, with its own keys, billing and error envelope. (verified: https://jev-ai.org/about/)
2. The canonical API is **TypeSafe AI's** `POST https://api.typesafe.ai/v1/systemone`. It is documented at https://docs.typesafe.ai and backed by an OpenAPI spec, a DPA and a no-training commitment. (verified: https://docs.typesafe.ai/api/system-one, https://docs.typesafe.ai/legal)
3. The spec's example request is valid against jev-ai.org as written. However, the spec gets several facts wrong: who the provider is, what comes back, the limits, and the privacy posture. See section 4.
4. The same request shape (`state` + `questions` of type `noul`/`choice`/`score`) is now served by several providers. These include **Cloudflare Workers AI Clef** (`@cf/cloudflare/clef-flash`, zero data retention, callable from a Worker binding), OpenRouter's Decisions API, and others. OpenAI's Decisions API uses a different shape. (verified: section 6)
5. Recommendation (inferred): do not send organizational content to jev-ai.org. Build a provider-neutral adapter (section 8). Start with Workers AI Clef, or TypeSafe direct under its DPA. Keep an embedding-similarity baseline, and calibrate every provider from user corrections.

---

## 2. jev-ai.org: who runs it

| Claim | Status | Source |
| - | - | - |
| Site is up. `GET /` and `GET /docs/` return 200. `POST /api/v1/systemone/` without a key returns 401 with `reason: "missing_bearer"`. | verified (live HTTP) | https://jev-ai.org/api/v1/systemone/ |
| "We resell access to the Jev decision model... TypeSafe AI builds and operates the model. We are a customer of a provider who serves it." | verified | https://jev-ai.org/about/ |
| It does not operate "the model, its weights, its training, its versions and its availability". | verified | https://jev-ai.org/about/ |
| No legal entity, address or jurisdiction is named. The Terms say "governed by the laws of the jurisdiction in which Jev AI is established", but that jurisdiction is never stated. Contact is `support@jev-ai.org`. | verified | https://jev-ai.org/terms-of-service/, https://jev-ai.org/privacy-policy/ |
| The Privacy Policy and Terms describe "AI chat, reasoning, coding assistance, image generation, video creation, music generation". This is a generic multi-product template, not a decision API. | verified | https://jev-ai.org/privacy-policy/, https://jev-ai.org/terms-of-service/ |
| API keys start with `sk-glm5-`. That prefix also suggests a template reused from another reseller product. | prefix verified, origin inferred | https://jev-ai.org/docs/authentication/ |
| Domain created 2026-09-18 at registrar Spaceship, Inc. The footer says "© 2024". | verified (whois); footer verified | `whois jev-ai.org`; https://jev-ai.org/ |
| The upstream "provider who serves it" is not named. The site links OpenRouter's `typesafe/jev-1.13` and accepts OpenRouter-style model ids as aliases, so the upstream is probably OpenRouter. | inferred | https://jev-ai.org/docs/models/, https://jev-ai.org/ |

**Implication (inferred):** the data path is Liteblob -> jev-ai.org (unnamed operator) -> unnamed serving provider (probably OpenRouter) -> TypeSafe. That is at least two processors more than calling TypeSafe directly.

---

## 3. API contracts as documented today

### 3.1 jev-ai.org (reseller) - `https://jev-ai.org/docs/`

All rows verified on the cited page.

| Area | Contract | Source |
| - | - | - |
| Endpoint | `POST https://jev-ai.org/api/v1/systemone/`. Without the trailing slash you get a `308` redirect. `GET /api/v1/models/` is also available. Request status: `GET /api/v1/requests/{id}/`. Cancel: `POST /api/v1/requests/{id}/cancel/`. | https://jev-ai.org/docs/decisions/ |
| Auth | `Authorization: Bearer sk-glm5-...`, or `x-api-key`. Keys are hashed and shown once. Each key has its own rate limit and daily budget. A 401 carries a `reason`: `missing_bearer`, `empty_token`, `unknown_key`, `wrong_key_type`, `disabled`, `revoked`. | https://jev-ai.org/docs/authentication/ |
| Request | `state` (string, number, boolean, object or array; required). `questions` (object, 1-20 entries; required). `model` (optional; default `jev-1.13`). Question ids are `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. Each question is `{type, instructions, criteria?}`. `instructions` is at most 1,000 characters. | https://jev-ai.org/docs/decisions/ |
| Question types | `noul` (no criteria; returns P(yes)). `choice` (criteria is an object mapping label to description; 2-24 labels; label at most 64 characters; description at most 400). `score` (criteria is an array of tiers, low to high; 2-10 tiers; tier label at most 400). | https://jev-ai.org/docs/question-types/ |
| Response | `{id: "dec_...", model, model_version: "jev-1.13-20260917", provider: "jev-ai.org", answers: {<qid>: ...}, usage: {input_tokens, output_tokens, charged_tokens, charged_credits, wallet}, latency_ms}`. The upstream `usage.cost` field is replaced by these billing fields. | https://jev-ai.org/docs/decisions/ |
| Choice answer | `{type: "choice", choice, probabilities: {label: p}, confidence}`. `choice` is always one of your labels, and the probabilities sum to about 1. | https://jev-ai.org/docs/question-types/ |
| Score answer | `{type: "score", score: <float expected value>, legend: {"0": label}, probabilities: {"0": p}, confidence}`. Keys are strings. | https://jev-ai.org/docs/question-types/ |
| Noul answer | `{type: "noul", noul: p}`. No confidence field. | https://jev-ai.org/docs/question-types/ |
| Models | `jev-1.13` (pinned; default) and `jev-latest` (rolling). Their example shows `jev-latest` resolving to `jev-1.13-20260917`. The upstream ids `typesafe/jev-1.13` and `~typesafe/jev-latest` are accepted as aliases. Jev 1.14 is not mentioned. | https://jev-ai.org/docs/models/ |
| Limits | 32,000-token context. `state` at most 100,000 characters. 20 questions per call. 4 MB body. Rate limit 60 req/min per key (configurable up to 300). 10,000 decisions per key per UTC day. | https://jev-ai.org/docs/limits/ |
| Idempotency | Optional `Idempotency-Key` header: 8-255 characters from `A-Za-z0-9._:-`, scoped to the API key. Reusing a key returns **409** (`request_in_progress`, `request_already_completed` or `idempotency_key_reused`) with `request_id` and `status_url`. **It does not replay the original answer**, so you must store the `id` and answers yourself. | https://jev-ai.org/docs/decisions/ |
| Errors | Envelope: `{error: {message, type, code, param, detail}}`. Statuses: 400 `invalid_request_error` / `invalid_idempotency_key`, 401, 402 `insufficient_quota`, 404 `model_not_found`, 409, 413 (over 4 MB), 422 `input_too_large` (over 32k tokens; never silently truncated), 429 `rate_limit_exceeded` (`Retry-After`) or `api_key_spend_limit_exceeded` (`reset_at`), 499, 502, 503, 504. Retryable: 429, 499, 502, 503, 504. Failed calls are never charged. | https://jev-ai.org/docs/errors/ |
| Response headers | `X-Request-ID`, `X-Jev-Tokens-Used`, `X-Jev-Credits-Used`, `X-Jev-Tokens-Remaining`, `X-Jev-Credits-Remaining`, `X-RateLimit-*`, and `X-Jev-Request-Status` on 409. | https://jev-ai.org/docs/decisions/, https://jev-ai.org/docs/limits/ |
| Pricing | Billed on input tokens only. Yearly plans work out to $0.242, $0.148 and $0.124 per 1M input tokens (Creator, Studio, Max). Monthly is twice that. The upstream list rate is $0.042/M. | https://jev-ai.org/, https://jev-ai.org/about/ |
| Latency | They claim "0.22 s median upstream". Their own examples show `latency_ms: 1056` and "1.8 s". | https://jev-ai.org/, https://jev-ai.org/docs/ |
| Privacy / retention / DPA | Request content "is passed to the upstream model... and the request is stored so it can appear in your own history". The Privacy Policy says content is used to "improve Service quality where permitted". Retention: "kept while needed... or until deletion". **No DPA, no subprocessor list, and no statement on training.** | https://jev-ai.org/about/, https://jev-ai.org/privacy-policy/ |
| Calibration | Marketing says "calibrated probability on every answer". This is the vendor's claim and has not been measured here. | https://jev-ai.org/ |

### 3.2 TypeSafe AI (the model maker) - `https://docs.typesafe.ai`

All rows verified on the cited page.

| Area | Contract | Source |
| - | - | - |
| Company | TypeSafe AI, Inc. Founder Diogo Almeida, formerly of OpenAI. Jev was announced on Sep 15, 2026 as the first "System One" model. | https://typesafe.ai/blog/introducing-system-one-models-and-jev, https://typesafe.ai/legal/data-processing |
| Endpoint | `POST https://api.typesafe.ai/v1/systemone`. `GET /v1/models` lists models. OpenAPI 3.1 at https://api.typesafe.ai/openapi.json. | https://docs.typesafe.ai/api/system-one, https://docs.typesafe.ai/api/list-models |
| Auth | `Authorization: Bearer <API_KEY>` from https://console.typesafe.ai/. | https://docs.typesafe.ai/api/system-one |
| Request | `model` (**required**), `state` (string, object or array; required), `questions` (map with at least 1 entry; required), and optional `assets` (images). Optional headers: `TypeSafe-Danger-Zone-Images: true` and `TypeSafe-Danger-Zone-Long-Context: true`. | https://docs.typesafe.ai/api/system-one |
| Question types | `noul` (optional `criteria: {true, false}`), `choice` (criteria object with **1-255** options; a description may be a string, object, array or null), `score` (criteria array with 1-10 levels), `box` (image localization; Jev 1.14 only). `instructions` may be a string, object or array. | https://docs.typesafe.ai/api/system-one, https://docs.typesafe.ai/models |
| Response | `{model, answers, usage: {input_tokens, output_tokens}}`. `model` is the versioned id that answered. **There is no request id in the documented body.** Answer shapes match the reseller's: choice has `choice`, `confidence`, `probabilities`; score has `score`, `confidence`, `legend`, `probabilities`; noul has `noul`. | https://docs.typesafe.ai/api/system-one |
| Models | `jev-1.14.0` (since 2026-10-14) and `jev-1.13.0`. Aliases: `jev-latest` and `jev-preview`, both currently pointing to `jev-1.14.0`. To keep tuned thresholds stable, pin a versioned id. | https://docs.typesafe.ai/models, https://docs.typesafe.ai/changelog |
| Context | 64k tokens per request and 32k tokens per question. With the long-context header, both rise to 262k. "No separate limit on the number of questions." | https://docs.typesafe.ai/models |
| Request rules | Body at most 32 MiB. UTF-8 JSON without a BOM. Nesting at most 64 levels. Finite numbers only. gzip and zstd compression are allowed. | https://docs.typesafe.ai/api/errors |
| Errors | 400 (rule violations; `max_tokens_exceeded` for context overflow), 401, 413, 415, **422 = schema validation** (FastAPI-style `detail[]` with `loc`, `msg`, `type`), 429, **529 Overloaded**. On 429 and 529, back off exponentially and honor `retry-after`. | https://docs.typesafe.ai/api/errors, https://docs.typesafe.ai/models |
| Idempotency | No idempotency key is documented. | unknown (searched https://docs.typesafe.ai/llms.txt pages listed above) |
| Rate limits | Per organization, in tokens/s and requests/s. Shown in the console. Higher limits on custom or enterprise plans. | https://docs.typesafe.ai/models |
| Pricing | $0.042 per 1M input tokens. Output tokens are free. | https://docs.typesafe.ai/models, https://openrouter.ai/typesafe/jev-1.13 |
| Latency | They claim 70-500 ms end to end, measured "from laptops on the West Coast". | https://typesafe.ai/blog/introducing-system-one-models-and-jev |
| Confidence semantics | `confidence` is computed from `probabilities`. For a choice it is `(p_max - 1/n) / (1 - 1/n)`. **It is not an independent signal.** The docs recommend thresholding on the probability of the option you will act on, or on the top-to-second ratio. | https://docs.typesafe.ai/confidence |
| Known weaknesses | Choice **option order bias** ("leans toward the option that comes first"). Literal reading. Accuracy falls as irrelevant state grows. Weak at numbers and dates. | https://docs.typesafe.ai/model-jaggedness |
| "None fits" | "A Choice question always picks an option, even when none of them applies... possibly with a high probability." The recommended fix is a companion `noul` question asking whether any option fits. | https://docs.typesafe.ai/patterns/companion-noul |
| Training | "Jev is not trained on customer requests or responses". The privacy policy says "We will not train or fine tune any artificial intelligence or machine learning models on your prompts or other Input." | https://docs.typesafe.ai/models, https://typesafe.ai/legal/privacy-policy |
| DPA / retention | A DPA exists, last updated Apr 24, 2026. It covers EU SCCs (Modules 2 and 3), the UK Addendum, 72-hour breach notice, and a subprocessor list at trust.typesafe.ai/subprocessors. Retention is "as long as necessary"; no fixed period is given. Zero data retention is available to enterprise customers on request. Services are hosted in the US. | https://typesafe.ai/legal/data-processing, https://docs.typesafe.ai/legal, https://typesafe.ai/legal/privacy-policy |
| SDKs | Python `typesafe-sdk` and JS `@typesafe-ai/sdk`, both with retry policies. | https://docs.typesafe.ai/sdk |

---

## 4. Spec (thoughts.md section 9) vs. the real docs - mismatches

| # | Spec assumption | Reality | Status |
| - | - | - | - |
| 1 | `jev-ai.org` is "the Jev decision API", the provider (section 18). | jev-ai.org is an unnamed reseller. The model maker and canonical API is TypeSafe at `api.typesafe.ai/v1/systemone` (https://jev-ai.org/about/, https://docs.typesafe.ai/api/system-one). | verified |
| 2 | `JEV_BASE_URL` swap is enough to change provider. | The two hosts differ in path (`/api/v1/systemone/` vs `/v1/systemone`), error envelope (`{error:{code}}` vs `{detail}`), meaning of 422 (input too large vs schema validation), retryable statuses (502/503/504/499 vs 529), response fields (`id`, `model_version`, `latency_ms` only on the reseller), and limits. A base URL alone is not a provider abstraction. | verified (sources in section 3) |
| 3 | `model: "jev-1.13"`. | Valid on the reseller, where it is also the default. On TypeSafe the id is `jev-1.13.0`, `model` is required, and the current release is `jev-1.14.0`. The reseller does not offer 1.14, and its `jev-latest` is documented as resolving to 1.13 (https://jev-ai.org/docs/models/, https://docs.typesafe.ai/models). | verified |
| 4 | `Idempotency-Key: <stable-key>` makes retries safe. | Reseller: supported, but a duplicate returns **409 without the answer**. The adapter must persist the first result itself and treat 409 `request_already_completed` as "look up our own stored result". TypeSafe: no idempotency key is documented. Decisions there are side-effect-free, so retries are safe; you just pay again for the input tokens. | verified (contract); retry cost inferred |
| 5 | `state` holds `title`, `excerpt` **and `candidates`**. | Contract-valid (object state is accepted). But the candidate list is redundant with `criteria`, and TypeSafe documents that irrelevant state lowers accuracy. Candidates belong only in `criteria` (https://docs.typesafe.ai/model-jaggedness). | contract verified; harm inferred |
| 6 | `"inbox": "No clearly appropriate space"` as a choice option. | Contract-valid. However, a choice "always picks an option... possibly with a high probability". TypeSafe recommends a separate `noul` "does any option fit?" question rather than a none-option (https://docs.typesafe.ai/patterns/companion-noul). | verified |
| 7 | "Jev returns a bounded choice with probabilities **and optional related classification questions**." | Jev never returns questions. The caller must ask every question up front: up to 20 per call on the reseller, unbounded within context on TypeSafe. Related classifications (type, links) are extra questions in the same request. | verified |
| 8 | Response shape is unspecified ("do not hard-code assumptions"). | Now documented on both hosts: `answers.<qid> = {type:"choice", choice, probabilities, confidence}`. `confidence` is derived from the top probability, so it adds no independent evidence (https://docs.typesafe.ai/confidence). | verified |
| 9 | Spec names "probabilities"; it implies they can drive auto-placement once calibrated. | The vendor claims calibration (RLCD training). Option-order bias is documented. Nothing has been independently measured. The spec's own rule "track precision rather than trusting self-reported confidence" stands. | vendor claim verified; independent evidence unknown |
| 10 | Provider limits are unknown. | Reseller: 20 questions, 2-24 labels (label at most 64 characters, description at most 400), instructions at most 1,000 characters, 32k tokens, 60 rpm, 10k/day/key. TypeSafe: 1-255 options, 1-10 score levels, 64k/32k tokens. Liteblob's candidate list must be capped per provider. | verified |
| 11 | "Recommend links (`references`, `belongs_to`)" as a later Jev capability. | There is no ranking or link primitive. Links must be decomposed: one `noul` per (object, candidate) pair, or a `choice` over candidates. TypeSafe's re-ranking cookbook does the former (https://docs.typesafe.ai/cookbooks/rerank_typesafe.md). | primitive set verified; design inferred |
| 12 | Jev is "a third-party processor" (singular). | Via jev-ai.org: an unnamed operator with no DPA, a template privacy policy that allows "improve Service quality", and stored request history, plus an unnamed serving provider, plus TypeSafe. Via TypeSafe direct: one processor with a DPA, a no-training commitment and optional zero data retention. | verified (policies); hop count inferred |
| 13 | Pricing is implicitly not a concern. | Reseller: $0.124-$0.242 per 1M input tokens (3-6x upstream). TypeSafe: $0.042/M. Either way it is negligible at Liteblob's volume (inferred). | verified |
| 14 | URL form `.../systemone/` with trailing slash. | Correct for the reseller (no slash gives a 308). TypeSafe's path has no trailing slash. | verified |

---

## 5. Other things named "Jev" (avoid confusion)

| Name | What it is | Status / source |
| - | - | - |
| **Jev (TypeSafe AI)** | The model. Canonical API at `api.typesafe.ai`. | verified: https://docs.typesafe.ai/introduction |
| **jev-ai.org ("Jev AI")** | Unnamed reseller with playground and API. Covered by this doc. | verified: https://jev-ai.org/about/ |
| **jevmodel.io** | Separate reseller. `POST jevmodel.io/api/v1/decisions`, credits, Stripe. | verified: https://jevmodel.io/ |
| **jevapi.io** | "Independent JEV guide by the BeatAPI team". Not the official site. Access goes through BeatAPI. | verified: https://jevapi.io/ |
| **Djev (djev.dev)** | Separate decision service, "Powered by Maisa". Accepts text and images. `POST https://api.djev.dev/v1/request` ("Draft preview"). | verified: https://djev.dev/ |
| **SemIf (formerly OpenJev)** | Open-source technique for reading option logits from open models. "Independent; not affiliated with Jev or TypeSafe." | verified: https://github.com/TheoLeeCJ/SemIf-OpenJev |
| **Jev-Omni** | Described by jev-ai.org as a 12B open-weights multimodal decision model on a Gemma base. Not traced to its publisher. | reported only by https://jev-ai.org/jev-omni/ - unverified |
| **Laya** (not named Jev, but often compared) | Open-weights decision model from ConvAI Innovations. | verified (title): https://laya.convaiinnovations.com/ |
| **Gateways serving TypeSafe Jev** | OpenRouter `typesafe/jev-1.13` via the Decisions API (`openRouter.alpha.decisions.create`). Netlify AI Gateway. | verified: https://openrouter.ai/typesafe/jev-1.13, https://openrouter.ai/docs/client-sdks/typescript/sdks/decisions/README.md, https://www.netlify.com/changelog/typesafe-jev-ai-gateway/ |

Naming rule for Liteblob (inferred): call the feature **placement**, not "Jev". Name providers by host, for example `typesafe`, `workers-ai-clef`, `jev-ai-org`. Rename `JEV_BASE_URL`/`JEV_API_KEY` to provider-scoped secrets such as `TYPESAFE_API_KEY`.

---

## 6. Alternatives for the same job

The job: pick one logical space from N authorized candidates with usable probabilities, detect "none fits", and later suggest links.

| Option | Shape | Notes | Status |
| - | - | - | - |
| **Cloudflare Workers AI Clef** (`@cf/cloudflare/clef-flash`, 9B, 24,576-token context, $0.038/M input; `@cf/cloudflare/clef`, 27B, 65,536-token context, $0.24/M) | The same `state` + `questions` (`noul`/`choice`/`score`) shape, called via `env.AI.run(...)`. Up to 64 questions. No output-token charge. **Zero data retention.** | Runs inside Cloudflare, Liteblob's existing processor, so there is no new third party. Caveat: "the text `state` is truncated to fit the remaining space", which is silent truncation. The adapter must enforce the budget itself. Max choice options not found in docs. | verified: https://developers.cloudflare.com/workers-ai/models/clef-flash/, https://developers.cloudflare.com/workers-ai/models/clef/ |
| **TypeSafe direct** | Section 3.2. | Has a DPA, a no-training commitment and enterprise zero data retention. Adds one new processor (US-hosted). | verified |
| **OpenRouter Decisions API** | `POST /api/alpha/decisions`, same envelope. Routes to Jev and other decision models. | Marked "Alpha: the shape may change". Adds OpenRouter as a processor. | verified: https://openrouter.ai/docs/client-sdks/typescript/sdks/decisions/README.md |
| **OpenAI Decisions API** (`gpt-6-luna`) | `POST /v1/decisions` with `input` (not `state`), questions given a `name`, type `predicate` (not `noul`), and an `answers` **array**. | Generally available. The shape differs from Jev's, which is another reason the adapter must own the wire format. | verified: https://developers.openai.com/api/docs/guides/decisions |
| **Claude with structured outputs** (e.g. `claude-haiku-5-5`, $0.10/M input and $0.50/M output for prompts up to 100k tokens) | Use `output_config.format` with a JSON schema, `enum` over candidate keys, and a numeric confidence field. | Schema-valid output is guaranteed and `enum` is supported. **No logprobs**: the Messages API reference has no logprob parameter, so any probability is verbalized or estimated by sampling. It needs heavier calibration (permuted option order, k-sample voting, post-hoc fitting). Good as a reviewer or second opinion and for richer link rationale. | structured outputs and pricing verified: https://platform.claude.com/docs/en/build-with-claude/structured-outputs, https://platform.claude.com/docs/en/about-claude/pricing; no-logprobs inferred from https://platform.claude.com/docs/en/api/messages/create |
| **Embedding similarity over FTS candidates** (Workers AI `bge-m3`, `qwen3-embedding-0.6b`, `embeddinggemma-300m`, `bge-reranker-base`) | Embed the object and each space profile (name, description, centroid of member titles). Score by cosine or reranker, then softmax with a temperature fitted per org. | Cheapest, deterministic, local to Cloudflare, and needs no new processor. It has no notion of "none fits" beyond a threshold. It is the right **baseline** and fallback. | models verified in catalog: https://developers.cloudflare.com/workers-ai/models/ |
| **Small per-org classifier** | Logistic regression or a kNN head over embeddings plus metadata features, trained on accepted placements. | Becomes the best option once an org has a few hundred labeled placements (inferred). It is naturally calibratable and private. TypeSafe documents a similar "LLM features -> CatBoost" pattern (https://docs.typesafe.ai/cookbooks/autoresearch_feature_discovery.md). | inferred |

**Making "probabilities" trustworthy regardless of provider (inferred).** Treat every provider score as an uncalibrated raw signal, keyed by `(provider, modelVersion, promptTemplateVersion)`. Pin versioned model ids and reset or refit calibration whenever any of the three changes.

Log every suggestion with three things: the full raw distribution, the candidate set in the order it was shown, and the outcome. The outcome is one of: accepted as is, changed to another candidate, moved to inbox, or ignored. Ignored is *not* a negative label, because only shown and acted-on items are labeled; account for that selection bias.

Fit a monotone calibrator (isotonic regression, or temperature or Platt scaling when data is thin) mapping raw top-1 p to observed precision. Track Brier score, expected calibration error and a reliability diagram per org and globally.

Gate auto-placement on all of these at once:

- calibrated p1 at or above a threshold chosen for a target precision, for example 0.95;
- top-2 margin p1 - p2 at or above m, for example 0.3;
- the companion "any fits?" noul is high;
- for providers with known order bias, agreement under a shuffled option order.

Until roughly 200 or more labeled decisions exist for a calibrator, never auto-place; suggest only. Choice `confidence` fields are functions of p1 and add no information, so ignore them for gating.

---

## 7. Recommended stance for Liteblob (inferred)

1. **Do not use jev-ai.org for organizational content.** The operator is unnamed, the privacy policy is a template, there is no DPA, retention is unclear, it adds an extra processor hop, and prices are 3-6x upstream. It is fine for manual playground experiments with synthetic text.
2. **First implementation: `workers-ai-clef` adapter.** It stays inside the Cloudflare trust boundary, has zero data retention, and uses a Worker binding, so there is no secret to manage. In parallel, build the **embedding baseline**, which is needed anyway for candidate retrieval and as the fallback.
3. **Optional: `typesafe` adapter** for orgs that accept TypeSafe's DPA, run in shadow mode to compare accuracy and calibration.
4. Use one request per new object. Send a `choice` over at most K candidates, where K is the provider's limit and at most about 20 for UI reasons. Add a companion `noul` "fits any listed space", and optionally a `choice` over allowed object types. Batch link checks as `noul` questions per candidate object in the same call.
5. The spec's privacy, review and inbox policy in section 9 stays as written. Replace "Jev" with "placement provider".

---

## 8. Adapter interface (TypeScript)

Design goals: the core never sees provider wire formats. Every provider declares its limits and data posture. Option keys are adapter-owned, so Liteblob ids never have to fit a provider's key rules. Results carry enough provenance to calibrate and audit.

```ts
// ---------- Provider-neutral contract (core depends only on this) ----------

export type JsonValue =
  | string | number | boolean | null
  | JsonValue[] | { [k: string]: JsonValue };

/** A candidate the model may pick. `id` is a Liteblob id (space/object/type). */
export interface DecisionOption {
  id: string;
  /** Human-readable name the model reads; adapter derives a provider-safe key from it. */
  label: string;
  /** Boundary description ("what belongs here"), not a synonym of the label. */
  description: string;
}

export type DecisionQuestion =
  | { kind: "binary"; instructions: string; whenTrue?: string; whenFalse?: string }
  | { kind: "choice"; instructions: string; options: DecisionOption[] }
  | { kind: "scale"; instructions: string; levels: string[] /* low -> high */ };

export interface DecisionRequest {
  /** Stable hash of (redacted state, questions, option order, model, template version). */
  fingerprint: string;
  /** Already redacted/minimized; never contains candidate lists (those go in options). */
  state: string | { [k: string]: JsonValue };
  questions: Record<string, DecisionQuestion>; // keys: /^[a-z][a-z0-9_]{0,31}$/
  timeoutMs: number;
  signal?: AbortSignal;
}

export type DecisionAnswer =
  | { kind: "binary"; pTrue: number }
  | {
      kind: "choice";
      selectedId: string;                     // a DecisionOption.id, never a wire key
      distribution: Record<string, number>;   // keyed by DecisionOption.id, sums ~1
    }
  | { kind: "scale"; expected: number; distribution: number[] /* index = level */ };

export type ScoreKind =
  | "model-probability"   // Jev/Clef/Decisions-style distributions
  | "verbalized"          // LLM self-reported confidence
  | "sampled"             // k-sample vote frequencies
  | "similarity-softmax"  // embedding/reranker scores
  | "classifier";         // trained per-org model

export interface DecisionResult {
  provider: string;          // e.g. "workers-ai-clef", "typesafe", "jev-ai-org"
  model: string;             // requested id/alias
  modelVersion: string;      // resolved build actually used (pin + log)
  providerRequestId?: string;
  scoreKind: ScoreKind;
  answers: Record<string, DecisionAnswer>;
  usage: { inputTokens?: number; outputTokens?: number; costMicroUsd?: number };
  latencyMs: number;
}

export type DecisionErrorKind =
  | "invalid_request"   // our bug or limit violation; do not retry
  | "input_too_large"   // shrink state / fewer options; do not retry as-is
  | "auth" | "quota"    // operator action needed
  | "rate_limited" | "unavailable" | "timeout" | "cancelled"
  | "duplicate"         // idempotency collision; consult our own store
  | "bad_response";     // failed schema parse of provider output

export interface DecisionError {
  kind: DecisionErrorKind;
  retryable: boolean;
  retryAfterMs?: number;
  providerStatus?: number;
  providerCode?: string;
  message: string;           // safe to log: never includes state or secrets
}

export type DecisionOutcome =
  | { ok: true; result: DecisionResult }
  | { ok: false; error: DecisionError };

export interface ProviderCapabilities {
  questionKinds: ReadonlyArray<DecisionQuestion["kind"]>;
  maxQuestions: number | null;          // jev-ai.org 20, Clef 64, TypeSafe null
  choiceOptions: { min: number; max: number }; // jev-ai.org 2..24, TypeSafe 1..255
  maxOptionLabelChars?: number;         // jev-ai.org 64
  maxOptionDescriptionChars?: number;   // jev-ai.org 400
  maxInstructionChars?: number;         // jev-ai.org 1000
  scaleLevels: { min: number; max: number };
  contextTokens: number;                // per request
  truncatesStateSilently: boolean;      // Clef: true -> adapter must pre-trim
  supportsIdempotencyKey: boolean;
  knownOptionOrderBias: boolean;        // TypeSafe documents it
  dataPosture: {
    processor: string;                  // legal entity, or "unknown"
    dpa: boolean;
    zeroRetention: boolean | "on-request";
    trainsOnCustomerData: boolean | "unknown";
    region?: string;
  };
}

export interface DecisionProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  /** Pure validation against capabilities before any network I/O. */
  validate(req: DecisionRequest): DecisionError | null;
  decide(req: DecisionRequest): Promise<DecisionOutcome>;
}

// ---------- Placement layer (Liteblob-specific, provider-agnostic) ----------

export interface Calibrator {
  /** Maps a raw top-1 probability to calibrated precision for this key. */
  calibrate(key: CalibrationKey, raw: number): number | null; // null = not enough data
  record(key: CalibrationKey, raw: number, correct: boolean): void;
}
export interface CalibrationKey { provider: string; modelVersion: string; templateVersion: string; orgId?: string }

export interface PlacementSuggestion {
  objectId: string;
  ranked: Array<{ spaceId: string; raw: number; calibrated: number | null }>;
  anyFits: number | null;     // companion binary question
  margin: number;             // ranked[0].raw - ranked[1].raw
  action: "suggest" | "auto_place" | "stay_in_inbox";
  provenance: Pick<DecisionResult, "provider" | "model" | "modelVersion" | "scoreKind" | "providerRequestId">
    & { fingerprint: string; templateVersion: string; decidedAt: string };
}
```

Adapter rules (inferred from the contracts above):

- **Wire keys.** Map each `DecisionOption.id` to a short readable slug that is unique and within the provider's length limit (at most 64 characters on jev-ai.org). Keep the reverse map in the adapter, never in the prompt. Reject any provider answer whose key is not in the map (`bad_response`).
- **Parse, never trust.** Validate every response with a schema (Zod or valibot) per provider. Renormalize distributions that sum to 1 within a small tolerance, and reject the rest.
- **Errors.** Map each provider's statuses into `DecisionErrorKind`:
  - jev-ai.org: 422 means `input_too_large`; 409 means `duplicate`; 499 means `cancelled`; 502, 503 and 504 mean `unavailable` or `timeout`.
  - TypeSafe: 400 with `max_tokens_exceeded` means `input_too_large`; 422 means `invalid_request`; 529 means `unavailable`.
- **Idempotency.** Liteblob stores `DecisionResult` keyed by `fingerprint` *before* acting on it. A retry first checks the store. Send `Idempotency-Key = fingerprint` only where `supportsIdempotencyKey` is true.
- **Budgets.** Pre-trim `state` to the provider's token budget in the adapter, especially for Clef, which truncates silently. Never rely on provider truncation.
- **Order bias.** When `knownOptionOrderBias` is true, shuffle options deterministically from `fingerprint` and record the order shown. For high-stakes auto-placement, a second call with the order reversed can serve as an agreement check.
- **Secrets.** Secrets live only in Worker bindings, and errors and logs never include `state`. This matches spec section 9.
