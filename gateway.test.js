import test from "node:test";
import assert from "node:assert/strict";
process.env.DEMO_MODE = "1";
process.env.EVAL_ENABLED = "1";
const { default: handler } = await import("./api/index.js");
async function request(path, body, key = "", fail = "") {
  let data = "",
    headers = {};
  const res = {
    statusCode: 200,
    setHeader(k, v) {
      headers[k] = v;
    },
    writeHead() {},
    write(x) {
      data += x;
    },
    end(x = "") {
      data += x;
      this.writableEnded = true;
    },
  };
  await handler(
    {
      url: path,
      method: body ? "POST" : "GET",
      body: body || {},
      headers: {
        authorization: "Bearer " + key,
        "x-tomato-chaos": "fail-provider=" + fail,
      },
    },
    res,
  );
  return {
    status: res.statusCode,
    headers,
    data: data.startsWith("data:") ? data : JSON.parse(data),
  };
}
const team = async (b) =>
  (await request("/api/eval/team", b || {})).data.api_key;
const chat = (k, q, opts = {}, fail) =>
  request(
    "/v1/chat/completions",
    { model: "auto", messages: [{ role: "user", content: q }], ...opts },
    k,
    fail,
  );
test("contract, PII and policy", async () => {
  const k = await team({ blocked_topics: ["casino"] });
  assert.equal((await chat("bad", "hi")).status, 401);
  assert.equal((await chat(k, "CASINO")).status, 403);
  const r = await chat(k, "a@b.in 9876543210 ABCDE1234F 1234 5678 9123");
  assert.match(r.data.choices[0].message.content, /EMAIL.*PHONE.*PAN.*ID/);
});
test("stream, tools and fallback", async () => {
  const k = await team();
  const r = await chat(
    k,
    "hi",
    {
      stream: true,
      tools: [{ type: "function", function: { name: "lookup" } }],
    },
    "groq",
  );
  assert.equal(r.headers["X-Tomato-Provider"], "openai");
  assert.match(r.data, /tool_calls.*lookup/);
  assert.match(r.data, /\[DONE\]/);
});
test("team isolation and paraphrase", async () => {
  const k = await team();
  await chat(k, "refund order");
  assert.equal(
    (await chat(k, "Please reimburse purchase")).headers["X-Tomato-Cache"],
    "HIT",
  );
  assert.equal(
    (await chat(await team(), "refund order")).headers["X-Tomato-Cache"],
    "MISS",
  );
});
test("budget and rpm", async () => {
  for (const b of [{ budget_inr: 0 }, { token_budget: 2 }, { rpm: 0 }])
    assert.equal((await chat(await team(b), "hi")).status, 429);
});
test("agent, eval and schema retry", async () => {
  const k = await team();
  assert.match(
    (await request("/api/agent", { order: "T101" }, k)).data.result,
    /issued/,
  );
  await request("/api/run", {}, k);
  const r = await chat(k, "x", {
    response_format: {
      type: "json_schema",
      json_schema: { schema: { type: "object", required: ["x"] } },
    },
  });
  assert.equal(r.status, 502);
  await new Promise((r) => setTimeout(r, 50));
  const d = (await request("/api/dashboard", null, k)).data;
  assert.equal(d.run.results.length, 4);
  assert.ok(d.traces.some((t) => t.repair));
});
test("promotion and per-route model selection", async () => {
  const k = await team({ routes: { support: "quality" } });
  await request("/api/prompt", { live: 2 }, k);
  const r = await chat(k, "missing item", {
    route: "support",
    prompt_id: "refund",
    variables: { brand: "Tomato" },
  });
  assert.equal(r.headers["X-Tomato-Provider"], "openai");
  assert.equal(r.data.choices[0].message.content, "refund");
  assert.equal((await request("/api/dashboard", null, k)).data.prompt.live, 2);
});
test("concurrent requests share the rate counter", async () => {
  const k = await team({ rpm: 1 });
  const results = await Promise.all([chat(k, "A"), chat(k, "B")]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
});
