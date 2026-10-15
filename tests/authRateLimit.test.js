import { describe, expect, it, vi } from "vitest";
import { createAuthRateLimitHandler } from "../services/libs/authRateLimit.js";

describe("auth rate limit handler", () => {
  it("returns the remaining window in Retry-After and retryAfterMs", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T12:00:00.000Z"));

    const response = {
      headers: {},
      set(name, value) {
        this.headers[name] = value;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    try {
      const handler = createAuthRateLimitHandler(900000, {
        success: false,
        message: "Demasiados intentos de autenticación.",
      });
      handler(
        { rateLimit: { resetTime: new Date("2026-10-03T12:00:45.250Z") } },
        response,
      );

      expect(response.statusCode).toBe(429);
      expect(response.headers["Retry-After"]).toBe("46");
      expect(response.body).toEqual({
        success: false,
        message: "Demasiados intentos de autenticación.",
        retryAfterMs: 45250,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the configured window when the store has no reset time", () => {
    const response = {
      headers: {},
      set(name, value) {
        this.headers[name] = value;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    createAuthRateLimitHandler(900000, { success: false })({}, response);

    expect(response.statusCode).toBe(429);
    expect(response.headers["Retry-After"]).toBe("900");
    expect(response.body.retryAfterMs).toBe(900000);
  });
});
