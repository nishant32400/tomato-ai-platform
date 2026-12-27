import assert from "node:assert/strict";
const base = process.argv[2] || "http://127.0.0.1:3000";
let key = "";
async function request(path, body, extra = {}) {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
      ...extra,
    },
    signal: AbortSignal.timeout(30000),
  });
  const s = await r.text();
  if (!r.ok) throw Error(path + " " + r.status + " " + s.slice(0, 100));
  return s.startsWith("data:") ? s : JSON.parse(s);
}
console.log(await request("/api/status"));
key = (await request("/api/eval/team", { routes: { classifier: "quality" } }))
  .api_key;
const { providers } = await request("/api/eval/providers");
const body = {
  model: "auto",
  messages: [{ role: "user", content: "What is the capital of France?" }],
};
for (const name of providers) {
  // Request the actual primary model when failing the second provider.
  const model = name === "gemini" ? "gemini-3.5-flash-lite" : "auto";
  const r = await request(
    "/v1/chat/completions",
    { ...body, model },
    {
      "X-Tomato-Chaos": "fail-provider=" + name,
    },
  );
  if (name === "gemini") assert.notEqual(r.model, model);
  console.log("failed", name, "served", r.model, r.choices[0].message.content);
}
assert.match(
  await request("/v1/chat/completions", { ...body, stream: true }),
  /\[DONE\]/,
);
console.log(await request("/api/agent", { order: "T101" }));
await request("/api/run", {});
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const d = await request("/api/dashboard");
  if (d.run?.state === "running") continue;
  console.log(d.run, d.traces.length, "traces");
  assert.equal(d.run?.state, "complete");
  assert.equal(d.run.results.length, 2 * providers.length);
  if (providers.includes("gemini") && providers.includes("groq")) {
    for (const name of ["gemini", "groq"])
      assert.ok(
        d.traces.some(
          (t) => t.fallback && t.provider === name && t.status === 200,
        ),
        "Missing fallback trace for " + name,
      );
  }
  const top = d.run.results
    .filter((r) => r.version === 1)
    .sort((a, b) => b.accuracy - a.accuracy || a.ms - b.ms)[0];
  const answer = await request("/v1/chat/completions", {
    model: "auto",
    route: "classifier",
    prompt_id: "refund",
    variables: { brand: "Tomato" },
    messages: [{ role: "user", content: "Cold pizza" }],
  });
  console.log("quality policy", top.model, "served", answer.model);
  assert.equal(answer.model, top.model);
  process.exit(0);
}
throw Error("Eval timed out");
