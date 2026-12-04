type Counter = { incr(key: string): Promise<number>; expire(key: string, seconds: number): Promise<unknown> };

export const CHAT_LIMITS = { perMinute: 10, perDay: 100 };

/** Đếm cửa sổ cố định theo phút và theo ngày. true = vượt giới hạn. */
export async function overChatLimit(redis: Counter | null, id: string, now = new Date(), limits = CHAT_LIMITS): Promise<boolean> {
  // shortcut: không có Redis (dev) hoặc Redis lỗi thì bỏ qua giới hạn; production cần REDIS_URL để chặn spam/chi phí.
  if (!redis) return false;
  const minuteKey = `smashbook:chat:rl:m:${id}:${Math.floor(now.getTime() / 60_000)}`;
  const dayKey = `smashbook:chat:rl:d:${id}:${now.toISOString().slice(0, 10)}`;
  try {
    const [minute, day] = await Promise.all([redis.incr(minuteKey), redis.incr(dayKey)]);
    if (minute === 1) await redis.expire(minuteKey, 60);
    if (day === 1) await redis.expire(dayKey, 86_400);
    return minute > limits.perMinute || day > limits.perDay;
  } catch {
    return false;
  }
}
