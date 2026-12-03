import { runConciergeTurn } from '../services/gemini.js';
import { listRoomsWithPrices } from '../services/rooms.js';
import { getReservationByReference } from '../services/reservations.js';
import {
  appendChatMessage,
  createChatSession,
  extractSessionToken,
  getSessionByToken,
  getSessionMessages,
  SESSION_COOKIE_NAME,
} from '../services/sessions.js';
import { buildCookie, errorJson, json, readJsonBody, sanitizeText } from '../utils/http.js';

export async function handleChatRoute(request, env, pathname) {
  if ((pathname !== '/api/chat/message' && pathname !== '/api/chat') || request.method !== 'POST') {
    return null;
  }

  if (!env.DB) {
    return errorJson('Database binding is not configured.', 503, 'DB_UNAVAILABLE');
  }

  const body = await readJsonBody(request);
  if (!body) return errorJson('Invalid JSON payload.', 400);

  const userText = sanitizeText(body.message || '', 2000);
  if (!userText) {
    return errorJson('Message content is required.', 400, 'EMPTY_MESSAGE');
  }

  // Resolve or auto-create D1 chat session
  let token = extractSessionToken(request);
  let session = token ? await getSessionByToken(env.DB, token, env) : null;
  let newSessionToken = null;

  if (!session) {
    const created = await createChatSession(env.DB, env);
    session = created.session;
    token = created.token;
    newSessionToken = created.token;
  }

  const extraHeaders = {};
  if (newSessionToken) {
    const maxAge = Math.max(1, Number(env.SESSION_EXPIRY_HOURS || 72)) * 3600;
    extraHeaders['Set-Cookie'] = buildCookie(SESSION_COOKIE_NAME, newSessionToken, request.url, { maxAge });
  }

  // Load history BEFORE appending current user message so buildGeminiContents stays clean
  const priorMessages = await getSessionMessages(env.DB, session.id);
  await appendChatMessage(env.DB, session.id, 'guest', userText);

  let activeReservation = null;
  if (session.reservationId) {
    const resRow = await env.DB
      .prepare('SELECT booking_reference FROM dpb_reservations WHERE id = ?')
      .bind(session.reservationId)
      .first();
    if (resRow?.booking_reference) {
      activeReservation = await getReservationByReference(env.DB, resRow.booking_reference);
    }
  }

  const requestOrigin = new URL(request.url).origin;

  try {
    const result = await runConciergeTurn({
      env,
      session,
      historyMessages: priorMessages.slice(-20),
      userText,
      activeReservation,
      requestOrigin,
    });

    await appendChatMessage(env.DB, session.id, 'assistant', result.reply, {
      cards: result.cards,
      modelUsed: result.modelUsed,
    });

    const refreshedSession = await getSessionByToken(env.DB, token, env);

    return json(
      {
        reply: result.reply,
        cards: result.cards,
        session: refreshedSession || session,
        reservation: result.reservation,
        modelUsed: result.modelUsed,
        aiUnavailable: false,
      },
      200,
      extraHeaders
    );
  } catch (err) {
    console.warn('[Chat AI Fallback Activated]', err.code || err.message);

    // Gemini quota exhausted or unavailable — keep D1 session & pending reservation intact, activate guided fallback
    const rooms = await listRoomsWithPrices(env.DB).catch(() => []);
    const fallbackReply = activeReservation
      ? `Our AI concierge is temporarily unavailable, but your reservation (${activeReservation.bookingReference}) is safely saved. Use the guided controls below to review your booking, pay, or check status.`
      : 'Our AI concierge is temporarily unavailable due to high demand. Your conversation is saved — use the guided booking controls below to check live availability and complete your reservation directly.';

    const fallbackCards = activeReservation
      ? [{ type: 'reservation', reservation: activeReservation }]
      : [];

    await appendChatMessage(env.DB, session.id, 'assistant', fallbackReply, {
      aiUnavailable: true,
      cards: fallbackCards,
    });

    return json(
      {
        reply: fallbackReply,
        aiUnavailable: true,
        aiErrorCode: err.code || 'AI_UNAVAILABLE',
        cards: fallbackCards,
        session,
        reservation: activeReservation,
        rooms,
      },
      200,
      extraHeaders
    );
  }
}
