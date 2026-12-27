import { chat } from "./gateway.js";
import { providers, fault } from "./providers.js";
import { get, set, claim } from "./store.js";
export const initial = {
  versions: [
    "Classify the request for {{brand}}. Answer refund or deny.",
    "Classify {{brand}} orders. Missing, damaged or cold food qualifies for refund. Otherwise deny. Return just refund or deny.",
  ],
  live: 1,
  dataset: [
    ["Item missing", "refund"],
    ["Changed my mind", "deny"],
    ["Cold pizza", "refund"],
  ],
};
async function evaluateSample(key, body) {
  for (let i = 0; ; i++) {
    try {
      return await chat(key, body, null, null, null, true);
    } catch (e) {
      if (i >= 2 || e.status !== 503) throw e;
      await new Promise((resolve) => setTimeout(resolve, 2000 * (i + 1)));
    }
  }
}
export async function evaluate(key, id, run, p) {
  try {
    for (const [i, version] of p.versions.entries()) {
      for (const model of providers) {
        if (
          run.results.some(
            (r) => r.version === i + 1 && r.model === model.model,
          )
        )
          continue;
        let { correct = 0, ms = 0, micro = 0, count = 0 } = run.partial || {};
        for (const [q, a] of p.dataset.slice(count)) {
          const start = performance.now();
          const r = await evaluateSample(key, {
            model: model.model,
            max_tokens: 384,
            messages: [
              {
                role: "system",
                content: version.replaceAll("{{brand}}", "Tomato"),
              },
              { role: "user", content: q },
            ],
          });
          ms += performance.now() - start;
          if (r.model !== model.model) throw Error();
          correct += Number(
            r.choices[0].message.content.trim().toLowerCase() ===
              a.toLowerCase(),
          );
          micro +=
            r.usage.prompt_tokens * model.input +
            r.usage.completion_tokens * model.output;
          run.partial = { correct, ms, micro, count: ++count };
          run.updated = Date.now();
          await set("run:" + id, run);
        }
        run.partial = null;
        run.results.push({
          version: i + 1,
          model: model.model,
          accuracy: Math.round((correct * 100) / p.dataset.length),
          ms: Math.round(ms / p.dataset.length),
          micro,
        });
        await set("run:" + id, run);
      }
    }
    const latest = await get("prompt:" + id);
    if (
      JSON.stringify([p.versions, p.dataset]) ===
      JSON.stringify([latest.versions, latest.dataset])
    )
      await set("quality:" + id, { live: latest.live, results: run.results });
    run.state = "complete";
  } catch (error) {
    run.state = "failed";
    run.reason =
      error.status === 429
        ? "Team limit reached"
        : error.status === 503
          ? "Provider unavailable"
          : "Sample failed";
  }
  await set("run:" + id, run);
}
const orders = {
  T101: { amount: 449, status: "missing" },
  T102: { amount: 260, status: "delivered" },
  T103: { amount: 320, status: "refunded" },
};
export async function agent(key, id, order) {
  if (!Object.hasOwn(orders, order)) throw fault(404, "Unknown order");
  const messages = [
    {
      role: "system",
      content:
        "Use resolve_order and report its exact decision in one sentence.",
    },
    { role: "user", content: "Please refund order " + order },
  ];
  const tools = [
    {
      type: "function",
      function: {
        name: "resolve_order",
        description: "Check order and issue an eligible refund once",
        parameters: {
          type: "object",
          properties: { order: { type: "string" } },
          required: ["order"],
        },
      },
    },
  ];
  const r = await chat(key, { messages, tools, tool_choice: "required" });
  const message = r.choices[0].message,
    call = message.tool_calls?.[0];
  if (
    call?.function.name !== "resolve_order" ||
    JSON.parse(call.function.arguments).order !== order
  )
    throw fault(502, "Unexpected tool call");
  const o = orders[order],
    k = "refund:" + id + ":" + order;
  const result =
    o.status === "missing"
      ? !(await claim(k))
        ? "Already refunded"
        : "Refund issued for ₹" + o.amount
      : o.status === "delivered"
        ? "Denied — order delivered"
        : "Already refunded";

  messages.push(message, {
    role: "tool",
    tool_call_id: call.id,
    content: JSON.stringify({ result }),
  });
  const response = await chat(key, { messages });
  return { order, result, reply: response.choices[0].message.content };
}
