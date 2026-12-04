import { runConciergeTurn } from '../services/gemini.js';
import { getCachedRoomsWithPrices } from '../services/rooms.js';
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

  // Parallelize session history, cached room rates, and active reservation lookup
  const [priorMessages, cachedRooms, activeReservation] = await Promise.all([
    getSessionMessages(env.DB, session.id),
    getCachedRoomsWithPrices(env.DB).catch(() => []),
    session.reservationId
      ? env.DB
          .prepare('SELECT booking_reference FROM dpb_reservations WHERE id = ?')
          .bind(session.reservationId)
          .first()
          .then((row) => (row?.booking_reference ? getReservationByReference(env.DB, row.booking_reference) : null))
      : Promise.resolve(null),
  ]);

  const requestOrigin = new URL(request.url).origin;
  const wantsStream =
    Boolean(body.stream) ||
    (request.headers.get('accept') || '').toLowerCase().includes('text/event-stream');

  if (wantsStream) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const sendSse = async (event, dataObj) => {
      await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(dataObj)}\n\n`));
    };

    (async () => {
      try {
        const [result] = await Promise.all([
          runConciergeTurn({
            env,
            session,
            historyMessages: priorMessages.slice(-12),
            userText,
            activeReservation,
            requestOrigin,
            cachedRooms,
            onTextDelta: async (deltaText) => {
              await sendSse('delta', { text: deltaText });
            },
          }),
          appendChatMessage(env.DB, session.id, 'guest', userText),
        ]);

        const needsSessionRefresh = result.cards.length > 0 || result.reservation !== activeReservation;
        const [, refreshedSession] = await Promise.all([
          appendChatMessage(env.DB, session.id, 'assistant', result.reply, {
            cards: result.cards,
            modelUsed: result.modelUsed,
          }),
          needsSessionRefresh ? getSessionByToken(env.DB, token, env) : Promise.resolve(session),
        ]);

        await sendSse('done', {
          reply: result.reply,
          cards: result.cards,
          session: refreshedSession || session,
          reservation: result.reservation,
          modelUsed: result.modelUsed,
          aiUnavailable: false,
        });
      } catch (err) {
        console.warn('[Chat AI Fallback Activated]', err.code || err.message);
        const rooms = cachedRooms.length ? cachedRooms : await getCachedRoomsWithPrices(env.DB).catch(() => []);
        const fallbackReply = activeReservation
          ? `Our AI concierge is temporarily unavailable, but your reservation (${activeReservation.bookingReference}) is safely saved. Use the guided controls below to review your booking, pay, or check status.`
          : 'Our AI concierge is temporarily unavailable due to high demand. Your conversation is saved — use the guided booking controls below to check live availability and complete your reservation directly.';

        const fallbackCards = activeReservation
          ? [{ type: 'reservation', reservation: activeReservation }]
          : [];

        await appendChatMessage(env.DB, session.id, 'assistant', fallbackReply, {
          aiUnavailable: true,
          cards: fallbackCards,
        }).catch(() => {});

        await sendSse('done', {
          reply: fallbackReply,
          aiUnavailable: true,
          aiErrorCode: err.code || 'AI_UNAVAILABLE',
          cards: fallbackCards,
          session,
          reservation: activeReservation,
          rooms,
        });
      } finally {
        await writer.close().catch(() => {});
      }
    })();

    return new Response(readable, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        ...extraHeaders,
      },
    });
  }

  try {
    const [result] = await Promise.all([
      runConciergeTurn({
        env,
        session,
        historyMessages: priorMessages.slice(-12),
        userText,
        activeReservation,
        requestOrigin,
        cachedRooms,
      }),
      appendChatMessage(env.DB, session.id, 'guest', userText),
    ]);

    const needsSessionRefresh = result.cards.length > 0 || result.reservation !== activeReservation;
    const [, refreshedSession] = await Promise.all([
      appendChatMessage(env.DB, session.id, 'assistant', result.reply, {
        cards: result.cards,
        modelUsed: result.modelUsed,
      }),
      needsSessionRefresh ? getSessionByToken(env.DB, token, env) : Promise.resolve(session),
    ]);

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
    const rooms = cachedRooms.length ? cachedRooms : await getCachedRoomsWithPrices(env.DB).catch(() => []);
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
