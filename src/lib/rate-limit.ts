import Redis from "ioredis";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { PaymentError } from "./payment-error";

// Giới hạn thử ban đầu: đăng nhập 20/IP và 8/định danh mỗi 15 phút;
// đăng ký 10/IP và 3/định danh mỗi giờ; giữ chỗ 10/IP và 5/user mỗi 5 phút.
// Mỗi ngưỡng có thể ghi đè bằng RATE_LIMIT_<POLICY>_MAX / _WINDOW_SECONDS.
export const RATE_LIMIT_POLICIES = {
  LOGIN_IP: { max: 20, windowSeconds: 900 },
  LOGIN_IDENTIFIER: { max: 8, windowSeconds: 900 },
  REGISTER_IP: { max: 10, windowSeconds: 3600 },
  REGISTER_IDENTIFIER: { max: 3, windowSeconds: 3600 },
  OFFERS_IP: { max: 30, windowSeconds: 60 },
  VERIFY_EMAIL_IP: { max: 10, windowSeconds: 3600 },
  VERIFY_EMAIL_IDENTIFIER: { max: 5, windowSeconds: 3600 },
  FORGOT_PASSWORD_IP: { max: 10, windowSeconds: 900 },
  FORGOT_PASSWORD_IDENTIFIER: { max: 5, windowSeconds: 900 },
  RESET_PASSWORD_CONFIRM_IP: { max: 20, windowSeconds: 900 },
  BOOKING_IP: { max: 10, windowSeconds: 300 },
  BOOKING_USER: { max: 5, windowSeconds: 300 },
  REVIEW_IP: { max: 10, windowSeconds: 600 },
  REVIEW_USER: { max: 5, windowSeconds: 600 },
} as const;

type Policy = keyof typeof RATE_LIMIT_POLICIES;
interface Counter { count: number; expiresAt: number }
interface LimitState {
  memory: Map<string, Counter>;
  redis: Redis | null;
  connecting: Promise<Redis> | null;
  redisUrl: string | undefined;
  unavailableUntil: number;
}

const globalLimits = globalThis as typeof globalThis & { __smashbookRateLimitV1?: LimitState };
const state = globalLimits.__smashbookRateLimitV1 ??= {
  memory: new Map(), redis: null, connecting: null, redisUrl: undefined, unavailableUntil: 0,
};
const MAX_MEMORY_KEYS = 10_000;
// Bắt tay TLS mới tới Redis (Upstash) lúc cold start thường vượt 300ms; giữ ngang public-cache.
const CONNECT_TIMEOUT_MS = 1_000;
const COMMAND_TIMEOUT_MS = 500;
const FAILURE_COOLDOWN_MS = 5_000;
const INCREMENT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}`;

export class RateLimitError extends PaymentError {
  constructor(status: 429 | 503, public readonly retryAfter: number) {
    super(status, status === 429
      ? "Bạn thao tác quá nhanh. Vui lòng thử lại sau ít phút."
      : "Hệ thống kiểm soát truy cập tạm thời không khả dụng. Vui lòng thử lại sau.");
    this.name = "RateLimitError";
  }
}

/** Giữ định dạng lỗi hiện có của auth/payment và luôn gửi Retry-After. */
export function rateLimitErrorResponse(error: unknown, format: "auth" | "payment" = "payment"): Response | null {
  if (!(error instanceof RateLimitError)) return null;
  const body = format === "auth"
    ? { ok: false, error: { code: error.status === 429 ? "RATE_LIMITED" : "SERVICE_UNAVAILABLE", message: error.message } }
    : { success: false, message: error.message };
  return Response.json(body, {
    status: error.status,
    headers: { "Retry-After": String(error.retryAfter), "Cache-Control": "no-store" },
  });
}

function positiveInteger(name: string, fallback: number, ceiling: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= ceiling ? parsed : fallback;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Chỉ tin proxy do hạ tầng triển khai ghi đè; không tin các phần tử phía sau. */
export function clientRateLimitIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0].trim();
  const normalize = (value: string | undefined): string | null => {
    if (!value || !isIP(value)) return null;
    try { return isIP(value) === 6 ? new URL(`http://[${value}]`).hostname.slice(1, -1) : value; }
    catch { return null; }
  };
  const forwardedIp = normalize(forwarded);
  if (forwardedIp) return forwardedIp;
  const realIp = request.headers.get("x-real-ip")?.trim();
  return normalize(realIp) || "unknown";
}

