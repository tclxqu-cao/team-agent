import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const codeLifetime = 5 * 60_000;
const resendDelay = 60_000;
const sendWindow = 60 * 60_000;
const maxAttempts = 5;
const failure = (status, message) => Object.assign(new Error(message), { status });

export function createPhoneVerification({ send, now = Date.now }) {
  const entries = new Map();
  const key = randomBytes(32);
  const digest = (phone, installationId, purpose, code) => createHmac("sha256", key)
    .update(JSON.stringify([phone, installationId, purpose, code])).digest();

  return {
    async send(phone, installationId, purpose) {
      const time = now();
      for (const [number, entry] of entries) if (entry.windowEnd <= time) entries.delete(number);
      const existing = entries.get(phone);
      if (existing && (existing.count >= 5 || existing.nextSend > time)) throw failure(429, "发送过于频繁，请稍后重试");
      if (!existing && entries.size >= 10_000) throw failure(429, "验证码服务繁忙，请稍后重试");
      const code = randomInt(1_000_000).toString().padStart(6, "0");
      const challenge = {
        hash: digest(phone, installationId, purpose, code), expires: time + codeLifetime, attempts: 0,
        count: (existing?.count ?? 0) + 1, windowEnd: existing?.windowEnd ?? time + sendWindow, nextSend: time + resendDelay,
      };
      entries.set(phone, challenge);
      try {
        await send({ phone, code, expiresInSeconds: codeLifetime / 1000 });
      } catch {
        challenge.hash = null;
        throw failure(503, "验证码发送失败，请稍后重试");
      }
      return { retryAfterSeconds: resendDelay / 1000 };
    },
    consume(phone, installationId, purpose, code) {
      const entry = entries.get(phone);
      if (!entry?.hash || entry.expires <= now() || entry.attempts >= maxAttempts || typeof code !== "string" || !/^\d{6}$/.test(code)) {
        throw failure(400, "验证码无效或已过期");
      }
      entry.attempts++;
      if (!timingSafeEqual(entry.hash, digest(phone, installationId, purpose, code))) throw failure(400, "验证码无效或已过期");
      entry.hash = null;
    },
  };
}
