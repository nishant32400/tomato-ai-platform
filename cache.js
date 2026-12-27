import { list, push } from "./store.js";
import { createHash } from "node:crypto";
export const hash = (s) => createHash("sha256").update(s).digest("hex");

// Semantic similarity alone cannot distinguish e.g. France from Germany.
function signature(s) {
  return s
    .toLowerCase()
    .replace(
      /^(?:(?:please|kindly|could you|can you|tell me|what is|what's|which city is|name the|how do i|how can i)\s+)+/g,
      "",
    )
    .replace(/\b(reimburse|repay)\b/g, "refund")
    .replace(/\bpurchase\b/g, "order")
    .replace(/\b(the|a|an)\b/g, " ")
    .match(/[\p{L}\p{M}]+/gu)
    ?.join(" ");
}
const model = "models/gemini-embedding-2";
async function embed(text) {
  if (process.env.DEMO_MODE === "1" || !process.env.GEMINI_API_KEY) return null;
  try {
    const r = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/" +
        model +
        ":embedContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": process.env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          model,
          content: { parts: [{ text }] },
          outputDimensionality: 256,
        }),
        signal: AbortSignal.timeout(2000),
      },
    );
    if (!r.ok) return null;
    const v = (await r.json()).embedding.values,
      n = Math.hypot(...v);
    return n && v.length === 256 ? v.map((x) => +(x / n).toFixed(7)) : null;
  } catch {
    return null;
  }
}
// A short per-instance exact cache avoids transferring the candidate list on every hit.
const recent = new Map();
const reads = new Map();
function candidates(key) {
  if (!reads.has(key))
    reads.set(
      key,
      list(key, 40).finally(() => reads.delete(key)),
    );
  return reads.get(key);
}
function remember(id, entry) {
  if (recent.size >= 128) recent.delete(recent.keys().next().value);
  recent.set(id, { entry, until: Math.min(entry.expires, Date.now() + 10000) });
}
export async function cache(t, b, route) {
  const s = b.messages.at(-1).content;
  if (
    !t.ttl ||
    !t.budget_inr ||
    !t.token_budget ||
    b.tools ||
    b.functions ||
    b.response_format ||
    b.messages.length !== 1 ||
    b.messages[0].role !== "user" ||
    typeof s !== "string" ||
    !s ||
    s.length > 500 ||
    /[^\p{L}\p{M} ?'.,!]/u.test(s) ||
    b.temperature > 0
  )
    return;
  const sig = signature(s);
  if (!sig) return;
  const key =
    "cache:v2:" +
    t.id +
    ":" +
    hash(JSON.stringify([route, { ...b, messages: [] }]));
  const exact = hash(s),
    guard = hash(sig);
  const localKey = key + ":" + exact;
  const local = recent.get(localKey);
  if (local?.until > Date.now()) return { hit: local.entry, kind: "exact" };
  const entries = (await candidates(key)).filter(
    (x) => x.expires > Date.now() && x.guard === guard,
  );
  const same = entries.find((x) => x.exact === exact);
  if (same) {
    remember(localKey, same);
    return { hit: same, kind: "exact" };
  }
  const vector = await embed(s);
  let hit,
    score = -1;
  for (const x of entries) {
    const similarity =
      vector && x.vector
        ? x.vector.reduce((sum, v, i) => sum + v * vector[i], 0)
        : process.env.DEMO_MODE === "1"
          ? 0.96
          : 0;
    if (similarity > 0 && similarity >= t.threshold && similarity > score) {
      hit = x;
      score = similarity;
    }
  }
  return {
    hit,
    kind: vector ? "semantic" : "demo",
    score,
    save: async (answer, provider) => {
      const entry = {
        answer,
        provider,
        exact,
        guard,
        vector,
        expires: Date.now() + t.ttl * 1000,
      };
      await push(key, entry, 40);
      remember(localKey, entry);
    },
  };
}
