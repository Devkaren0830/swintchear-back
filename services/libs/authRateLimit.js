export function createAuthRateLimitHandler(windowMs, message) {
  return (req, res) => {
    const resetTime = req.rateLimit?.resetTime;
    const retryAfterMs =
      resetTime instanceof Date
        ? Math.max(0, resetTime.getTime() - Date.now())
        : windowMs;

    res.set("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    return res.status(429).json({ ...message, retryAfterMs });
  };
}
