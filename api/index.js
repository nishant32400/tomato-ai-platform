import { get, set, list, push, background, persistent } from "../store.js";
import { providers, demo, fault, redact } from "../providers.js";
import { hash } from "../cache.js";
import { teamFor, chat } from "../gateway.js";
import { initial, evaluate, agent } from "../jobs.js";
const env = process.env;
const hooks = env.EVAL_ENABLED === "1";
const policies = ["cheapest", "fastest", "quality"];
function settings(b, t = {}) {
  const {
    rpm = 60,
    budget_inr = 100,
    token_budget = 100000,
    blocked_topics = [],
    policy = "cheapest",
    routes = {},
    threshold = 0.92,
    ttl = 600,
    name = "Support",
  } = { ...t, ...b };
  if (
    ![rpm, token_budget, ttl].every(Number.isSafeInteger) ||
    ![rpm, budget_inr, token_budget, ttl, threshold].every(
      (x) => Number.isFinite(x) && x >= 0,
    ) ||
    threshold > 1 ||
    !Array.isArray(blocked_topics) ||
    !blocked_topics.every((x) => typeof x === "string" && x) ||
    !routes ||
    typeof routes !== "object" ||
    ![policy, ...Object.values(routes)].every((x) => policies.includes(x)) ||
    typeof name !== "string"
  )
    throw fault(400, "Invalid team settings");
  return {
    rpm,
    budget_inr,
    token_budget,
    blocked_topics,
    policy,
    routes,
    threshold,
    ttl,
    name: redact(name).slice(0, 50),
  };
}
async function issue(id) {
  const api_key = "tm_" + crypto.randomUUID().replaceAll("-", "");
  await set("key:" + hash(api_key), id);
  return { api_key };
}
async function create(b) {
  const id = crypto.randomUUID();
  await set("team:" + id, { ...settings(b), id });
  await set("prompt:" + id, initial);
  await push("teams", id, 1000);
  return issue(id);
}
async function handle(req, res, path, b) {
  const key = (req.headers.authorization || "").replace(/^Bearer /, "");
  const post = req.method === "POST";
  if (path === "/api/status")
    return { demo, persistent, hooks, providers: providers.map((p) => p.name) };
  if (post && path === "/v1/chat/completions") {
    const fail = hooks
      ? req.headers["x-tomato-chaos"]?.match(/^fail-provider=(.+)$/)?.[1]
      : null;
    return chat(
      req.headers.authorization?.startsWith("Bearer ") ? key : "",
      b,
      fail,
      res,
    );
  }
  if (hooks && path === "/api/eval/providers")
    return { providers: providers.map((p) => p.name) };
  if (post && hooks && path === "/api/eval/team") return create(b);
  const admin = env.ADMIN_KEY && key === env.ADMIN_KEY;
  if (admin && path === "/api/teams") {
    if (post) return create(b);
    return Promise.all((await list("teams")).map((id) => get("team:" + id)));
  }
  if (admin && post && path === "/api/keys" && (await get("team:" + b.id)))
    return issue(b.id);
  if (admin && path === "/api/traces") return list("traces", 5000);
  if (path.startsWith("/api/eval/")) throw fault(404, "Disabled");
  const t = await teamFor(key);
  if (!t) throw fault(401, "Enter a team key");
  const id = t.id;
  if (path === "/api/dashboard")
    return {
      team: t,
      prompt: await get("prompt:" + id),
      run: await get("run:" + id),
      traces: (await list("traces", 5000)).filter((r) => r.team === id),
    };
  if (
    post &&
    path === "/api/settings" &&
    (admin ||
      demo ||
      (env.ADMIN_KEY && req.headers["x-admin-key"] === env.ADMIN_KEY))
  ) {
    await set("team:" + id, { ...settings(b, t), id });
    return { saved: true };
  }
  if (post && path === "/api/prompt") {
    const p = await get("prompt:" + id);
    if (typeof b.version === "string" && b.version.trim())
      p.versions.push(redact(b.version));
    if (Number.isInteger(b.live) && p.versions[b.live - 1]) p.live = b.live;
    if (b.dataset) {
      if (
        !Array.isArray(b.dataset) ||
        !b.dataset.length ||
        !b.dataset.every(
          (a) =>
            Array.isArray(a) &&
            a.length === 2 &&
            a.every((s) => typeof s === "string"),
        )
      )
        throw fault(400, "Expected question and answer pairs");
      p.dataset = b.dataset.map((pair) => pair.map(redact));
    }
    await set("prompt:" + id, p);
    return p;
  }
  if (post && path === "/api/run") {
    const run = { state: "running", results: [] };
    await set("run:" + id, run);
    background(evaluate(key, id, run));
    return run;
  }
  if (post && path === "/api/agent") return agent(key, id, b.order);
  throw fault(403, "Access denied");
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    let b = req.body;
    if (b === undefined) {
      b = "";
      for await (const part of req) {
        b += part;
        if (b.length > 1000000) throw fault(413, "Too large");
      }
    }
    if (typeof b === "string") b = JSON.parse(b || "{}");
    const url = new URL(req.url, "http://local");
    const result = await handle(
      req,
      res,
      url.searchParams.get("path") || url.pathname,
      b,
    );
    if (!res.writableEnded) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result));
    }
  } catch (e) {
    if (res.headersSent) return res.end();
    res.statusCode = e.status || (e instanceof SyntaxError ? 400 : 500);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        error: {
          message: e.status ? e.message : "Request failed",
          type: res.statusCode === 429 ? "rate_limit_error" : "request_error",
        },
      }),
    );
  }
}
