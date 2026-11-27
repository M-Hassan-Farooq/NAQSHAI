import { getClientIp } from './operatorRateLimiter.js';

/**
 * NAQSHAI Sliding-Window IP Rate Limiter
 * Provides abuse prevention and cost protection across public API routes.
 */

const globalStore = globalThis;
if (!globalStore.__naqshaiRateLimitStores) {
  globalStore.__naqshaiRateLimitStores = new Map();
}
const rateLimitStores = globalStore.__naqshaiRateLimitStores;

/**
 * Checks rate limit for a client IP using an in-memory sliding window.
 *
 * @param {Request} request - Next.js Request object
 * @param {Object} options
 * @param {string} options.bucket - Rate limit namespace (e.g. 'chat', 'phone_otp')
 * @param {number} options.maxRequests - Maximum allowed requests in window
 * @param {number} options.windowMs - Sliding window size in milliseconds
 * @returns {{ allowed: boolean, remaining: number, resetSeconds: number, error?: string }}
 */
export function checkRateLimit(request, { bucket, maxRequests, windowMs }) {
  const ip = getClientIp(request);
  const key = `${bucket}:${ip}`;
  const now = Date.now();

  let record = rateLimitStores.get(key);

  if (!record || now - record.windowStart > windowMs) {
    record = {
      windowStart: now,
      count: 1,
    };
    rateLimitStores.set(key, record);
    return {
      allowed: true,
      remaining: maxRequests - 1,
      resetSeconds: Math.ceil(windowMs / 1000),
    };
  }

  if (record.count >= maxRequests) {
    const resetSeconds = Math.max(1, Math.ceil((record.windowStart + windowMs - now) / 1000));
    return {
      allowed: false,
      remaining: 0,
      resetSeconds,
      error: `Too Many Requests: Rate limit of ${maxRequests} requests per ${Math.round(windowMs / 1000)}s exceeded. Please try again in ${resetSeconds} seconds.`,
    };
  }

  record.count += 1;
  rateLimitStores.set(key, record);
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - record.count),
    resetSeconds: Math.max(1, Math.ceil((record.windowStart + windowMs - now) / 1000)),
  };
}

/**
 * Generates standard HTTP 429 response when rate limit is exceeded.
 * Uses the Web Standard Response.json() API (fully supported in Next.js and Node.js).
 *
 * @param {{ error?: string, resetSeconds?: number }} result
 * @returns {Response}
 */
export function createRateLimitResponse(result) {
  const resetSeconds = result?.resetSeconds || 60;
  return Response.json(
    {
      success: false,
      error: result?.error || 'Rate limit exceeded. Please try again later.',
      retryAfterSeconds: resetSeconds,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(resetSeconds),
        'X-RateLimit-Reset': String(resetSeconds),
        'Cache-Control': 'no-store, private',
      },
    }
  );
}
