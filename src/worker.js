import { handleRoomsRoute } from './routes/rooms.js';
import { handleSessionsRoute } from './routes/sessions.js';
import { handleReservationsRoute } from './routes/reservations.js';
import { handleChatRoute } from './routes/chat.js';
import { handlePaymentsRoute } from './routes/payments.js';
import { handleAdminRoute } from './routes/admin.js';
import { checkAdminOrigin, checkRateLimit, withSecurityHeaders } from './middleware/security.js';
import { handleQueueBatch } from './queue/consumer.js';
import { reconcilePendingPayments } from './services/payments.js';
import { expirePendingReservations } from './services/reservations.js';
import { expireStaleSessions, purgeOldExpiredSessions } from './services/sessions.js';
import { errorJson, json } from './utils/http.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === '/api/health' && request.method === 'GET') {
      return withSecurityHeaders(
        json({
          ok: true,
          service: 'depalms-hotel-worker',
          hasDb: Boolean(env.DB),
          hasGeminiKey: Boolean(env.GEMINI_API_KEY),
          hasResendKey: Boolean(env.RESEND_API_KEY),
          globalpayMode: env.GLOBALPAY_MODE || 'mock',
          timestamp: new Date().toISOString(),
        }),
        pathname
      );
    }

    if (pathname.startsWith('/api/')) {
      const originRejected = checkAdminOrigin(request, pathname);
      if (originRejected) return withSecurityHeaders(originRejected, pathname);

      const rateLimited = checkRateLimit(request, pathname);
      if (rateLimited) return withSecurityHeaders(rateLimited, pathname);

      try {
        const res =
          (await handleRoomsRoute(request, env, pathname)) ||
          (await handleSessionsRoute(request, env, pathname)) ||
          (await handleChatRoute(request, env, pathname)) ||
          (await handleReservationsRoute(request, env, pathname)) ||
          (await handlePaymentsRoute(request, env, pathname)) ||
          (await handleAdminRoute(request, env, pathname));

        if (res) return withSecurityHeaders(res, pathname);

        return withSecurityHeaders(errorJson('API endpoint not found.', 404, 'NOT_FOUND'), pathname);
      } catch (err) {
        console.error('[Worker API Error]', pathname, err);
        return withSecurityHeaders(errorJson('Internal server error.', 500, 'INTERNAL_ERROR'), pathname);
      }
    }

    if (pathname === '/frontdesk') {
      return Response.redirect(`${url.origin}/frontdesk/`, 302);
    }

    if (pathname === '/admin' || pathname === '/admin/') {
      return Response.redirect(`${url.origin}/frontdesk/`, 302);
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      return pathname.startsWith('/frontdesk') || pathname.startsWith('/admin')
        ? withSecurityHeaders(assetRes, pathname)
        : assetRes;
    }

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil(
      (async () => {
        const [expiredReservations, expiredSessions, purgedSessions] = await Promise.all([
          expirePendingReservations(env.DB),
          expireStaleSessions(env.DB),
          purgeOldExpiredSessions(env.DB),
        ]);
        let reconciled = null;
        if (controller.cron === '*/15 * * * *') {
          reconciled = await reconcilePendingPayments(env.DB, env);
        }
        console.log(
          JSON.stringify({
            event: 'cron_run',
            cron: controller.cron,
            expiredReservations,
            expiredSessions,
            purgedSessions,
            reconciled,
          })
        );
      })()
    );
  },

  async queue(batch, env, ctx) {
    ctx.waitUntil(handleQueueBatch(batch, env));
  },
};
