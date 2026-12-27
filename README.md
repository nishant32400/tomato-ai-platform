# Tomato AI Gateway

[Architecture](ARCHITECTURE.md) · [Hosted demo](https://tomato-ai-platform-sooty.vercel.app) · Node.js 22+ · Vanilla HTML · optional Upstash Redis

One OpenAI-compatible endpoint for product teams. The hosted gateway uses **Groq GPT-OSS 20B** and **Gemini 3.5 Flash-Lite** with Upstash Redis. Check [production status](https://tomato-ai-platform-sooty.vercel.app/api/status) for enabled providers and persistence. Local runs without Redis use process memory and lose state on restart. Use synthetic data only. Public test hooks consume free quotas. Dashboard spend is an estimate based on configured rates, not an invoice.

## Live verification

The production smoke test forced failure of each provider in turn and checked the fallback traces. It completed a stream, resolved mock order T101 for ₹449 and recorded 17 traces including 12 model evaluations. A separate two-request-per-minute team returned a cache miss, a cache hit, then HTTP 429. Prompt v2 remained live on the next dashboard request for that team.

| Model | v1 correct | v2 correct | v1 mean latency | v2 mean latency |
| --- | ---: | ---: | ---: | ---: |
| Groq GPT-OSS 20B | 2/3 | 3/3 | 344 ms | 390 ms |
| Gemini 3.5 Flash-Lite | 3/3 | 3/3 | 4,606 ms | 4,824 ms |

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

## Quality routing

Create a team with `{"policy":"quality"}` or configure a named route such as `{"classifier":"quality"}`. Run **Compare models**. The next automatic request on that policy prefers the model with the highest accuracy for the active version. Lower mean latency breaks ties. Before a complete comparison the gateway uses a configured preference, Gemini by default. The hosted check selected Gemini for v1 in the run above.

The evaluation function pins each sample to its target model, retries temporary outages and saves progress in Redis after each sample. Repeating `POST /api/run` after failure or a stale checkpoint resumes unchanged inputs. Changing the dataset invalidates previous routing scores.

## Cache and privacy

A request for “What is the capital of France?” followed by “Please tell me the capital of France.” produced a live semantic hit. Switching the country to Germany missed. Inspect `X-Tomato-Cache-Type` for `semantic` or `exact`. Eligible new messages are sent to Gemini Embedding 2 even if the completion goes to Groq. Exact hits avoid embedding calls. Embedding quota is separate from the completion ledger. Set team TTL to zero to opt out.

Phone, email, Aadhaar and PAN patterns are masked before upstream calls. Hindi phone and Aadhaar labels and Devanagari digits are covered by tests. Use synthetic data. Pattern-based redaction can miss personal information.

## A/B routing and shadow comparisons

Open **Overview → Traffic experiments**. Both modes start off. Apply one mode, send prompts in the chat playground and refresh Overview. Turn the mode off after testing. You can also call `POST /api/experiments` with a team bearer token.

| Body | Effect |
| --- | --- |
| `{"ab_percent":50}` | Assign automatic requests to Groq (A) or Gemini (B). Use a stable opaque `user` value for a sticky assignment. Inspect `X-Tomato-Variant`. |
| `{"shadow_percent":10}` | Sample eligible completions for a second background call. Both calls count toward limits. The client receives only the primary response. |
| `{}` | Disable both modes. |

`GET /api/dashboard` returns `experiments.arms` with request counts, p95, errors, fallbacks and estimated cost. The shadow report includes paired latency and spend totals and normalized text matches. Exact agreement is not an accuracy score. See [architecture and limitations](ARCHITECTURE.md).

## Read-only MCP

Connect a stateless Streamable HTTP client to `https://tomato-ai-platform-sooty.vercel.app/api/mcp` with a bearer token. The endpoint supports JSON responses to POST. Team credentials can query their own spend and experiment results. An admin token can rank the top ten teams by estimated spend across retained traces. Use only trusted clients with admin credentials.

```sh
curl -s "$BASE/api/mcp" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"team_spend","arguments":{"period":"yesterday"}}}'
```

Periods are `today`, `yesterday` (UTC) or `retained`. The dashboard and MCP use the latest 5,000 platform traces. Historical rankings can be incomplete. Team tokens also support `experiment_report` with empty arguments.

## Verification

- `npm test` runs offline contract tests.
- `node experiments-smoke.js` checks the hosted semantic hit, entity guard, A/B assignment, shadow metrics and team-scoped MCP tools. It uses a new team and live provider quotas.
- `node load-live.js` seeds a new team's cache and runs two consecutive bursts of 50 SSE requests against production. It verifies cache hits, stream termination and trace delivery. Only the seed call needs a completion.
- `npm run smoke -- https://tomato-ai-platform-sooty.vercel.app` checks both chaos targets, streaming, the refund tool, traces and the comparison job. Uses model credits if run against live providers.
- `npm run load` against a local demo server warms 50 streams then times 50 concurrent SSE completions with cache disabled. On the development Mac with Node 25.2.1, p50 was **6.81 ms** and p95 **7.40 ms**. This includes loopback HTTP and the deterministic simulator with no network provider time. It does not establish deployed p95 or Redis performance.

### Hosted load test

The following Vercel run used the production Redis database and two consecutive bursts of 50 concurrent cached SSE responses. All 100 responses completed and the dashboard retained all 102 traces including warmup.

| Burst | Gateway p50 | Gateway p95 | Client p50 | Client p95 |
| --- | ---: | ---: | ---: | ---: |
| Initial | 123.50 ms | 150.22 ms | 1,164.71 ms | 1,328.50 ms |
| Warm | 8.08 ms | 138.73 ms | 285.66 ms | 424.22 ms |

The hosted **p95 target of 50 ms remains unmet**. Server-Timing measures entry into the gateway through cache lookup, immediately before SSE serialization. Client timing includes network transfer through the final event. A cached burst avoids model latency and does not establish uncached provider throughput. Free-tier limits and instance warmup can affect repeat runs.
