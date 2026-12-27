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
export function trace(row) {
  background(
    new Promise((resolve) => setTimeout(resolve, 0)).then(async () => {
      if (!redis) return push("traces", row, 5000);
      await redis.lpush("traceQueue", row);
      await redis.eval(
        `for i=1,100 do if not redis.call('RPOPLPUSH',KEYS[1],KEYS[2]) then break end end redis.call('LTRIM',KEYS[2],0,4999) return 1`,
        ["traceQueue", "traces"],
        [],
      );
    }),
  );
}

export async function claim(k) {
  if (redis) return !!(await redis.set(k, 1, { nx: true }));
  if (memory.has(k)) return false;
  memory.set(k, 1);
  return true;
}
