import {
  calculateQuote,
  cancelReservation,
  createPendingReservation,
  getReservationByReference,
} from '../services/reservations.js';
import { createOrReusePaymentLink } from '../services/payments.js';
import { extractSessionToken, getSessionByToken } from '../services/sessions.js';
import { errorJson, json, readJsonBody } from '../utils/http.js';

export async function handleReservationsRoute(request, env, pathname) {
  if (!env.DB) {
    return errorJson('Database binding is not configured.', 503, 'DB_UNAVAILABLE');
  }

  if (pathname === '/api/reservations/quote' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const quote = await calculateQuote(env.DB, body.items, body.checkIn, body.checkOut);
      return json({ quote });
    } catch (err) {
      return errorJson(err.message, 400, 'QUOTE_ERROR');
    }
  }

  if (pathname === '/api/reservations' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const token = extractSessionToken(request);
    const session = token ? await getSessionByToken(env.DB, token, env) : null;

    try {
      const reservation = await createPendingReservation(env.DB, env, {
        guestName: body.guestName,
        guestEmail: body.guestEmail,
        guestPhone: body.guestPhone,
        checkIn: body.checkIn,
        checkOut: body.checkOut,
        numGuests: body.numGuests,
        specialRequests: body.specialRequests,
        items: body.items,
        source: 'online',
        sessionId: session?.id || null,
      });
      let paymentLink = null;
      if (body.createPaymentLink) {
        paymentLink = await createOrReusePaymentLink(
          env.DB,
          env,
          reservation,
          new URL(request.url).origin
        );
      }
      const latestReservation = paymentLink
        ? await getReservationByReference(env.DB, reservation.bookingReference)
        : reservation;
      return json({ reservation: latestReservation, paymentLink }, 201);
    } catch (err) {
      return errorJson(err.message, err.statusCode || 400, 'RESERVATION_ERROR');
    }
  }

  const getMatch = pathname.match(/^\/api\/reservations\/([A-Za-z0-9-]+)$/);
  if (getMatch && request.method === 'GET') {
    const token = extractSessionToken(request);
    const session = token ? await getSessionByToken(env.DB, token, env) : null;
    if (!session) {
      return errorJson('Valid chat session required to view reservation details.', 401, 'SESSION_REQUIRED');
    }

    const reservation = await getReservationByReference(env.DB, getMatch[1]);
    if (!reservation) return errorJson('Reservation not found.', 404, 'NOT_FOUND');

    const isOwner =
      reservation.sessionId === session.id ||
      session.draft?.verifiedBookingRef === reservation.bookingReference;
    if (!isOwner) {
      return errorJson('Access denied for this reservation.', 403, 'FORBIDDEN');
    }

    return json({ reservation });
  }

  const cancelMatch = pathname.match(/^\/api\/reservations\/([A-Za-z0-9-]+)\/cancel$/);
  if (cancelMatch && request.method === 'POST') {
    const token = extractSessionToken(request);
    const session = token ? await getSessionByToken(env.DB, token, env) : null;
    if (!session) {
      return errorJson('Valid chat session required to cancel reservation.', 401, 'SESSION_REQUIRED');
    }

    const existing = await getReservationByReference(env.DB, cancelMatch[1]);
    if (!existing) return errorJson('Reservation not found.', 404, 'NOT_FOUND');
    const isOwner =
      existing.sessionId === session.id ||
      session.draft?.verifiedBookingRef === existing.bookingReference;
    if (!isOwner) {
      return errorJson('Access denied for this reservation.', 403, 'FORBIDDEN');
    }
    if (existing.status !== 'pending_payment') {
      return errorJson('Confirmed or modified bookings must be cancelled through Front Desk (+234 915 311 1592).', 403, 'FORBIDDEN');
    }

    try {
      const updated = await cancelReservation(env.DB, cancelMatch[1], {
        type: 'system',
        id: session.id,
        reason: 'Guest cancelled pending reservation',
      });
      return json({ reservation: updated });
    } catch (err) {
      return errorJson(err.message, 400, 'CANCEL_ERROR');
    }
  }

  return null;
}
