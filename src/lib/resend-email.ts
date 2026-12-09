export interface ResendConfig {
  apiKey: string;
  fromEmail: string;
}

export interface SendResendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey?: string;
  tags?: Array<{ name: string; value: string }>;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export type SendResendEmailResult =
  | {
      ok: true;
      outcome: "SENT";
      providerEmailId: string | null;
    }
  | {
      ok: false;
      outcome: "DEFINITIVE_FAILURE" | "UNCERTAIN_FAILURE";
      code: string;
      httpStatus: number | null;
      message: string;
    };

const LOCAL_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function getResendConfig(
  env: Record<string, string | undefined> = process.env
): ResendConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  const fromEmail = env.EMAIL_FROM?.trim() || env.SYSTEM_SENDER_EMAIL?.trim();
  if (!apiKey || !fromEmail) {
    return null;
  }
  return { apiKey, fromEmail };
}

function isProductionRuntime(env: Record<string, string | undefined>): boolean {
  return env.VERCEL_ENV === "production" || env.NODE_ENV === "production";
}

function normalizeConfiguredOrigin(
  rawOrigin: string,
  requireHttps: boolean,
  isProduction: boolean
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error("ORIGIN_INVALID");
  }
  if (parsed.username || parsed.password) {
    throw new Error("ORIGIN_INVALID");
  }
  if (parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (
    parsed.protocol === "http:" &&
    !isProduction &&
    (!requireHttps || LOCAL_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))
  ) {
    return parsed.origin;
  }
  throw new Error("ORIGIN_HTTPS_REQUIRED");
}

/**
 * Dựng origin URL an toàn cho liên kết trong email giao dịch.
 * Luôn yêu cầu HTTPS ở môi trường production hoặc với domain không phải loopback cục bộ.
 */
export function getEmailAppOrigin(options?: {
  requireHttps?: boolean;
  env?: Record<string, string | undefined>;
}): string {
  const env = options?.env ?? process.env;
  const requireHttps = options?.requireHttps ?? false;
  const isProduction = isProductionRuntime(env);

  const explicitUrl = env.NEXTAUTH_URL?.trim();
  if (explicitUrl) {
    return normalizeConfiguredOrigin(explicitUrl, requireHttps, isProduction);
  }

  // Tên miền riêng khai báo cho production thắng tên miền Vercel tự chọn.
  const publicAppUrl = env.NEXT_PUBLIC_APP_URL?.trim();
  if (env.VERCEL_ENV === "production" && publicAppUrl) {
    return normalizeConfiguredOrigin(publicAppUrl, requireHttps, isProduction);
  }

  if (env.VERCEL_ENV === "production" && env.VERCEL_PROJECT_PRODUCTION_URL?.trim()) {
    const prodHost = env.VERCEL_PROJECT_PRODUCTION_URL.trim().replace(/^https?:\/\//i, "");
    return normalizeConfiguredOrigin(`https://${prodHost}`, requireHttps, isProduction);
  }

  if (env.VERCEL_URL?.trim()) {
    const previewHost = env.VERCEL_URL.trim().replace(/^https?:\/\//i, "");
    return normalizeConfiguredOrigin(`https://${previewHost}`, requireHttps, isProduction);
  }

  if (publicAppUrl) {
    return normalizeConfiguredOrigin(publicAppUrl, requireHttps, isProduction);
  }

  if (isProduction) {
    throw new Error("ORIGIN_HTTPS_REQUIRED");
  }
  return "http://localhost:3000";
}

/**
 * Gửi email qua Resend REST API với timeout và phân loại lỗi xác định/không chắc chắn.
 * Tuyệt đối không ghi log email người nhận, nội dung HTML/text, token hay API key.
 */
export async function sendEmailViaResend(
  input: SendResendEmailInput
): Promise<SendResendEmailResult> {
  const config = getResendConfig(input.env);
  if (!config) {
    console.warn("[EMAIL_SERVICE] Thiếu cấu hình gửi email Resend.");
    return {
      ok: false,
      outcome: "DEFINITIVE_FAILURE",
      code: "RESEND_NOT_CONFIGURED",
      httpStatus: null,
      message: "Dịch vụ gửi email chưa được cấu hình.",
    };
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 8000;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    "Content-Type": "application/json",
  };
  if (input.idempotencyKey) {
    headers["Idempotency-Key"] = input.idempotencyKey;
  }

  const bodyPayload: Record<string, unknown> = {
    from: config.fromEmail,
    to: [input.to],
    subject: input.subject,
    html: input.html,
    text: input.text,
  };
  if (input.tags?.length) {
    bodyPayload.tags = input.tags;
  }
  if (input.headers && Object.keys(input.headers).length > 0) {
    bodyPayload.headers = input.headers;
  }

  try {
    const response = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.ok) {
      let providerEmailId: string | null = null;
      try {
        const parsed = (await response.json()) as { id?: unknown } | null;
        if (parsed && typeof parsed.id === "string" && parsed.id.length > 0) {
          providerEmailId = parsed.id;
        }
      } catch {
        providerEmailId = null;
      }
      return {
        ok: true,
        outcome: "SENT",
        providerEmailId,
      };
    }

    console.warn("[EMAIL_SERVICE] Resend trả về mã lỗi HTTP:", response.status);

    // Các lỗi 4xx (trừ 408 timeout và 429 rate-limit) là từ chối xác định trước khi gửi thư.
    if (
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429
    ) {
      return {
        ok: false,
        outcome: "DEFINITIVE_FAILURE",
        code: `RESEND_HTTP_${response.status}`,
        httpStatus: response.status,
        message: `Resend từ chối yêu cầu gửi email (HTTP ${response.status}).`,
      };
    }

    return {
      ok: false,
      outcome: "UNCERTAIN_FAILURE",
      code: `RESEND_HTTP_${response.status}`,
      httpStatus: response.status,
      message: `Lỗi tạm thời từ dịch vụ gửi email (HTTP ${response.status}).`,
    };
  } catch (error) {
    const isAbort =
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError");
    console.warn(
      "[EMAIL_SERVICE] Kết nối Resend bị gián đoạn hoặc quá thời gian:",
      isAbort ? "TIMEOUT" : "NETWORK_ERROR"
    );
    return {
      ok: false,
      outcome: "UNCERTAIN_FAILURE",
      code: isAbort ? "RESEND_TIMEOUT" : "RESEND_NETWORK_ERROR",
      httpStatus: null,
      message: isAbort
        ? "Quá thời gian chờ phản hồi từ dịch vụ gửi email."
        : "Không kết nối được với dịch vụ gửi email.",
    };
  }
}
