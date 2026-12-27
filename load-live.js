// Warm a throwaway team's cache once. Use no provider calls in the measured burst.
import assert from "node:assert/strict";
const base = process.argv[2] || "https://tomato-ai-platform-sooty.vercel.app";
const { api_key } = await (
  await fetch(base + "/api/eval/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rpm: 120, ttl: 300, token_budget: 3000 }),
  })
).json();
assert.ok(api_key);
const headers = {
  Authorization: "Bearer " + api_key,
  "Content-Type": "application/json",
};
const body = {
  model: "auto",
  messages: [{ role: "user", content: "Reply with the word hello" }],
};
async function request(stream) {
  const start = performance.now();
  const r = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, stream }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  assert.equal(r.status, 200);
  if (stream) {
    assert.equal(r.headers.get("X-Tomato-Cache"), "HIT");
    assert.ok(text.includes("[DONE]"));
    const server = Number(
      r.headers.get("Server-Timing")?.match(/gateway;dur=([\d.]+)/)?.[1],
    );
    assert.ok(Number.isFinite(server));
    return { server, client: performance.now() - start };
  }
}
await request(false);
await new Promise((r) => setTimeout(r, 1000));
await request(true);
for (const burst of ["initial", "warm"]) {
  console.log(burst);
  const samples = await Promise.all(
    Array.from({ length: 50 }, () => request(true)),
  );
  for (const field of ["server", "client"]) {
    const times = samples.map((r) => r[field]).sort((a, b) => a - b);
    console.log(field, "50 cached SSE responses (ms)", {
      p50: times[24],
      p95: times[47],
    });
  }
}
for (let i = 0; i < 12; i++) {
  await new Promise((r) => setTimeout(r, 500));
  const { traces } = await (
    await fetch(base + "/api/dashboard", { headers })
  ).json();
  if (traces.length === 102) {
    console.log("Verified all 102 traces including warmup");
    break;
  }
  if (i === 11)
    throw Error("Only " + traces.length + " of 102 traces recorded");
}
