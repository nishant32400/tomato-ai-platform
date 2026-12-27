import { hash } from "./cache.js";
import { get } from "./store.js";
import { providers } from "./providers.js";

export async function rankProviders(t, policy, body, row, experiment) {
  const order = [...providers];
  const known = order.find((p) => p.model === body.model);
  const split = t.ab_percent || 0;
  if (!known && experiment && split && order.length >= 2) {
    const bucket =
      parseInt(hash(t.id + ":" + String(body.user || row.id)).slice(0, 8), 16) %
      100;
    const candidate = bucket < split;
    row.arm = candidate ? "B" : "A";
    row.assigned = order[Number(candidate)].name;
    row.split = split;
    if (candidate) [order[0], order[1]] = [order[1], order[0]];
  } else if (known)
    order.sort((a, b) => Number(b === known) - Number(a === known));
  else if (policy === "quality") {
    const scores = await get("quality:" + t.id);
    const version = row.version || scores?.live;
    const results = scores?.results.filter((r) => r.version === version) || [];
    const measured =
      order.length &&
      order.every((p) => results.some((r) => r.model === p.model));
    row.quality = measured ? "eval" : "default";
    if (measured) {
      const result = (p) => results.find((r) => r.model === p.model);
      order.sort(
        (a, b) =>
          result(b).accuracy - result(a).accuracy ||
          result(a).ms - result(b).ms,
      );
    } else {
      const preferred =
        process.env.QUALITY_PROVIDER ||
        (order.some((p) => p.name === "gemini") ? "gemini" : "openai");
      order.sort(
        (a, b) => Number(b.name === preferred) - Number(a.name === preferred),
      );
    }
  } else if (policy === "fastest") {
    const stats = await Promise.all(order.map((p) => get("breaker:" + p.name)));
    const ms = Object.fromEntries(
      order.map((p, i) => [p.name, stats[i]?.ms ?? 500]),
    );
    order.sort((a, b) => ms[a.name] - ms[b.name]);
  } else order.sort((a, b) => a.output - b.output);
  return order;
}

export function report(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!r.arm && !r.shadowOf) continue;
    const label = r.shadowOf ? "Shadow" : r.arm + " (" + r.split + "% B)";
    const key = label + ":" + r.assigned;
    const g = groups.get(key) || {
      label,
      provider: r.assigned,
      calls: 0,
      errors: 0,
      fallbacks: 0,
      micro: 0,
      times: [],
    };
    g.calls++;
    g.errors += Number(r.status >= 400);
    g.fallbacks += Number(r.fallback);
    g.micro += r.micro;
    g.times.push(r.ms);
    groups.set(key, g);
  }
  const pairs = rows.filter(
    (r) => r.shadowOf && r.status === 200 && typeof r.match === "boolean",
  );
  return {
    arms: [...groups.values()].map(({ times, ...g }) => ({
      ...g,
      p95: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1],
    })),
    shadow: {
      pairs: pairs.length,
      matches: pairs.filter((r) => r.match).length,
      primaryMs: pairs.reduce((s, r) => s + r.primaryMs, 0),
      candidateMs: pairs.reduce((s, r) => s + r.ms, 0),
      primaryMicro: pairs.reduce((s, r) => s + r.primaryMicro, 0),
      candidateMicro: pairs.reduce((s, r) => s + r.micro, 0),
    },
  };
}
