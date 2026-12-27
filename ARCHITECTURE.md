# Tomato AI Platform architecture

Tomato gives teams a single OpenAI-compatible chat endpoint. The hosted deployment uses a static dashboard, two Node.js functions on Vercel, Upstash Redis, and two external providers. Chat, admin, MCP, and refunds share the main function. The evaluation endpoint has a separate 60-second invocation. Redis lets different function instances share state.

## System map

```mermaid
flowchart LR
    Client[Product team] -->|POST /v1/chat/completions| Gateway
    UI[Dashboard] -->|/api| API
    UI -->|POST /api/run| Eval[Evaluation function]
    subgraph Vercel["Main function"]
        MCP[MCP client] --> API
        API[Control plane] --> Agent[Refund agent]
        Agent --> Gateway
        Eval -.->|Shared module| Gateway
        Gateway -->|Eligible text| Embedding[Gemini Embedding 2]
        Gateway[Chat gateway] --> Router[Provider adapters]
        Gateway -.-> Writer[Trace writer]
    end
    Router --> Groq[Groq GPT-OSS 20B]
    Router --> Gemini[Gemini Flash-Lite]
    Gateway <--> Redis[(Upstash Redis)]
    Writer -->|Queue and trace history| Redis
    API <--> Redis
    Agent -->|Refund claims| Redis
    Eval -->|Results| Redis
```

Dashed arrows indicate background work. [Vercel rewrites](vercel.json) route chat and administration to [the HTTP handler](api/index.js). The [evaluation entry point](api/run.js) reuses the same handler and imports the gateway into its own process. The [dashboard](public/index.html) calls that handler. The [chat adapters](providers.js) and [embedding client](cache.js) read upstream credentials only on the server.

## Request path

1. **Authenticate and rate-limit.** [The gateway](gateway.js) hashes the bearer key, resolves the team, and increments a counter for that key and calendar minute. A 2 ms batching window groups concurrent admissions for the same key and minute. A Redis script resolves the team and allocates a distinct rate-limit count to each caller with INCRBY. Invalid keys return 401. Exceeding the team's RPM setting returns 429, including on cache hits.
2. **Apply policy.** If the caller supplies `prompt_id: "refund"`, load the team's live template and substitute variables. Reject blocked substrings case-insensitively with 403. Normalize Devanagari digits and redact matching phone numbers, email addresses, Aadhaar numbers, and PANs before calling a provider. Pattern matching can miss unusual formats.
3. **Choose a route.** An exact model ID takes priority. Unknown models, including `auto`, use the named route's policy or the team default. The gateway checks eligible requests for a cached response before reserving funds.
4. **Reserve budget.** A Redis Lua script checks and increments both team balances atomically. The reservation estimates input from serialized bytes and allows for the maximum output at the highest configured rates. It can reject a request that would have cost less. Insufficient budget returns 429.
5. **Generate and validate.** The gateway forwards ordinary streams as server-sent events. For JSON schema requests, it buffers the answer, validates it with Ajv, and permits one repair attempt with a new reservation. A second invalid answer returns 502.
6. **Settle and trace.** The gateway reconciles reservations against reported token counts and configured micro-rupee rates. For ordinary JSON responses this completes before the handler sends the answer. An SSE response can finish before settlement. Cache writes and trace delivery run in the background. Interrupted streams may lack final usage.

## Routing and failure recovery

| Policy | Ranking signal | Limitation |
| --- | --- | --- |
| `cheapest` | Lowest configured output-token rate | Input length can change the cheapest total |
| `fastest` | Latest successful provider latency | A single slow request can change the order |
| `quality` | Highest team eval accuracy on the live prompt, then lowest mean latency | Before a complete comparison, use QUALITY_PROVIDER or prefer Gemini. Classifier accuracy is only evidence for similar tasks. |

Each provider attempt has a 15-second timeout. For 429, 5xx, or a network failure, the adapter waits 60–120 ms and retries once before moving to the next provider. Upstream 400 and 422 responses stop the request. If every route is unavailable, the gateway returns 503. Once streaming starts, replaying on another provider could duplicate output or a tool call, so an interrupted stream ends.

The breaker is shared across teams per provider. Three failed calls after retries open it for 30 seconds. After cooldown, a Redis counter admits one probe in a 15-second window. Success resets the failure count. Another failure reopens the breaker. Concurrent updates to the failure count can race.

With `EVAL_ENABLED=1`, the header `X-Tomato-Chaos: fail-provider=groq` bypasses the cache and simulates failure for Groq. The injected failure contributes to shared breaker state. The same flag enables public test-team creation, which can consume free quotas. Disable it outside evaluation periods.

## Cache safety

[The cache](cache.js) partitions entries by team, policy, route, and generation options. It skips tool calls, multi-message conversations, structured output, positive temperatures, redacted inputs, and queries containing digits or selected operators.

