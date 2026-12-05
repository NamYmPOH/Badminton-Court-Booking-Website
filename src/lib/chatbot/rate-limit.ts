import { createHash } from "node:crypto";
import { PaymentError } from "../payment-error";

type Counter = { eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown> };

export const CHAT_LIMITS = { perMinute: 10, perDay: 100 };

// Một EVAL cho cả IP/user và hai cửa sổ: INCR không thể mất EXPIRE khi process
// bị ngắt giữa hai lệnh. TTL cũng được sửa nếu gặp counter cũ chưa có hạn dùng.
const COUNT_WINDOWS = `
local exceeded = 0
for i, key in ipairs(KEYS) do
  local scope = (i - 1) % 2
  local count = redis.call('INCR', key)
  if redis.call('TTL', key) < 0 then
    redis.call('EXPIRE', key, ARGV[3 + scope])
  end
  if count > tonumber(ARGV[1 + scope]) then exceeded = 1 end
end
return exceeded`;

function unavailable(): false {
  if (process.env.VERCEL_ENV === "production") {
    throw new PaymentError(503, "Trợ lý đang tạm ngưng. Vui lòng thử lại sau.");
  }
  return false;
}

/** Đếm độc lập IP và user theo phút/ngày. true = ít nhất một quota bị vượt. */
export async function overChatLimit(redis: Counter | null, identities: string | readonly string[], now = new Date(), limits = CHAT_LIMITS): Promise<boolean> {
  if (!redis) return unavailable();
  const ids = Array.from(new Set(typeof identities === "string" ? [identities] : identities));
  if (!ids.length) return unavailable();
  // Cùng hash tag để các key của EVAL nằm trong cùng Redis Cluster slot.
  const prefix = `smashbook:chat:rl:{${process.env.VERCEL_ENV || "development"}}`;
  const keys = ids.flatMap(id => {
    const identity = createHash("sha256").update(id).digest("hex");
    return [
      `${prefix}:m:${identity}:${Math.floor(now.getTime() / 60_000)}`,
      `${prefix}:d:${identity}:${now.toISOString().slice(0, 10)}`,
    ];
  });
  try {
    const result = await redis.eval(COUNT_WINDOWS, keys.length, ...keys, limits.perMinute, limits.perDay, 60, 86_400);
    if (result !== 0 && result !== 1) return unavailable();
    return result === 1;
  } catch {
    return unavailable();
  }
}
