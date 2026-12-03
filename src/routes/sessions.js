import {
  createChatSession,
  extractSessionToken,
  getSessionByToken,
  getSessionMessages,
  SESSION_COOKIE_NAME,
} from '../services/sessions.js';
import { getReservationByReference } from '../services/reservations.js';
import { buildCookie, errorJson, json } from '../utils/http.js';

export async function handleSessionsRoute(request, env, pathname) {
  if (!env.DB) {
    return errorJson('Database binding is not configured.', 503, 'DB_UNAVAILABLE');
  }

  if (pathname === '/api/chat/session' && request.method === 'POST') {
    const { token, session } = await createChatSession(env.DB, env);
    const maxAge = Math.max(1, Number(env.SESSION_EXPIRY_HOURS || 72)) * 3600;
    return json(
      { session, sessionToken: token },
      201,
      { 'Set-Cookie': buildCookie(SESSION_COOKIE_NAME, token, request.url, { maxAge }) }
    );
  }

  if (pathname === '/api/chat/session' && request.method === 'GET') {
    const token = extractSessionToken(request);
    if (!token) return errorJson('Session token missing.', 401, 'SESSION_REQUIRED');

    const session = await getSessionByToken(env.DB, token, env);
    if (!session) return errorJson('Session expired or invalid.', 401, 'SESSION_INVALID');

    let reservation = null;
    if (session.reservationId) {
      const resRow = await env.DB
        .prepare('SELECT booking_reference FROM dpb_reservations WHERE id = ?')
        .bind(session.reservationId)
        .first();
      if (resRow?.booking_reference) {
        reservation = await getReservationByReference(env.DB, resRow.booking_reference);
      }
    }

    return json({ session, reservation });
  }

  if (pathname === '/api/chat/messages' && request.method === 'GET') {
    const token = extractSessionToken(request);
    if (!token) return errorJson('Session token missing.', 401, 'SESSION_REQUIRED');

    const session = await getSessionByToken(env.DB, token, env);
    if (!session) return errorJson('Session expired or invalid.', 401, 'SESSION_INVALID');

    const messages = await getSessionMessages(env.DB, session.id);
    return json({ sessionId: session.id, messages });
  }

  return null;
}
