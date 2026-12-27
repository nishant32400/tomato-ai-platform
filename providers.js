import { get, set, inc } from "./store.js";
import { getVercelOidcToken } from "@vercel/functions/oidc";
const env = process.env;
export const demo = env.DEMO_MODE === "1";
export const providers =
  !demo && env.USE_VERCEL_AI === "1"
    ? [
        {
          name: "google",
          model: "google/gemini-2.5-flash-lite",
          url: "https://ai-gateway.vercel.sh/v1",
          input: 9,
          output: 34,
        },
        {
          name: "openai",
          model: "openai/gpt-4.1-mini",
          url: "https://ai-gateway.vercel.sh/v1",
          input: 34,
          output: 136,
        },
      ]
    : [
        {
          name: "groq",
          model: env.GROQ_MODEL || "openai/gpt-oss-20b",
          url: "https://api.groq.com/openai/v1",
          key: env.GROQ_API_KEY,
          input: 7,
          output: 26,
        },
        {
          name: "gemini",
          model: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
          url: "https://generativelanguage.googleapis.com/v1beta/openai",
          key: env.GEMINI_API_KEY,
          input: 20,
          output: 100,
        },
        {
          name: "openai",
          model: "gpt-4.1-mini",
          url: "https://api.openai.com/v1",
          key: env.OPENAI_API_KEY,
          input: 34,
          output: 136,
        },
      ].filter((p) => (demo ? p.name !== "gemini" : p.key));
export const redact = (s) =>
  s
    .replace(/[\u0966-\u096f]/g, (c) => String(c.charCodeAt(0) - 2406))
    .replace(
      /(?:मोबाइल|फ़ोन|फोन|दूरभाष|संपर्क)(?: नंबर| नम्बर)?[ :।-]*(?:\+?91[ -]?)?(?:\d[ -]?){9}\d(?!\d)/gu,
      "[PHONE]",
    )
    .replace(
      /आधार(?: कार्ड)?(?: नंबर| नम्बर)?[ :।-]*(?:\d[ -]?){11}\d(?!\d)/gu,
      "[ID]",
    )
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]")
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, "[PAN]")
    .replace(/(?<!\d)(?:\d{4}[ -]?){2}\d{4}(?!\d)/g, "[ID]")
    .replace(
      /(?<!\d)(?:\+?\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}(?!\d)/g,
      "[PHONE]",
    );
export function clean(v) {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
  return v;
}
export function fault(status, message) {
  return Object.assign(new Error(message), { status });
}
function simulate(b) {
  const last = b.messages.at(-1),
    s = String(last.content),
    m = { role: "assistant", content: "Demo response: " + s };
  if (b.tools?.length && last.role !== "tool") {
    const f = b.tools[0].function;
    m.content = null;
    m.tool_calls = [
      {
        id: "call_demo",
        type: "function",
        function: {
          name: f.name,
          arguments: JSON.stringify({ order: s.match(/T\d+/)?.[0] || "T101" }),
        },
      },
    ];
  } else if (last.role === "tool") m.content = JSON.parse(s).result;
  else if (
    b.response_format &&
    String(b.messages[0].content).includes("JSON matching ")
  ) {
    const schema = JSON.parse(b.messages[0].content.split("JSON matching ")[1]);
    const sample = (v) =>
      v.const ??
      v.enum?.[0] ??
      { number: 0, integer: 0, string: "demo", boolean: true, array: [] }[
        v.type
      ] ??
      Object.fromEntries(
        Object.entries(v.properties || {}).map(([k, x]) => [k, sample(x)]),
      );
    m.content = JSON.stringify(sample(schema));
  } else if (b.response_format) m.content = "{}";
  else if (/classify/i.test(b.messages[0].content))
    m.content = /missing|cold|damaged/i.test(s) ? "refund" : "deny";
  else if (/capital of france/i.test(s)) m.content = "Paris";
  else if (/2\s*\+\s*2/.test(s)) m.content = "4";
  const count = (x) => Math.ceil(JSON.stringify(x).length / 4),
    a = count(b.messages),
    c = count(m);
  return {
    id: "chatcmpl-" + crypto.randomUUID(),
    created: Math.floor(Date.now() / 1000),
    model: b.model,
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: m,
        finish_reason: m.tool_calls ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: a, completion_tokens: c, total_tokens: a + c },
  };
}
export async function upstream(p, b, chaos, row) {
  const key = "breaker:" + p.name;
  const state = await get(key);
  if (
    state?.until > Date.now() ||
    (state?.until && (await inc("probe:" + p.name, 15)) > 1)
  )
    return;
  row.attempts.push(p.name);
  const start = performance.now();
  for (let i = 0; i < 2; i++) {
    try {
      if (chaos === p.name) throw fault(503, "Chaos");
      let result;
      if (demo) result = simulate(b);
      else {
        const r = await fetch(p.url + "/chat/completions", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (p.key || (await getVercelOidcToken())),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(b),
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw fault(r.status, "Provider rejected request");
        result = b.stream ? r.body : await r.json();
      }
      await set(key, { failures: 0, ms: performance.now() - start });
      return result;
    } catch (e) {
      if (e.status === 400 || e.status === 422)
        throw fault(400, "Invalid provider request");
      if (i === 0)
        await new Promise((resolve) =>
          setTimeout(resolve, 60 + Math.random() * 60),
        );
    }
  }
  const failures = (state?.failures || 0) + 1;
  await set(
    key,
    { failures, until: failures >= 3 ? Date.now() + 30000 : 0 },
    120,
  );
}
