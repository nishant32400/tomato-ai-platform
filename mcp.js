import { list, get } from "./store.js";
import { report } from "./routing.js";

const tools = [
  {
    name: "team_spend",
    description:
      "Rank estimated INR spend by team from retained traces. Dates are UTC.",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", enum: ["today", "yesterday", "retained"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "experiment_report",
    description: "A/B and shadow results for the authenticated team",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];
export async function mcp(body, team, admin, res) {
  const { id, method, params = {} } = body;
  const reply = { jsonrpc: "2.0", id: id ?? null };
  const fail = (code, message) => ({ ...reply, error: { code, message } });
  if (body.jsonrpc !== "2.0" || typeof method !== "string")
    return fail(-32600, "Invalid request");
  if (id === undefined) {
    res.statusCode = 202;
    res.end();
    return;
  }
  const available = admin ? tools.slice(0, 1) : tools;
  let result;
  if (method === "initialize") {
    const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
    result = {
      protocolVersion: versions.includes(params.protocolVersion)
        ? params.protocolVersion
        : versions[0],
      capabilities: { tools: {} },
      serverInfo: { name: "tomato", version: "1.0.0" },
    };
  } else if (method === "ping") result = {};
  else if (method === "tools/list") result = { tools: available };
  else if (method === "tools/call") {
    if (!available.some((t) => t.name === params.name))
      return fail(-32602, "Unknown tool");
    const rows = (await list("traces", 5000)).filter(
      (r) => r.team && (admin || r.team === team.id),
    );
    let data;
    if (params.name === "experiment_report") data = report(rows);
    else {
      const period = params.arguments?.period ?? "yesterday";
      if (!["today", "yesterday", "retained"].includes(period))
        return fail(-32602, "Invalid period");
      const day = 86400000,
        start =
          Math.floor(Date.now() / day) * day -
          (period === "yesterday" ? day : 0);
      const totals = new Map();
      for (const r of rows)
        if (period === "retained" || (r.at >= start && r.at < start + day))
          totals.set(r.team, (totals.get(r.team) || 0) + r.micro);
      const top = [...totals].sort((a, b) => b[1] - a[1]).slice(0, 10);
      data = {
        period,
        timezone: "UTC",
        scope: "latest 5000 platform traces",
        teams: await Promise.all(
          top.map(async ([id, micro]) => ({
            id,
            name: (await get("team:" + id))?.name,
            estimated_inr: micro / 1e6,
          })),
        ),
      };
    }
    result = { content: [{ type: "text", text: JSON.stringify(data) }] };
  } else return fail(-32601, "Method not found");
  return { ...reply, result };
}
