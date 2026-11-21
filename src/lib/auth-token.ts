import crypto from "crypto";

function sessionSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("AUTH_SECRET must contain at least 32 characters.");
  return secret;
}
const COOKIE_NAME = "sb_session";
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 ngày

export interface SessionTokenPayload {
  userId: string;
  tokenVersion: number;
  exp: number;
}

export function signSessionToken(userId: string, tokenVersion: number): string {
  if (typeof userId !== "string" || !userId || !Number.isSafeInteger(tokenVersion) || tokenVersion < 0) {
    throw new Error("Thông tin phiên đăng nhập không hợp lệ.");
  }
  const payload: SessionTokenPayload = {
    userId,
    tokenVersion,
    exp: Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto
    .createHmac("sha256", sessionSecret())
    .update(data)
    .digest("base64url");
  return `${data}.${signature}`;
}

export function verifySessionToken(token: string): SessionTokenPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [data, signature] = parts;
    const expectedSig = crypto
      .createHmac("sha256", sessionSecret())
      .update(data)
      .digest("base64url");

    // Timing safe comparison
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    const payloadRaw = Buffer.from(data, "base64url").toString("utf-8");
    const payload = JSON.parse(payloadRaw) as SessionTokenPayload;

    if (typeof payload.userId !== "string" || !payload.userId
      || !Number.isSafeInteger(payload.tokenVersion) || payload.tokenVersion < 0
      || !Number.isSafeInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) {
      return null; // Token expired
    }

    return { userId: payload.userId, tokenVersion: payload.tokenVersion, exp: payload.exp };
  } catch {
    return null;
  }
}

export const AUTH_COOKIE = {
  name: COOKIE_NAME,
  maxAge: MAX_AGE_SECONDS,
};
