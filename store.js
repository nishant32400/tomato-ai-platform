import { Redis } from "@upstash/redis";
import { waitUntil } from "@vercel/functions";
const env = process.env;
const redis = env.KV_REST_API_URL
  ? new Redis({ url: env.KV_REST_API_URL, token: env.KV_REST_API_TOKEN })
  : env.UPSTASH_REDIS_REST_URL
    ? Redis.fromEnv()
    : null;
const memory = new Map();
export const persistent = !!redis;
export const get = async (k) => (redis ? redis.get(k) : memory.get(k));
export async function set(k, v, ttl) {
  if (redis) return redis.set(k, v, ttl ? { ex: ttl } : undefined);
  memory.set(k, v);
  if (ttl)
    setTimeout(() => {
      if (memory.get(k) === v) memory.delete(k);
    }, ttl * 1000).unref();
}
export async function list(k, n = 200) {
  return redis ? redis.lrange(k, 0, n - 1) : (memory.get(k) || []).slice(0, n);
}
export async function push(k, v, n = 200) {
  if (redis)
    return redis
      .multi()
      .lpush(k, v)
      .ltrim(k, 0, n - 1)
      .exec();
  memory.set(k, [v, ...(memory.get(k) || [])].slice(0, n));
}
export async function inc(k, ttl) {
  if (redis) return (await redis.multi().incr(k).expire(k, ttl).exec())[0];
  const v = (memory.get(k) || 0) + 1;
  memory.set(k, v);
  if (v === 1) setTimeout(() => memory.delete(k), ttl * 1000).unref();
  return v;
}
export async function charge(t, tokens, micro, enforce = true) {
  const k = "usage:" + t.id;
  if (redis)
    return redis.eval(
      `
 local a=tonumber(redis.call('HGET',KEYS[1],'tokens') or 0)+tonumber(ARGV[1])
 local b=tonumber(redis.call('HGET',KEYS[1],'micro') or 0)+tonumber(ARGV[2])
 if ARGV[5]=='1' and (a>tonumber(ARGV[3]) or b>tonumber(ARGV[4])) then return 0 end
 redis.call('HSET',KEYS[1],'tokens',a,'micro',b)
 return 1`,
      [k],
      [tokens, micro, t.token_budget, t.budget_inr * 1e6, enforce ? 1 : 0],
    );
  const u = memory.get(k) || { tokens: 0, micro: 0 };
  if (
    enforce &&
    (u.tokens + tokens > t.token_budget || u.micro + micro > t.budget_inr * 1e6)
  )
    return false;
  memory.set(k, { tokens: u.tokens + tokens, micro: u.micro + micro });
  return true;
}
export function background(p) {
  waitUntil(p.catch(() => console.error("Background job failed")));
}
// Each invocation registers the same flush promise with waitUntil.
// Pipelining keeps trace traffic off the admission path during bursts.
let batch;
export function trace(row) {
  if (!redis) {
    background(
      new Promise((resolve) => setTimeout(resolve, 0)).then(() =>
        push("traces", row, 5000),
      ),
    );
    return;
  }
  if (!batch) {
    const rows = [];
    const flush = new Promise((resolve) => setTimeout(resolve, 15)).then(
      async () => {
        batch = null;
        for (let offset = 0; offset < rows.length; offset += 100) {
          const chunk = rows.slice(offset, offset + 100);
          await redis
            .pipeline()
            .lpush("traceQueue", ...chunk)
            .eval(
              `for i=1,100 do
      local item=redis.call("RPOPLPUSH",KEYS[1],KEYS[2])
      if not item then break end
    end
    redis.call("LTRIM",KEYS[2],0,4999)
    return 1`,
              ["traceQueue", "traces"],
              [],
            )
            .exec();
        }
      },
    );
    batch = { rows, flush };
  }
  batch.rows.push(row);
  background(batch.flush);
}

export async function claim(k) {
  if (redis) return !!(await redis.set(k, 1, { nx: true }));
  if (memory.has(k)) return false;
  memory.set(k, 1);
  return true;
}

// Group requests for the same key and fixed minute on this instance.
// Redis assigns every caller a distinct slot, even across concurrent instances.
const pending = new Map();
export async function admission(digest) {
  const key = "key:" + digest;
  const rpm = "rpm:" + digest + ":" + Math.floor(Date.now() / 60000);
  if (!redis) {
    const team = await get("team:" + (await get(key)));
    return { team, count: team ? await inc(rpm, 65) : 0 };
  }
  return new Promise((resolve, reject) => {
    let group = pending.get(rpm);
    if (!group) {
      group = [];
      pending.set(rpm, group);
      setTimeout(async () => {
        pending.delete(rpm);
        try {
          const result = await redis.eval(
            `
 local id=redis.call("GET",KEYS[1])
 if not id then return {} end
 local t=redis.call("GET","team:"..id)
 if not t then return {} end
 local n=redis.call("INCRBY",KEYS[2],ARGV[1])
 redis.call("EXPIRE",KEYS[2],65)
 return {t,n}`,
            [key, rpm],
            [group.length],
          );
          const team =
            typeof result?.[0] === "string"
              ? JSON.parse(result[0])
              : result?.[0];
          group.forEach((call, i) =>
            call.resolve({
              team,
              count: (result?.[1] || 0) - group.length + 1 + i,
            }),
          );
        } catch (error) {
          group.forEach((call) => call.reject(error));
        }
      }, 2);
    }
    group.push({ resolve, reject });
  });
}
