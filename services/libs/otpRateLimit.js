// ── Rate limit de envío de OTP (3 por número cada 10 minutos) ──
// El cupo solo se consume cuando el envío realmente tiene éxito
// (commitSendLimit), de modo que un fallo de SMTP/reintento del usuario
// no castigue el límite ni dispare un 429 injusto.
export const OTP_SEND_WINDOW_MS = 10 * 60 * 1000;
export const OTP_SEND_MAX = 3;

const otpSendLimits = new Map();

/**
 * Consulta el cupo de envíos del número SIN consumirlo.
 * @param {string} phone
 * @returns {{allowed: boolean, retryAfterMs: number}}
 */
export function peekSendLimit(phone) {
  const now = Date.now();
  const entry = otpSendLimits.get(phone);

  if (!entry || now - entry.firstTs > OTP_SEND_WINDOW_MS) {
    return { allowed: true, retryAfterMs: 0 };
  }

  if (entry.count >= OTP_SEND_MAX) {
    return {
      allowed: false,
      retryAfterMs: OTP_SEND_WINDOW_MS - (now - entry.firstTs),
    };
  }

  return { allowed: true, retryAfterMs: 0 };
}

/**
 * Consume un envío del cupo. Debe llamarse SOLO tras un envío exitoso.
 * @param {string} phone
 * @returns {{allowed: boolean, retryAfterMs: number}}
 */
export function commitSendLimit(phone) {
  const now = Date.now();
  const entry = otpSendLimits.get(phone);

  if (!entry || now - entry.firstTs > OTP_SEND_WINDOW_MS) {
    otpSendLimits.set(phone, { firstTs: now, count: 1 });
    return { allowed: true, retryAfterMs: 0 };
  }

  if (entry.count >= OTP_SEND_MAX) {
    return {
      allowed: false,
      retryAfterMs: OTP_SEND_WINDOW_MS - (now - entry.firstTs),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterMs: 0 };
}

// Cuánto falta para poder volver a enviar (sin consumir intentos)
export function getSendLimitRemaining(phone) {
  const now = Date.now();
  const entry = otpSendLimits.get(phone);
  if (!entry || now - entry.firstTs > OTP_SEND_WINDOW_MS) return 0;
  if (entry.count >= OTP_SEND_MAX) {
    return OTP_SEND_WINDOW_MS - (now - entry.firstTs);
  }
  return 0;
}

export function formatWaitTime(ms) {
  if (ms <= 0) return "ahora mismo";
  const minutes = Math.ceil(ms / 60000);
  if (minutes < 1) return "menos de un minuto";
  return `${minutes} minuto${minutes > 1 ? "s" : ""}`;
}

/** Solo para tests. */
export function resetOtpSendLimits() {
  otpSendLimits.clear();
}
