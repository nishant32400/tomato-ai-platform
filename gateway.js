import { rankProviders } from "./routing.js";
import Ajv from "ajv";
import { get, admission, charge, trace, background } from "./store.js";
import { providers, upstream, clean, fault, demo } from "./providers.js";
import { cache, hash } from "./cache.js";
export async function teamFor(key) {
  return get("team:" + (await get("key:" + hash(key))));
}
function validator(schema) {
  try {
    return new Ajv({ strict: false, validateFormats: false }).compile(schema);
  } catch {
    throw fault(400, "Invalid JSON schema");
  }
}
async function stream(res, data, account, include) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
  });
  if (data instanceof ReadableStream) {
    let buf = "",
      done = false;
    for await (const chunk of data.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const value = line.slice(5).trim();
        if (value === "[DONE]") {
          done = true;
          continue;
        }
        const frame = JSON.parse(value);
        if (frame.usage) {
          account(frame.usage);
          if (!include && !frame.choices.length) continue;
        }
        res.write(line + "\n\n");
      }
    }
    if (!done) throw fault(502, "Stream interrupted");
  } else {
    const { usage, choices, ...meta } = data;
    const emit = (choices) =>
      res.write(
        "data: " +
          JSON.stringify({
            ...meta,
            object: "chat.completion.chunk",
            choices,
            ...(!choices.length ? { usage } : {}),
          }) +
          "\n\n",
      );
    emit(
      choices.map(({ index, message }) => ({
        index,
        delta: {
          ...message,
          tool_calls: message.tool_calls?.map((v, index) => ({ ...v, index })),
        },
        finish_reason: null,
      })),
    );
    emit(
      choices.map(({ index, finish_reason }) => ({
        index,
        delta: {},
        finish_reason,
      })),
    );
    if (include) emit([]);
  }
  res.end("data: [DONE]\n\n");
}
export async function chat(key, body, chaos, res, shadow, pinned = false) {
  const start = performance.now(),
    row = {
      at: Date.now(),
      id: crypto.randomUUID(),
      tokens: 0,
      micro: 0,
      status: 200,
      cache: false,
      fallback: false,
      attempts: [],
      route: "default",
      demo,
    };
  let t,
    reserved = 0,
    hold = 0;
  try {
    const entry = await admission(hash(key));
    t = entry.team;
    if (!t) throw fault(401, "Invalid API key");
    row.team = t.id;
    if (shadow) {
      row.shadowOf = shadow.id;
      row.assigned = shadow.provider;
      row.primaryMs = shadow.ms;
      row.primaryMicro = shadow.micro;
    }
    if (entry.count > t.rpm) throw fault(429, "Requests per minute exceeded");
    const {
      route = "default",
      prompt_id,
      variables = {},
      stream: wantStream,
      stream_options,
      ...raw
    } = body;
    row.route =
      typeof route === "string" && Object.hasOwn(t.routes, route)
        ? clean(route)
        : "default";
    if (prompt_id) {
      const p = await get("prompt:" + t.id);
      if (prompt_id !== "refund" || !p) throw fault(404, "Unknown prompt");
      row.version = p.live;
      raw.messages = [
        {
          role: "system",
          content: p.versions[p.live - 1].replace(
            /{{(\w+)}}/g,
            (_, k) => variables[k] ?? "",
          ),
        },
        ...(raw.messages || []),
      ];
    }
    if (
      !Array.isArray(raw.messages) ||
      !raw.messages.length ||
      !raw.messages.every((m) => typeof m?.role === "string")
    )
      throw fault(400, "Provide messages");
    const content = JSON.stringify(raw).normalize("NFKC").toLowerCase();
    if (t.blocked_topics.some((s) => content.includes(s.toLowerCase())))
      throw fault(403, "Blocked topic");
    const b = clean(raw),
      policy = t.routes[row.route] || t.policy;
    const order = await rankProviders(t, policy, b, row, !chaos && !shadow);
    if (shadow || pinned) order.splice(1);
    if (row.arm) res?.setHeader("X-Tomato-Variant", row.arm);
    if (!order.length) throw fault(503, "No provider configured");
    row.policy = policy;
    const c =
      !chaos &&
      !shadow &&
      !row.arm &&
      JSON.stringify(raw) === JSON.stringify(b) &&
      (await cache(t, b, [policy, row.route, order[0].model]));
    if (c?.hit) {
      res?.setHeader(
        "Server-Timing",
        "gateway;dur=" + (performance.now() - start).toFixed(2),
      );
      row.cache = true;
      row.cacheKind = c.kind;
      res?.setHeader("X-Tomato-Cache-Type", c.kind);
      if (c.score != null) row.similarity = c.score;
      row.provider = c.hit.provider;
      res?.setHeader("X-Tomato-Provider", row.provider);
      res?.setHeader("X-Tomato-Cache", "HIT");
      if (wantStream)
        return await stream(
          res,
          c.hit.answer,
          null,
          stream_options?.include_usage,
        );
      return c.hit.answer;
    }
    res?.setHeader("X-Tomato-Cache", "MISS");
    const schema = b.response_format?.json_schema?.schema;
    const validate = schema && validator(schema);
    if (validate) {
      b.response_format = { type: "json_object" };
      b.messages.unshift({
        role: "system",
        content: "Return only JSON matching " + JSON.stringify(schema),
      });
    }
    b.stream = !!wantStream && !validate && !demo;
    if (b.stream) b.stream_options = { include_usage: true };
    const limit = b.max_completion_tokens ?? b.max_tokens ?? 512;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 32768 ||
      (b.n != null && b.n !== 1)
    )
      throw fault(400, "Choose n=1 and 1–32768 output tokens");
    if (!b.max_completion_tokens) b.max_tokens = limit;
    const account = (u) => {
      if (!u) return;
      row.tokens += u.total_tokens;
      row.micro +=
        u.prompt_tokens * current.input + u.completion_tokens * current.output;
    };
    let current;
    for (let pass = 0; pass < (validate ? 2 : 1); pass++) {
      const input =
        Buffer.byteLength(JSON.stringify(b)) + 16 * b.messages.length;
      const micro = Math.max(
        ...order.map((p) => p.input * input + p.output * limit),
      );
      if (!(await charge(t, input + limit, micro)))
        throw fault(
          429,
          "Insufficient remaining token or INR budget for requested maximum",
        );
      reserved += input + limit;
      hold += micro;
      let answer;
      for (const p of order) {
        current = p;
        if (p !== order[0]) row.fallback = true;
        row.provider = p.name;
        answer = await upstream(p, { ...b, model: p.model }, chaos, row);
        if (answer) break;
      }
      if (!answer) throw fault(503, "All providers unavailable");
      res?.setHeader("X-Tomato-Provider", current.name);
      if (b.stream)
        return await stream(
          res,
          answer,
          account,
          stream_options?.include_usage,
        );
      account(answer.usage);
      if (validate) {
        let valid = false;
        try {
          valid = validate(JSON.parse(answer.choices[0].message.content));
        } catch {}
        if (!valid) {
          row.repair = true;
          b.messages.push(clean(answer.choices[0].message), {
            role: "user",
            content:
              "Return only valid JSON matching " + JSON.stringify(schema),
          });
          continue;
        }
      }
      const text = answer.choices[0].message.content;
      if (shadow && typeof text === "string")
        row.match = shadow.text === text.trim().toLowerCase();
      const other = providers.find((p) => p.name !== current.name);
      if (
        !shadow &&
        !chaos &&
        !wantStream &&
        !row.arm &&
        !prompt_id &&
        t.shadow_percent &&
        Math.random() * 100 < t.shadow_percent &&
        other &&
        typeof text === "string" &&
        b.messages.length === 1 &&
        b.messages[0].role === "user" &&
        typeof b.messages[0].content === "string" &&
        !b.tools &&
        !b.functions &&
        !b.response_format &&
        !b.stream
      ) {
        background(
          chat(key, { ...b, model: other.model }, null, null, {
            id: row.id,
            provider: other.name,
            text: text.trim().toLowerCase(),
            ms: Math.round(performance.now() - start),
            micro: row.micro,
          }),
        );
      }
      if (
        c &&
        current === order[0] &&
        answer.choices[0].finish_reason === "stop"
      )
        background(c.save(answer, current.name));
      if (wantStream)
        return await stream(res, answer, null, stream_options?.include_usage);
      return answer;
    }
    throw fault(502, "JSON schema failed after repair");
  } catch (e) {
    row.status = e.status || 500;
    throw e;
  } finally {
    if (reserved)
      await charge(t, row.tokens - reserved, row.micro - hold, false);
    row.ms = Math.round(performance.now() - start);
    trace(row);
  }
}
