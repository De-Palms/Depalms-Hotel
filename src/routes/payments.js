import {
  decryptGlobalPayWebhook,
  encryptGlobalPayWebhook,
  getWebhookCryptoKey,
} from '../services/globalpay.js';
import {
  createOrReusePaymentLink,
  getPaymentStatusForReservation,
  verifyAndFinalizePayment,
} from '../services/payments.js';
import { getReservationByReference } from '../services/reservations.js';
import { extractSessionToken, getSessionByToken } from '../services/sessions.js';
import { errorJson, json, readJsonBody, sanitizeText } from '../utils/http.js';

export async function handlePaymentsRoute(request, env, pathname) {
  if (!env.DB) {
    return errorJson('Database binding is not configured.', 503, 'DB_UNAVAILABLE');
  }

  // 1. Create or reuse hosted GlobalPay checkout link (session-scoped)
  if (pathname === '/api/payments/create-link' && request.method === 'POST') {
    const token = extractSessionToken(request);
    const session = token ? await getSessionByToken(env.DB, token, env) : null;
    if (!session) {
      return errorJson('Valid chat session required.', 401, 'SESSION_REQUIRED');
    }

    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const ref = sanitizeText(body.bookingReference || body.reference || '', 32);
    if (!ref) return errorJson('bookingReference is required.', 400);

    const reservation = await getReservationByReference(env.DB, ref);
    if (!reservation) return errorJson('Reservation not found.', 404, 'NOT_FOUND');
    const isOwner =
      reservation.sessionId === session.id ||
      session.draft?.verifiedBookingRef === reservation.bookingReference;
    if (!isOwner) {
      return errorJson('Access denied for this reservation.', 403, 'FORBIDDEN');
    }

    try {
      const paymentLink = await createOrReusePaymentLink(
        env.DB,
        env,
        reservation,
        new URL(request.url).origin,
        { forceNew: Boolean(body.forceNew) }
      );
      return json({ paymentLink });
    } catch (err) {
      return errorJson(err.message, 400, 'PAYMENT_LINK_ERROR');
    }
  }

  // 2. Public non-AI payment status endpoint (used by payment-return.html)
  const statusMatch = pathname.match(/^\/api\/payments\/([A-Za-z0-9-]+)\/status$/);
  if (statusMatch && request.method === 'GET') {
    const status = await getPaymentStatusForReservation(env.DB, env, statusMatch[1]);
    if (!status) return errorJson('Reservation not found.', 404, 'NOT_FOUND');
    return json(status);
  }

  // 2b. Retry declined/failed payment with a brand-new merchantTxnRef (proof via previousMerchantTxnRef)
  const retryMatch = pathname.match(/^\/api\/payments\/([A-Za-z0-9-]+)\/retry$/);
  if (retryMatch && request.method === 'POST') {
    const ref = sanitizeText(retryMatch[1], 32).toUpperCase();
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const prevTxnRef = sanitizeText(body.previousMerchantTxnRef || body.txn || '', 80);
    if (!prevTxnRef) {
      return errorJson('Previous transaction reference is required to retry payment.', 400);
    }

    const reservation = await getReservationByReference(env.DB, ref);
    if (!reservation) return errorJson('Reservation not found.', 404, 'NOT_FOUND');

    const prevPayment = await env.DB
      .prepare(
        `SELECT id, status FROM dpb_payments
         WHERE reservation_id = ? AND merchant_txn_ref = ?
         LIMIT 1`
      )
      .bind(reservation.id, prevTxnRef)
      .first();

    if (!prevPayment) {
      return errorJson('Invalid transaction reference for this reservation.', 403, 'FORBIDDEN');
    }

    try {
      const paymentLink = await createOrReusePaymentLink(
        env.DB,
        env,
        reservation,
        new URL(request.url).origin,
        { forceNew: true }
      );
      return json({ paymentLink });
    } catch (err) {
      return errorJson(err.message, 400, 'PAYMENT_RETRY_ERROR');
    }
  }

  // 3. GlobalPay encrypted AES-128-CBC webhook endpoint
  if (pathname === '/api/payments/globalpay/webhook' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body || !body.Request) {
      return json(
        { ResponseCode: '99', ResponseDescription: 'Invalid webhook payload', Status: false },
        200
      );
    }

    try {
      const keyStr = getWebhookCryptoKey(env);
      const decrypted = await decryptGlobalPayWebhook(body.Request, keyStr);

      const globalpayTxnRef = decrypted?.TransactionReference || null;
      const merchantTxnRef = decrypted?.MerchantTransactionreference || decrypted?.MerchantTransactionReference || null;

      if (!globalpayTxnRef && !merchantTxnRef) {
        return json(
          { ResponseCode: '99', ResponseDescription: 'Missing transaction references', Status: false },
          200
        );
      }

      await verifyAndFinalizePayment(env.DB, env, {
        merchantTxnRef,
        globalpayTxnRef,
        source: 'globalpay_webhook',
        decryptedWebhook: decrypted,
      });

      return json(
        { ResponseCode: '00', ResponseDescription: 'Request was successful', Status: true },
        200
      );
    } catch (err) {
      console.error('[GlobalPay Webhook Error]', err.message);
      return json(
        { ResponseCode: '99', ResponseDescription: 'Request was not successful', Status: false },
        200
      );
    }
  }

  // 4. Mock GlobalPay simulator (strictly blocked when GLOBALPAY_MODE === 'live')
  if (pathname === '/api/payments/mock/simulate' && request.method === 'POST') {
    if ((env.GLOBALPAY_MODE || 'mock').toLowerCase() === 'live') {
      return errorJson('Mock simulator is disabled in live mode.', 403, 'FORBIDDEN');
    }

    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const ref = sanitizeText(body.bookingReference || '', 32);
    const outcome = body.outcome === 'failed' ? 'Failed' : 'Successful';
    const reservation = await getReservationByReference(env.DB, ref);
    if (!reservation) return errorJson('Reservation not found.', 404, 'NOT_FOUND');

    const latestPay = reservation.latestPayment;
    if (!latestPay) {
      return errorJson('No pending payment record found for this reservation.', 400, 'NO_PAYMENT');
    }

    // Exercise the full AES-128-CBC encrypt -> decrypt -> verify pipeline
    const keyStr = getWebhookCryptoKey(env);
    const mockWebhookPayload = {
      TransactionFee: 0,
      TransactionReference: latestPay.globalpayTxnRef || `MOCKGP-${Date.now()}`,
      MerchantTransactionreference: latestPay.merchantTxnRef,
      PaymentDate: new Date().toISOString().slice(0, 19),
      PaymentChannel: 'Mock Card Checkout',
      InAmount: latestPay.expectedAmount,
      Amount: latestPay.expectedAmount,
      ChargeOn: 'ChargeMerchant',
      Customer: reservation.guestEmail,
      Currency: reservation.currency || 'NGN',
      AccountNumber: '0000000000',
      RedirectUrl: `${new URL(request.url).origin}/payment-return.html?ref=${reservation.bookingReference}`,
      TransactionSource: 'MockCheckout',
      Status: outcome,
    };

    const encryptedRequest = await encryptGlobalPayWebhook(mockWebhookPayload, keyStr);
    const decrypted = await decryptGlobalPayWebhook(encryptedRequest, keyStr);

    const result = await verifyAndFinalizePayment(env.DB, env, {
      merchantTxnRef: decrypted.MerchantTransactionreference,
      globalpayTxnRef: decrypted.TransactionReference,
      source: 'mock_webhook_simulator',
      decryptedWebhook: decrypted,
    });

    const updatedStatus = await getPaymentStatusForReservation(env.DB, env, reservation.bookingReference);
    return json({ simulated: true, result, status: updatedStatus });
  }

  return null;
}
