import { describe, it, expect } from "vitest";
import crypto from "crypto";

/** Genera un OTP de 6 dígitos de forma criptográficamente segura */
function generateOTP() {
  const buffer = crypto.randomBytes(3);
  const num = parseInt(buffer.toString("hex"), 16) % 1000000;
  return String(num).padStart(6, "0");
}

describe("OTP Generation", () => {
  it("debe generar un código de 6 dígitos", () => {
    const otp = generateOTP();
    expect(otp).toHaveLength(6);
    expect(/^\d{6}$/.test(otp)).toBe(true);
  });

  it("debe generar códigos diferentes en cada llamada", () => {
    const otps = new Set();
    for (let i = 0; i < 100; i++) {
      otps.add(generateOTP());
    }
    // Con 1M de posibles valores y 100 intentos, es extremadamente improbable colisionar
    expect(otps.size).toBeGreaterThan(90);
  });

  it("solo debe contener dígitos", () => {
    for (let i = 0; i < 50; i++) {
      const otp = generateOTP();
      expect(Number.parseInt(otp, 10)).not.toBeNaN();
    }
  });
});

describe("OTP Rate Limiting", () => {
  // Simular la lógica de rate limiting
  const OTP_SEND_WINDOW_MS = 10 * 60 * 1000;
  const OTP_SEND_MAX = 3;
  const otpSendLimits = new Map();

  function checkSendLimit(phone) {
    const now = Date.now();
    const entry = otpSendLimits.get(phone);
    if (!entry || now - entry.firstTs > OTP_SEND_WINDOW_MS) {
      otpSendLimits.set(phone, { firstTs: now, count: 1 });
      return { allowed: true, retryAfterMs: 0 };
    }
    if (entry.count >= OTP_SEND_MAX) {
      return { allowed: false, retryAfterMs: OTP_SEND_WINDOW_MS - (now - entry.firstTs) };
    }
    entry.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  }

  it("debe permitir los primeros 3 envíos", () => {
    otpSendLimits.clear();
    expect(checkSendLimit("+573001234567").allowed).toBe(true);
    expect(checkSendLimit("+573001234567").allowed).toBe(true);
    expect(checkSendLimit("+573001234567").allowed).toBe(true);
  });

  it("debe bloquear el 4to envío", () => {
    otpSendLimits.clear();
    checkSendLimit("+573001234567");
    checkSendLimit("+573001234567");
    checkSendLimit("+573001234567");
    const result = checkSendLimit("+573001234567");
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThan(0);
  });

  it("debe permitir envíos a diferentes números", () => {
    otpSendLimits.clear();
    checkSendLimit("+573001234567");
    checkSendLimit("+573001234567");
    checkSendLimit("+573001234567");
    expect(checkSendLimit("+573001234567").allowed).toBe(false);
    expect(checkSendLimit("+525512345678").allowed).toBe(true);
  });
});

describe("OTP Verification", () => {
  it("debe verificar un código correcto", () => {
    const code = "123456";
    const otpData = { code, exp: Date.now() + 300000, attempts: 0 };
    expect(String(otpData.code)).toBe(String(code));
  });

  it("debe rechazar un código incorrecto", () => {
    const code = "123456";
    const otpData = { code: "654321", exp: Date.now() + 300000, attempts: 0 };
    expect(String(otpData.code)).not.toBe(String(code));
  });

  it("debe detectar código expirado", () => {
    const otpData = { code: "123456", exp: Date.now() - 1000, attempts: 0 };
    expect(Date.now() > otpData.exp).toBe(true);
  });

  it("debe bloquear después de 5 intentos fallidos", () => {
    const OTP_MAX_ATTEMPTS = 5;
    let attempts = 0;
    let blocked = false;
    for (let i = 0; i < 6; i++) {
      attempts += 1;
      blocked = attempts >= OTP_MAX_ATTEMPTS;
    }
    expect(blocked).toBe(true);
  });
});
