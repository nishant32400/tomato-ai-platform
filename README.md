# Tomato AI Gateway

[Architecture](ARCHITECTURE.md) · [Hosted demo](https://tomato-ai-platform-sooty.vercel.app) · Node.js 22+ · Vanilla HTML · optional Upstash Redis

One OpenAI-compatible endpoint for product teams. The hosted gateway uses **Groq GPT-OSS 20B** and **Gemini 3.5 Flash-Lite** with Upstash Redis. Check [production status](https://tomato-ai-platform-sooty.vercel.app/api/status) for enabled providers and persistence. Local runs without Redis use process memory and lose state on restart. Use synthetic data only. Public test hooks consume free quotas. Dashboard spend is an estimate based on configured rates, not an invoice.

## Live verification

The production smoke test forced failure of each provider in turn and checked the fallback traces. It completed a stream, resolved mock order T101 for ₹449 and recorded 17 traces including 12 model evaluations. A separate two-request-per-minute team returned a cache miss, a cache hit, then HTTP 429. Prompt v2 remained live on the next dashboard request for that team.

| Model | v1 correct | v2 correct | v1 mean latency | v2 mean latency |
| --- | ---: | ---: | ---: | ---: |
| Groq GPT-OSS 20B | 1/3 | 2/3 | 500 ms | 380 ms |
| Gemini 3.5 Flash-Lite | 2/3 | 3/3 | 434 ms | 435 ms |

These are results from one run of the three synthetic examples. Use a larger held-out dataset before choosing a model for production.

## Try it in two minutes

1. Run `npm ci && npm start` and open http://127.0.0.1:3000. With no credentials, the dashboard creates a demo team.
2. Choose **Refund agent** and resolve T101. The model requests a tool, which checks a mock order and claims the ₹449 refund once. Repeat for the already-refunded result. T102 is ineligible. The model never supplies the amount. Both model turns go through the same gateway function as HTTP traffic.
3. Refresh **Overview** for the two traces. In **Prompts & evals**, compare the two versions on three labeled examples across configured models, then promote v2. Simulation scores are fixtures and do not measure model quality.
4. In **Teams & keys**, set a blocked topic, a route policy such as `{"support":"quality"}`, or a budget. A team key works only within its team. Use an admin key to list teams, see spend or issue another key.

## Contract

```sh
BASE=https://tomato-ai-platform-sooty.vercel.app
curl -s "$BASE/api/eval/providers"
KEY=$(curl -s -X POST "$BASE/api/eval/team" -H 'Content-Type: application/json' \
  -d '{"rpm":60,"budget_inr":20,"blocked_topics":["casino"]}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).api_key')
curl -N "$BASE/v1/chat/completions" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"What is the capital of France?"}]}'
```

The endpoint accepts one choice, tools, tool_choice and JSON schema response_format. SSE ends with [DONE]. To use the promoted classifier send this body with the same bearer token.

```json
{"model":"auto","route":"support","prompt_id":"refund","variables":{"brand":"Tomato"},"messages":[{"role":"user","content":"Pizza arrived cold"}]}
```

POST /api/prompt accepts version (template string), live (one-based version number), or dataset (question/answer pairs). POST /api/run starts the comparison. GET /api/dashboard returns the latest results, settings and traces. POST /api/agent accepts {"order":"T101"}. With admin bearer auth POST /api/teams creates a team and POST /api/keys accepts its id. In live mode POST /api/settings requires a team bearer token and X-Admin-Key.

## Live configuration

Set environment variables in Vercel or a local ignored .env. Deploy with the Vercel CLI from the repository root. The static site is public/index.html. Rewrites send API calls to api/index.js.

- Set DEMO_MODE=0 with GROQ_API_KEY and GEMINI_API_KEY for direct free-tier accounts. GROQ_MODEL and GEMINI_MODEL override model IDs. OPENAI_API_KEY is optional. Alternatively set USE_VERCEL_AI=1 on a Vercel project with enabled AI Gateway credits for Google and OpenAI via OIDC. The direct provider adapters are independent. The Vercel option shares an upstream dependency.
- Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN or KV_REST_API_URL and KV_REST_API_TOKEN. Confirm persistent=true at /api/status.
- Set ADMIN_KEY to a long random secret. Use EVAL_ENABLED=1 only for judging. It enables unauthenticated team creation and the chaos header. Disable it for paid traffic to avoid unbounded key creation. Local server defaults to hooks enabled.
- Before using paid models update the example micro-INR/token rates in providers.js to match contracts and exchange rates. Costs are estimates. Never commit credentials.

## Walkthrough

The control plane, gateway, agent and jobs are separate modules in one serverless function for this demo. Redis is the optional external service. Jobs share the function lifetime and are not independently deployed workers.

- **Hot path.** Verify a hashed key, check fixed-minute RPM per key, expand templates, block case-insensitive substrings and mask email, phone, Aadhaar and PAN patterns including Devanagari digits. Look up cache, reserve team budget atomically, call upstream, reconcile using provider usage. A conservative byte-based input estimate plus maximum output (default 512) can reject small budgets early. Budgets are cumulative. Schema requests buffer before streaming, validate with Ajv and retry once. No bodies or credentials go into traces.
- **Routing.** Known model IDs take priority. Unknown names follow the route or team policy. Cheapest ranks by output rate, fastest by latest successful response time, quality uses a fixed model preference. On transient failures retry once with 60–120 ms jitter then fall back. Timeout is 15 seconds per attempt. Three failed calls open the provider breaker for 30 seconds. One subsequent probe can close it on success. No transparent replay after streaming starts. Interrupted streams may lack final usage.
- **Cache safety.** Per-team keys include routing and generation settings. A local 256-dimensional feature-hashing embedding uses a small refund synonym dictionary, surface words and cosine similarity. Require identical normalized term order as a second check. This intentionally misses many paraphrases. Skip multi-turn, numeric, redacted, tool, structured, positive-temperature and chaos requests. Check TTL at read time and inspect up to 40 candidates. Cached responses preserve original usage metadata but incur zero new spend.
- **Async work.** After accounting, waitUntil schedules metadata delivery to a Redis list and a bounded Lua drain to the latest 5,000 traces. Local mode defers an in-memory append. Dashboard statistics cover retained traces. Evals run in the background through the same gateway and count against limits. A function timeout can interrupt a run. There is no durable job retry or exactly-once guarantee.
- **At 10× traffic.** In-memory state fragments first. With Redis, sequential REST calls, candidate reads and global trace scans dominate. Co-locate Redis, pipeline reads, partition traces by team, roll up percentiles, and move evals and trace consumers into dedicated queue workers. Restrict schema complexity and protect public hooks before exposing paid providers.

## Verification

- `npm test` runs offline contract tests.
- `npm run smoke -- https://tomato-ai-platform-sooty.vercel.app` checks both chaos targets, streaming, the refund tool, traces and the comparison job. Uses model credits if run against live providers.
- `npm run load` against a local demo server warms 50 streams then times 50 concurrent SSE completions with cache disabled. On the development Mac with Node 25.2.1, p50 was **6.81 ms** and p95 **7.40 ms**. This includes loopback HTTP and the deterministic simulator with no network provider time. It does not establish deployed p95 or Redis performance.