A small exact-match cache keeps up to 128 entries per instance for at most ten seconds, bounded by entry expiry. Redis holds the latest 40 candidates per partition. Exact hits skip the embedding request. Eligible new queries of up to 500 characters go to Gemini Embedding 2 for a normalized 256-dimensional vector. This takes a separate Gemini quota request, even when Groq handles the completion. Embedding requests have a two-second timeout. On failure the gateway falls back to exact matches only. Set TTL to zero to disable the cache and embedding calls.

A semantic hit requires a cosine score at or above the configured threshold (default 0.92), a matching normalized text signature, and an unexpired entry (default 600 seconds). The signature removes selected polite prefixes, maps a few synonyms, and preserves word order and negation. “Please tell me the capital of France” can match “What is the capital of France?” but changing France to Germany forces a miss. This sacrifices recall for safety and cannot guarantee equivalence. Offline simulation uses a stub score to test guard logic without calling Gemini.

## Experiments and MCP

[Routing](routing.js) assigns eligible auto requests to A or B by hashing the team and caller-provided user ID, falling back to the request UUID. An exact model or chaos test takes priority. A/B traffic skips the cache. The report attributes errors and fallbacks to the assigned provider. Rates and costs cover the latest retained traces, including previous experiments with the same split.

Shadow mode samples eligible single-turn, non-streaming text completions after a primary response. A background gateway call targets the other provider with fallback disabled. Both calls use team RPM and budget. The report compares latency, estimated cost and reply agreement after trimming whitespace and ignoring case. Agreement does not measure correctness. The trace stores a match flag rather than reply text.

[The MCP endpoint](mcp.js) supports stateless HTTP POST with JSON-RPC responses. Team keys can read their own spend and experiment metrics. Admin authentication permits a global spend ranking. The endpoint has no write tools.

## Control plane and background work

[The storage module](store.js) uses Redis in production and process memory for local runs without Redis credentials. Restarting an in-memory instance clears its state.

| State | Redis keys | Behavior |
| --- | --- | --- |
| Access and settings | `key:<hash>`, `team:<id>`, `teams` | Multiple keys can share a team budget. Live settings changes require the team key and admin header. |
| Limits and routing | `rpm:…`, `usage:…`, `breaker:…`, `probe:…` | RPM resets by minute. Team token and rupee totals accumulate. |
| Prompts and evaluations | `prompt:<id>`, `run:<id>` | Each team has a refund classifier, version list, live pointer, dataset, and latest run. |
| Observability | `traceQueue`, `traces` | A background task pushes metadata, then drains up to 100 rows into a global history capped at 5,000. |
| Refunds | `refund:<team>:<order>` | A conditional Redis write permits a single successful refund claim per team and order. |

**Prompt promotion and evals.** Changing the live version affects the next request referencing that prompt. [The evaluation job](jobs.js) compares every stored version across configured models, using exact case-insensitive label matches, mean latency, and estimated cost. It uses the same gateway and team limits. Each sample pins the requested model, retries transient unavailability, and checkpoints counts and totals in Redis. The next POST resumes a failed or stale run if the dataset, templates and model list still match. Only complete comparisons update quality routing. A dataset change clears the old quality scores.

**Tracing.** The gateway records route, provider attempts, status, latency, tokens, estimated cost, cache and fallback flags. Trace records omit request and response bodies. The cache separately stores eligible answers, vector embeddings and hashed signatures. The dashboard filters retained traces by team and computes percentiles, error rate, cache hit rate, and spend. These figures cover a rolling history, while budget enforcement uses the cumulative ledger.

**Delivery limits.** Vercel's `waitUntil` lets work continue after the response within the function lifetime. A timeout can lose a trace before enqueue or leave an evaluation running. Retry a stale run at least 65 seconds after the last checkpoint. There is no autonomous retry worker.

## Refund walkthrough

For mock order T101, the [agent](jobs.js) calls the gateway with a required `resolve_order` tool. It verifies the returned name and order ID, looks up the mock record, and atomically claims the ₹449 refund. The application determines eligibility and amount. A second gateway call turns the tool result into a reply. A repeat request reports an existing refund. The two model turns produce separate traces. The mock tool uses its own rules independently of the versioned classifier.

## What changes at 10× traffic?

Provider quotas and sequential Redis REST calls are likely pressure points. Dashboard reads also scan up to 5,000 global traces for each team. Measure provider 429s, Redis latency, queue depth, and dashboard response size first. Then pipeline independent reads, index traces by team, precompute dashboard aggregates, and move evaluation and trace processing to durable workers. Keep budget reservation atomic when scaling the gateway.

See the [README](README.md) for setup, live results, and load-test scope. [Offline tests](gateway.test.js) cover core policies. The [smoke test](smoke.js) exercises both fallback directions, streaming, refunds, and prompt comparisons against a running deployment.
