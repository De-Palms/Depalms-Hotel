import { errorJson } from '../utils/http.js';

// Per-isolate sliding-window rate limiter buckets (lightweight edge guard)
const buckets = new Map();

function getRateLimitConfig(pathname, method) {
  if (pathname === '/api/payments/globalpay/webhook') return null;
  if (method === 'GET' && /^\/api\/payments\/[^/]+\/status$/.test(pathname)) {
    return { bucket: 'pay_status', limit: 25, windowMs: 60_000 };
  }
  if (method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') return null;

  if (pathname === '/api/chat/message' || pathname === '/api/chat') {
    return { bucket: 'chat', limit: 25, windowMs: 60_000 };
  }
  if (/^\/api\/payments\/[^/]+\/retry$/.test(pathname)) {
    return { bucket: 'pay_retry', limit: 5, windowMs: 60_000 };
  }
  if (pathname === '/api/reservations/quote') {
    return { bucket: 'quote', limit: 30, windowMs: 60_000 };
  }
  if (pathname === '/api/reservations' || pathname === '/api/payments/create-link') {
    return { bucket: 'booking', limit: 15, windowMs: 60_000 };
  }
  if (pathname === '/api/admin/auth/forgot-password') {
    return { bucket: 'admin_forgot_pw', limit: 5, windowMs: 60_000 };
  }
  if (pathname === '/api/admin/auth/reset-password') {
    return { bucket: 'admin_reset_pw', limit: 10, windowMs: 60_000 };
  }
  if (pathname === '/api/admin/auth/login' || pathname === '/api/admin/auth/bootstrap') {
    return { bucket: 'admin_auth', limit: 10, windowMs: 60_000 };
  }
  if (pathname.startsWith('/api/admin/')) {
    return { bucket: 'admin_write', limit: 40, windowMs: 60_000 };
  }
  return null;
}

export function checkAdminOrigin(request, pathname) {
  if (!pathname.startsWith('/api/admin/')) return null;
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return null;
  const origin = request.headers.get('origin');
  if (!origin) return null;
  const expectedOrigin = new URL(request.url).origin;
  if (origin !== expectedOrigin) {
    return errorJson('Cross-origin admin request rejected.', 403, 'ORIGIN_MISMATCH');
  }
  return null;
}

export function checkRateLimit(request, pathname) {
  const cfg = getRateLimitConfig(pathname, request.method);
  if (!cfg) return null;

  const ip =
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown';

  const now = Date.now();
  const key = `${cfg.bucket}:${ip}`;
  let entry = buckets.get(key);

  if (!entry || now >= entry.resetAt) {
    entry = { count: 1, resetAt: now + cfg.windowMs };
    buckets.set(key, entry);
    // Keep map bounded in long-lived isolates
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }
    return null;
  }

  entry.count += 1;
  if (entry.count > cfg.limit) {
    const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    const res = errorJson(
      'Too many requests. Please wait a moment and try again.',
      429,
      'RATE_LIMITED',
      { retryAfter }
    );
    const headers = new Headers(res.headers);
    headers.set('Retry-After', String(retryAfter));
    return new Response(res.body, { status: 429, headers });
  }

  return null;
}

export function withSecurityHeaders(response, pathname) {
  if (!response) return response;
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

  if (pathname.startsWith('/api/') || pathname.startsWith('/frontdesk') || pathname.startsWith('/admin')) {
    headers.set('X-Frame-Options', 'DENY');
  } else {
    headers.set('X-Frame-Options', 'SAMEORIGIN');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