function bounded<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Rate limiter timeout")), milliseconds);
    operation.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function redisConnection(url: string): Promise<Redis> {
  if (state.redisUrl !== url) {
    state.redis?.disconnect();
    state.redis = null;
    state.connecting = null;
    state.redisUrl = url;
    state.unavailableUntil = 0;
  }
  if (Date.now() < state.unavailableUntil) throw new Error("Rate limiter cooling down");
  if (state.redis?.status === "ready") return state.redis;
  if (state.connecting) return state.connecting;
  // Cùng REDIS_URL và giới hạn timeout như public-cache; tách client để tắt
  // PUBLIC_CACHE_ENABLED không tắt lớp bảo vệ chống lạm dụng.
  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: null,
    autoResendUnfulfilledCommands: false,
  });
  client.on("error", () => { /* Không log URL/credentials trong lỗi Redis. */ });
  state.redis = client;
  const connecting = bounded(client.connect(), CONNECT_TIMEOUT_MS).then(() => client);
  state.connecting = connecting;
  try { return await connecting; }
  finally { if (state.connecting === connecting) state.connecting = null; }
}

function redisFailure(): void {
  if (Date.now() >= state.unavailableUntil) {
    console.warn("[RATE_LIMIT_REDIS_UNAVAILABLE] Tạm dùng bộ đếm trong bộ nhớ của instance.");
    state.unavailableUntil = Date.now() + FAILURE_COOLDOWN_MS;
  }
  state.redis?.disconnect();
  state.redis = null;
}

function memoryIncrement(key: string, windowMs: number): Counter {
  const now = Date.now();
  let counter = state.memory.get(key);
  if (!counter || counter.expiresAt <= now) {
    if (!counter && state.memory.size >= MAX_MEMORY_KEYS) {
      state.memory.forEach((value, oldKey) => {
        if (value.expiresAt <= now) state.memory.delete(oldKey);
      });
      // Không loại counter còn hiệu lực vì sẽ vô tình mở lại hạn mức.
      if (state.memory.size >= MAX_MEMORY_KEYS) throw new RateLimitError(503, 60);
    }
    counter = { count: 0, expiresAt: now + windowMs };
    state.memory.set(key, counter);
  }
  counter.count++;
  return counter;
}

async function consume(policy: Policy, identity: string): Promise<void> {
  const defaults = RATE_LIMIT_POLICIES[policy];
  const max = positiveInteger(`RATE_LIMIT_${policy}_MAX`, defaults.max, 100_000);
  const windowMs = 1000 * positiveInteger(`RATE_LIMIT_${policy}_WINDOW_SECONDS`, defaults.windowSeconds, 86_400);
  const prefix = process.env.RATE_LIMIT_PREFIX || `smashbook:${process.env.NODE_ENV || "development"}:rate-limit:v1`;
  const key = `${prefix}:${policy}:${hash(identity)}`;
  let count = 0;
  let remainingMs = 0;
  const url = process.env.REDIS_URL;
  let useMemory = !url;
  if (url) {
    try {
      const redis = await redisConnection(url);
      const result = await bounded(redis.eval(INCREMENT, 1, key, windowMs), COMMAND_TIMEOUT_MS);
      if (!Array.isArray(result) || result.length !== 2) throw new Error("Invalid limiter response");
      count = Number(result[0]);
      remainingMs = Number(result[1]);
      if (!Number.isFinite(count) || count < 1 || !Number.isFinite(remainingMs) || remainingMs < 0) {
        throw new Error("Invalid limiter counter");
      }
    } catch {
      redisFailure();
      // Redis lỗi: vẫn giới hạn bằng bộ đếm của instance thay vì chặn hẳn đăng nhập.
      useMemory = true;
    }
  }
  if (useMemory) {
    const counter = memoryIncrement(key, windowMs);
    count = counter.count;
    remainingMs = counter.expiresAt - Date.now();
  }
  if (count > max) throw new RateLimitError(429, Math.max(1, Math.ceil(remainingMs / 1000)));
}

export async function rateLimitIp(request: Request, policy: Policy): Promise<void> {
  await consume(policy, clientRateLimitIp(request));
}

export async function rateLimitIdentifier(policy: Policy, identifier: string): Promise<void> {
  await consume(policy, identifier.trim().toLowerCase());
}
