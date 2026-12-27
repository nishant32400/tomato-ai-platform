import { performance } from "node:perf_hooks";
const base = "http://127.0.0.1:3000";
if (!(await (await fetch(base + "/api/status")).json()).demo)
  throw Error("Use local demo mode");
const { api_key } = await (
  await fetch(base + "/api/eval/team", {
    method: "POST",
    body: '{"rpm":500,"ttl":0,"token_budget":1000000}',
  })
).json();
async function stream() {
  const start = performance.now();
  const r = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + api_key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
    }),
  });
  if (!(await r.text()).includes("[DONE]")) throw Error("Stream failed");
  return performance.now() - start;
}
const batch = () => Promise.all(Array.from({ length: 50 }, stream));
await batch();
const times = (await batch()).sort((a, b) => a - b);
console.log("50 simultaneous local SSE completions, ms", {
  p50: times[24],
  p95: times[47],
});
