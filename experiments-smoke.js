import assert from "node:assert/strict";
const base = process.argv[2] || "https://tomato-ai-platform-sooty.vercel.app";
let key = "";
async function call(path, body) {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(r.status, 200, path + " returned " + r.status);
  return {
    data: await r.json(),
    arm: r.headers.get("X-Tomato-Variant"),
    provider: r.headers.get("X-Tomato-Provider"),
    hit: r.headers.get("X-Tomato-Cache-Type"),
  };
}
key = (await call("/api/eval/team", {})).data.api_key;
const ask = (content, opts = {}) =>
  call("/v1/chat/completions", {
    model: "auto",
    messages: [{ role: "user", content }],
    ...opts,
  });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await ask("What is the capital of France?");
await wait(500);
const paraphrase = await ask("Please tell me the capital of France.");
console.log("cache", paraphrase.hit);
assert.equal(paraphrase.hit, "semantic");
assert.equal((await ask("What is the capital of Germany?")).hit, null);
await call("/api/experiments", { ab_percent: 100 });
const ab = await ask("Say hello", { user: "sample" });
console.log("variant", ab.arm, ab.provider);
assert.equal(ab.arm, "B");
await call("/api/experiments", { shadow_percent: 100 });
await ask("Reply only with OK");
const rpc = async (method, params) =>
  (await call("/api/mcp", { jsonrpc: "2.0", id: 1, method, params })).data
    .result;
console.log(
  (await rpc("initialize", { protocolVersion: "2025-06-18" })).serverInfo,
);
console.log((await rpc("tools/list", {})).tools.map((x) => x.name));
const tool = async (name, args = {}) =>
  JSON.parse(
    (await rpc("tools/call", { name, arguments: args })).content[0].text,
  );
for (let i = 0; i < 15; i++) {
  await wait(1000);
  const report = await tool("experiment_report");
  if (report.shadow.pairs) {
    console.log(report);
    break;
  }
}
const d = (await call("/api/dashboard")).data;
assert.equal(d.experiments.shadow.pairs, 1);
assert.equal(d.experiments.arms.length, 2);
const spend = await tool("team_spend", { period: "today" });
assert.equal(spend.teams.length, 1);
assert.equal(spend.teams[0].id, d.team.id);
console.log("Team isolation verified");
await call("/api/experiments", {});
