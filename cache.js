import { list, push } from "./store.js";
import { createHash } from "node:crypto";
export const hash = (s) => createHash("sha256").update(s).digest("hex");
function embed(s) {
  const words =
    s
      .toLowerCase()
      .replace(/\b(please|kindly|could you|can you|tell me|the|a)\b/g, " ")
      .replace(/\b(reimburse|repay)\b/g, "refund")
      .replace(/\b(purchase)\b/g, "order")
      .match(/[\p{L}\d]+/gu) || [];
  const vector = Array(256).fill(0);
  for (const word of words) vector[parseInt(hash(word).slice(0, 2), 16)]++;
  // Retain a small surface-form component so higher thresholds require closer wording.
  for (const word of s.toLowerCase().match(/[\p{L}]+/gu) || [])
    vector[parseInt(hash("surface:" + word).slice(0, 2), 16)] += 0.15;
  const norm = Math.hypot(...vector) || 1;
  return { vector: vector.map((v) => v / norm), signature: words.join(" ") };
}
export async function cache(t, b, route) {
  const s = b.messages.at(-1).content;
  if (
    !t.ttl ||
    b.tools ||
    b.functions ||
    b.response_format ||
    b.messages.length !== 1 ||
    typeof s !== "string" ||
    !s ||
    /[\d[+*/=<>-]/.test(s) ||
    b.temperature > 0
  )
    return;
  const key =
    "cache:" +
    t.id +
    ":" +
    hash(JSON.stringify([route, { ...b, messages: [] }]));
  const { vector, signature } = embed(s);
  if (!signature) return;
  const hit = (await list(key, 40)).find(
    (x) =>
      x.expires > Date.now() &&
      x.signature === signature &&
      x.vector.reduce((sum, v, i) => sum + v * vector[i], 0) >=
        t.threshold - 1e-9,
  );
  return {
    hit,
    save: (answer, provider) =>
      push(
        key,
        {
          answer,
          provider,
          expires: Date.now() + t.ttl * 1000,
          vector,
          signature,
        },
        40,
      ),
  };
}
