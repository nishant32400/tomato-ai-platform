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
key = (await request("/api/eval/team", {})).api_key;
const { providers } = await request("/api/eval/providers");
const body = {
  model: "auto",
  messages: [{ role: "user", content: "What is the capital of France?" }],
};
for (const name of providers) {
  const r = await request("/v1/chat/completions", body, {
    "X-Tomato-Chaos": "fail-provider=" + name,
  });
  console.log("failed", name, "served", r.model, r.choices[0].message.content);
}
assert.match(
  await request("/v1/chat/completions", { ...body, stream: true }),
  /\[DONE\]/,
);
console.log(await request("/api/agent", { order: "T101" }));
await request("/api/run", {});
for (let i = 0; i < 25; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const d = await request("/api/dashboard");
  if (d.run?.state === "running") continue;
  console.log(d.run, d.traces.length, "traces");
  assert.equal(d.run?.state, "complete");
  process.exit(0);
}
throw Error("Eval timed out");
