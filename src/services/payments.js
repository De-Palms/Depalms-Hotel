import { generateId, randomTokenHex } from '../utils/crypto.js';
import { formatNaira } from '../utils/http.js';
import { getReservationByReference } from './reservations.js';
import {
  downloadReconciliation,
  generateGlobalPayLink,
  requeryByGlobalPayRef,
  requeryByMerchantRef,
} from './globalpay.js';
import { processBackgroundJob } from '../queue/consumer.js';

function splitGuestName(fullName) {
  const parts = String(fullName || 'De Palms Guest').trim().split(/\s+/);
  const firstName = parts[0] || 'Guest';
  const lastName = parts.slice(1).join(' ') || firstName;
  return { firstName, lastName };
}

function normalizeGatewayStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'successful' || s === 'success' || s === 'paid' || s === 'completed') return 'successful';
  if (s === 'failed' || s === 'declined' || s === 'cancelled' || s === 'reversed') return 'failed';
  if (s === 'processing' || s === 'in_progress') return 'processing';
  return 'pending';
}

async function enqueueNotificationAndEmail(env, payload) {
  if (env?.JOBS_QUEUE) {
    try {
      await env.JOBS_QUEUE.send(payload);
      return;
    } catch (err) {
      console.warn('[Queue Enqueue Fallback]', err.message);
    }
  }
  try {
    await processBackgroundJob(payload, env);
  } catch (err) {
    console.warn('[Inline Background Job Error]', payload?.type, err.message);
  }
}

export async function createOrReusePaymentLink(db, env, reservation, requestOrigin = null, { forceNew = false } = {}) {
  if (!reservation) {
    throw new Error('Reservation not found.');
  }
  const amountToCharge =
    reservation.balanceRemaining != null
      ? Number(reservation.balanceRemaining)
      : Math.max(0, Number(reservation.totalAmount || 0) - Number(reservation.amountPaid || 0));

  if (amountToCharge <= 0) {
    throw new Error(`Reservation ${reservation.bookingReference} is already paid in full.`);
  }
  if (!['pending_payment', 'modified', 'confirmed'].includes(reservation.status)) {
    throw new Error(`Reservation ${reservation.bookingReference} is ${reservation.status} and cannot accept payment.`);
  }
  if (reservation.status === 'pending_payment' && reservation.holdExpiresAt) {
    const expRow = await db
      .prepare(`SELECT datetime(?) <= datetime('now') AS is_expired`)
      .bind(reservation.holdExpiresAt)
      .first();
    if (expRow?.is_expired) {
      throw new Error(`Reservation ${reservation.bookingReference} hold window has expired. Please start a new availability check.`);
    }
  }

  const countRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM dpb_payments WHERE reservation_id = ?')
    .bind(reservation.id)
    .first();
  if (Number(countRow?.cnt || 0) >= 8 && forceNew) {
    throw new Error('Maximum payment retry attempts reached for this reservation. Please contact Front Desk.');
  }

  const mode = (env.GLOBALPAY_MODE || 'mock').toLowerCase();
  const existing = await db
    .prepare(
      `SELECT id, merchant_txn_ref, globalpay_txn_ref, checkout_url, expected_amount, currency, status, created_at
       FROM dpb_payments
       WHERE reservation_id = ? AND status = 'pending' AND checkout_url IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .bind(reservation.id)
    .first();

  const existingIsMock = Boolean(existing?.checkout_url && existing.checkout_url.includes('mock=1'));
  const existingMatchesMode = existing ? (mode === 'live' ? !existingIsMock : existingIsMock) : false;

  let stillReusablePending = Boolean(existing && existingMatchesMode);
  if (existing && mode === 'live' && !existingIsMock) {
    try {
      const liveCheck = await verifyAndFinalizePayment(db, env, {
        merchantTxnRef: existing.merchant_txn_ref,
        globalpayTxnRef: existing.globalpay_txn_ref,
        source: 'pre_link_requery',
      });
      if (liveCheck?.status === 'successful') {
        throw new Error(`Reservation ${reservation.bookingReference} is already paid in full.`);
      }
      if (liveCheck?.status === 'failed' || liveCheck?.status === 'manual_review') {
        stillReusablePending = false;
      }
    } catch (err) {
      if (err.message && err.message.includes('already paid in full')) throw err;
      console.warn('[Pre-Link GlobalPay Requery]', err.message);
    }
  }

  if (!forceNew && existing && existingMatchesMode && stillReusablePending && Number(existing.expected_amount) === amountToCharge) {
    return {
      paymentId: existing.id,
      bookingReference: reservation.bookingReference,
      merchantTxnRef: existing.merchant_txn_ref,
      globalpayTxnRef: existing.globalpay_txn_ref,
      checkoutUrl: existing.checkout_url,
      amount: Number(existing.expected_amount),
      formattedAmount: formatNaira(existing.expected_amount),
      currency: existing.currency,
      holdExpiresAt: reservation.holdExpiresAt,
      isMock: mode !== 'live',
      reused: true,
    };
  }

  if (Number(countRow?.cnt || 0) >= 8) {
    throw new Error('Maximum payment link attempts reached for this reservation. Please contact Front Desk.');
  }

  const paymentId = generateId('pay');
  const merchantTxnRef = `DPTX-${reservation.bookingReference}-${randomTokenHex(4).toUpperCase()}`;
  const baseOrigin = (requestOrigin || env.APP_BASE_URL || 'https://depalmshotel.com').replace(/\/+$/, '');
  const redirectUrl = `${baseOrigin}/payment-return.html?ref=${encodeURIComponent(reservation.bookingReference)}&txn=${encodeURIComponent(merchantTxnRef)}`;

  let checkoutUrl = '';
  let globalpayTxnRef = null;

  if (mode === 'live') {
    const { firstName, lastName } = splitGuestName(reservation.guestName);
    const data = await generateGlobalPayLink(env, {
      amount: amountToCharge,
      merchantTransactionReference: merchantTxnRef,
      redirectUrl,
      firstName,
      lastName,
      currency: reservation.currency || 'NGN',
      phoneNumber: reservation.guestPhone,
      emailAddress: reservation.guestEmail,
      bookingReference: reservation.bookingReference,
    });
    checkoutUrl = data.checkoutUrl;
    globalpayTxnRef = data.transactionReference || null;
  } else {
    checkoutUrl = `${redirectUrl}&mock=1`;
    globalpayTxnRef = `MOCKGP-${randomTokenHex(6).toUpperCase()}`;
  }

  const batchStmts = [];
  if (existing?.id) {
    batchStmts.push(
      db
        .prepare(
          `UPDATE dpb_payments
           SET status = 'failed', updated_at = datetime('now')
           WHERE id = ? AND status = 'pending'`
        )
        .bind(existing.id)
    );
  }
  batchStmts.push(
    db
      .prepare(
        `INSERT INTO dpb_payments (
           id, reservation_id, merchant_txn_ref, globalpay_txn_ref,
           checkout_url, expected_amount, currency, status
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`
      )
      .bind(
        paymentId,
        reservation.id,
        merchantTxnRef,
        globalpayTxnRef,
        checkoutUrl,
        amountToCharge,
        reservation.currency || 'NGN'
      ),
    db
      .prepare(
        `UPDATE dpb_reservations
         SET payment_status = CASE WHEN payment_status IN ('not_started', 'failed') THEN 'pending' ELSE payment_status END,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(reservation.id)
  );

  await db.batch(batchStmts);

  return {
    paymentId,
    bookingReference: reservation.bookingReference,
    merchantTxnRef,
    globalpayTxnRef,
    checkoutUrl,
    amount: amountToCharge,
    formattedAmount: formatNaira(amountToCharge),
    currency: reservation.currency || 'NGN',
    holdExpiresAt: reservation.holdExpiresAt,
    isMock: mode !== 'live',
    reused: false,
  };
}

export async function verifyAndFinalizePayment(db, env, {
  merchantTxnRef = null,
  globalpayTxnRef = null,
  source = 'webhook',
  decryptedWebhook = null,
  mockOutcome = null,
}) {
  // 1. Locate matching payment row
  let paymentRow = null;
  if (merchantTxnRef) {
    paymentRow = await db
      .prepare('SELECT * FROM dpb_payments WHERE merchant_txn_ref = ?')
      .bind(merchantTxnRef)
      .first();
  }
  if (!paymentRow && globalpayTxnRef) {
    paymentRow = await db
      .prepare('SELECT * FROM dpb_payments WHERE globalpay_txn_ref = ?')
      .bind(globalpayTxnRef)
      .first();
  }

  if (!paymentRow) {
    return { found: false, status: 'not_found' };
  }

  const reservation = await db
    .prepare('SELECT * FROM dpb_reservations WHERE id = ?')
    .bind(paymentRow.reservation_id)
    .first();

  if (!reservation) {
    return { found: false, status: 'reservation_missing' };
  }

  // 2. Strict idempotency check
  if (paymentRow.status === 'successful' && reservation.status === 'confirmed') {
    return {
      found: true,
      alreadyConfirmed: true,
      status: 'successful',
      bookingReference: reservation.booking_reference,
    };
  }

  const mode = (env.GLOBALPAY_MODE || 'mock').toLowerCase();
  let verifiedData = null;
  let rawVerifyPayload = null;

  if (mode === 'live') {
    const refToQuery = paymentRow.globalpay_txn_ref || globalpayTxnRef;
    rawVerifyPayload = refToQuery
      ? await requeryByGlobalPayRef(env, refToQuery)
      : await requeryByMerchantRef(env, paymentRow.merchant_txn_ref);

    const record = Array.isArray(rawVerifyPayload?.data)
      ? rawVerifyPayload.data[0]
      : rawVerifyPayload?.data;

    if (!rawVerifyPayload?.isSuccessful || !record) {
      return {
        found: true,
        status: 'processing',
        bookingReference: reservation.booking_reference,
        message: 'Transaction verification pending from gateway.',
      };
    }

    verifiedData = {
      status: normalizeGatewayStatus(record.transactionStatus),
      amountFromMerchant: Number(record.amountFromMerchant ?? record.inAmount ?? 0),
      amountPaid: Number(record.amountPaid ?? record.amount ?? 0),
      currency: String(record.currency || 'NGN').toUpperCase(),
      merchantTxnRef: String(record.merchantTxnref || record.merchantTransactionReference || '').trim(),
      globalpayTxnRef: paymentRow.globalpay_txn_ref || globalpayTxnRef || record.retrievalReferenceNumber || null,
      chargeBearer: record.chargeBearer || decryptedWebhook?.ChargeOn || null,
      paymentChannel: record.transactionChannel || decryptedWebhook?.PaymentChannel || null,
    };
  } else {
    // Mock verification using decrypted webhook or simulated outcome
    const outcome = decryptedWebhook?.Status
      ? normalizeGatewayStatus(decryptedWebhook.Status)
      : normalizeGatewayStatus(mockOutcome || 'Successful');

    verifiedData = {
      status: outcome,
      amountFromMerchant: Number(decryptedWebhook?.InAmount ?? paymentRow.expected_amount),
      amountPaid: Number(decryptedWebhook?.Amount ?? paymentRow.expected_amount),
      currency: String(decryptedWebhook?.Currency || paymentRow.currency || 'NGN').toUpperCase(),
      merchantTxnRef: decryptedWebhook?.MerchantTransactionreference || paymentRow.merchant_txn_ref,
      globalpayTxnRef: decryptedWebhook?.TransactionReference || paymentRow.globalpay_txn_ref,
      chargeBearer: decryptedWebhook?.ChargeOn || 'ChargeMerchant',
      paymentChannel: decryptedWebhook?.PaymentChannel || 'Card (Mock)',
    };
    rawVerifyPayload = { mode: 'mock', source, decryptedWebhook, verifiedData };
  }

  const rawJson = JSON.stringify(rawVerifyPayload);

  // 3. Handle gateway failure
  if (verifiedData.status === 'failed') {
    await db.batch([
      db
        .prepare(
          `UPDATE dpb_payments
           SET status = 'failed',
               globalpay_txn_ref = COALESCE(?, globalpay_txn_ref),
               payment_channel = COALESCE(?, payment_channel),
               raw_verify_json = ?,
               updated_at = datetime('now')
           WHERE id = ? AND status != 'successful'`
        )
        .bind(verifiedData.globalpayTxnRef, verifiedData.paymentChannel, rawJson, paymentRow.id),
      db
        .prepare(
          `UPDATE dpb_reservations
           SET payment_status = 'failed', updated_at = datetime('now')
           WHERE id = ? AND status = 'pending_payment'`
        )
        .bind(reservation.id),
      db
        .prepare(
          `INSERT INTO dpb_notification_logs (id, type, reservation_id, title, message)
           VALUES (?, 'payment_failed', ?, ?, ?)`
        )
        .bind(
          generateId('ntf'),
          reservation.id,
          `Payment Failed — ${reservation.booking_reference}`,
          `Payment attempt failed for ${reservation.booking_reference} (${formatNaira(reservation.total_amount)}).`
        ),
    ]);

    await enqueueNotificationAndEmail(env, {
      type: 'SEND_EMAIL',
      templateKey: 'payment_failed',
      reservationId: reservation.id,
      bookingReference: reservation.booking_reference,
    });

    return {
      found: true,
      status: 'failed',
      bookingReference: reservation.booking_reference,
    };
  }

  if (verifiedData.status !== 'successful') {
    await db
      .prepare(
        `UPDATE dpb_payments
         SET status = 'processing',
             raw_verify_json = ?,
             updated_at = datetime('now')
         WHERE id = ? AND status = 'pending'`
      )
      .bind(rawJson, paymentRow.id)
      .run();

    return {
      found: true,
      status: 'processing',
      bookingReference: reservation.booking_reference,
    };
  }

  // 4. Validate amount, currency, reference, anti-replay uniqueness & reservation state
  const duplicateGpRefRow = verifiedData.globalpayTxnRef
    ? await db
        .prepare(
          `SELECT id, reservation_id FROM dpb_payments
           WHERE globalpay_txn_ref = ? AND status = 'successful' AND id != ?
           LIMIT 1`
        )
        .bind(verifiedData.globalpayTxnRef, paymentRow.id)
        .first()
    : null;

  const amountMatches = Math.abs(verifiedData.amountFromMerchant - Number(paymentRow.expected_amount)) < 0.01;
  const currencyMatches = verifiedData.currency === String(reservation.currency || 'NGN').toUpperCase();
  const refMatches = verifiedData.merchantTxnRef === paymentRow.merchant_txn_ref;
  const noDuplicateGpRef = !duplicateGpRefRow;
  const reservationAcceptsConfirmation = ['pending_payment', 'modified', 'confirmed'].includes(reservation.status);

  if (!amountMatches || !currencyMatches || !refMatches || !noDuplicateGpRef || !reservationAcceptsConfirmation) {
    const mismatchReason = !noDuplicateGpRef
      ? `Duplicate GlobalPay transaction reference detected (${verifiedData.globalpayTxnRef})`
      : !amountMatches
        ? `Amount mismatch: expected ${paymentRow.expected_amount}, gateway reported ${verifiedData.amountFromMerchant}`
        : !currencyMatches
          ? `Currency mismatch: expected ${reservation.currency}, got ${verifiedData.currency}`
          : !refMatches
            ? `Merchant reference mismatch (expected ${paymentRow.merchant_txn_ref}, got ${verifiedData.merchantTxnRef || 'missing'})`
            : `Paid after reservation status became ${reservation.status}`;

    await db.batch([
      db
        .prepare(
          `UPDATE dpb_payments
           SET status = 'manual_review',
               globalpay_txn_ref = COALESCE(?, globalpay_txn_ref),
               amount_paid = ?,
               charge_bearer = ?,
               payment_channel = ?,
               raw_verify_json = ?,
               verified_at = datetime('now'),
               updated_at = datetime('now')
           WHERE id = ? AND status != 'successful'`
        )
        .bind(
          verifiedData.globalpayTxnRef,
          verifiedData.amountPaid,
          verifiedData.chargeBearer,
          verifiedData.paymentChannel,
          rawJson,
          paymentRow.id
        ),
      db
        .prepare(
          `UPDATE dpb_reservations
           SET status = 'manual_review', payment_status = 'manual_review', updated_at = datetime('now')
           WHERE id = ? AND status != 'confirmed'`
        )
        .bind(reservation.id),
      db
        .prepare(
          `INSERT INTO dpb_notification_logs (id, type, reservation_id, title, message)
           VALUES (?, 'manual_review', ?, ?, ?)`
        )
        .bind(
          generateId('ntf'),
          reservation.id,
          `Manual Review Required — ${reservation.booking_reference}`,
          mismatchReason
        ),
      db
        .prepare(
          `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, after_json)
           VALUES (?, 'webhook', ?, 'PAYMENT_MANUAL_REVIEW', 'reservation', ?, ?, ?)`
        )
        .bind(generateId('aud'), source, reservation.id, mismatchReason, rawJson),
    ]);

    return {
      found: true,
      status: 'manual_review',
      bookingReference: reservation.booking_reference,
      reason: mismatchReason,
    };
  }

  // 5. Idempotent conditional confirmation update
  const updatePaymentRes = await db
    .prepare(
      `UPDATE dpb_payments
       SET status = 'successful',
           globalpay_txn_ref = COALESCE(?, globalpay_txn_ref),
           amount_paid = ?,
           charge_bearer = ?,
           payment_channel = ?,
           raw_verify_json = ?,
           verified_at = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ? AND status != 'successful'`
    )
    .bind(
      verifiedData.globalpayTxnRef,
      verifiedData.amountPaid,
      verifiedData.chargeBearer,
      verifiedData.paymentChannel,
      rawJson,
      paymentRow.id
    )
    .run();

  if ((updatePaymentRes.meta?.changes || 0) === 0) {
    return {
      found: true,
      alreadyConfirmed: true,
      status: 'successful',
      bookingReference: reservation.booking_reference,
    };
  }

  const paidSumRow = await db
    .prepare(
      `SELECT COALESCE(SUM(
         CASE
           WHEN merchant_txn_ref LIKE 'MANUAL-%' THEN COALESCE(amount_paid, expected_amount)
           ELSE COALESCE(expected_amount, amount_paid)
         END
       ), 0) AS total_paid
       FROM dpb_payments
       WHERE reservation_id = ? AND status = 'successful'`
    )
    .bind(reservation.id)
    .first();

  const totalPaidNow = Number(paidSumRow?.total_paid || 0);
  const fullyPaid = totalPaidNow >= Number(reservation.total_amount || 0);

  await db.batch([
    db
      .prepare(
        `UPDATE dpb_reservations
         SET status = ?,
             payment_status = ?,
             hold_expires_at = CASE WHEN ? THEN NULL ELSE hold_expires_at END,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        fullyPaid ? 'confirmed' : reservation.status,
        fullyPaid ? 'successful' : 'processing',
        fullyPaid ? 1 : 0,
        reservation.id
      ),
    db
      .prepare(
        `INSERT INTO dpb_notification_logs (id, type, reservation_id, title, message)
         VALUES (?, 'reservation_confirmed', ?, ?, ?)`
      )
      .bind(
        generateId('ntf'),
        reservation.id,
        `${fullyPaid ? 'Booking Confirmed' : 'Payment Received'} — ${reservation.booking_reference}`,
        `${reservation.guest_name} paid ${formatNaira(verifiedData.amountPaid)} (${reservation.check_in_date} → ${reservation.check_out_date}).`
      ),
    db
      .prepare(
        `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, after_json)
         VALUES (?, 'webhook', ?, 'PAYMENT_VERIFIED_CONFIRMED', 'reservation', ?, ?, ?)`
      )
      .bind(
        generateId('aud'),
        source,
        reservation.id,
        `Verified via ${source} (${verifiedData.paymentChannel || 'GlobalPay'})`,
        JSON.stringify({
          merchantTxnRef: paymentRow.merchant_txn_ref,
          globalpayTxnRef: verifiedData.globalpayTxnRef,
          amountPaid: verifiedData.amountPaid,
        })
      ),
  ]);

  await enqueueNotificationAndEmail(env, {
    type: 'RESERVATION_CONFIRMED',
    reservationId: reservation.id,
    bookingReference: reservation.booking_reference,
  });

  return {
    found: true,
    alreadyConfirmed: false,
    status: 'successful',
    bookingReference: reservation.booking_reference,
  };
}

export async function getPaymentStatusForReservation(db, env, bookingReference) {
  const reservation = await getReservationByReference(db, bookingReference);
  if (!reservation) return null;

  // Rate-limited live fallback requery when guest polls return page before webhook arrives
  const mode = (env?.GLOBALPAY_MODE || 'mock').toLowerCase();
  if (
    mode === 'live' &&
    reservation.latestPayment &&
    (reservation.latestPayment.status === 'pending' || reservation.latestPayment.status === 'processing')
  ) {
    const ageRow = await db
      .prepare(
        `SELECT (strftime('%s', 'now') - strftime('%s', COALESCE(updated_at, created_at))) AS age_sec
         FROM dpb_payments WHERE id = ?`
      )
      .bind(reservation.latestPayment.id)
      .first();
    const ageSec = Number(ageRow?.age_sec ?? 999);
    // Requery immediately when status is still 'pending' or if >= 10s have elapsed since last check
    if (reservation.latestPayment.status === 'pending' || ageSec >= 10) {
      try {
        await verifyAndFinalizePayment(db, env, {
          merchantTxnRef: reservation.latestPayment.merchantTxnRef,
          globalpayTxnRef: reservation.latestPayment.globalpayTxnRef,
          source: 'status_poll_requery',
        });
      } catch (err) {
        console.warn('[Payment Poll Requery]', err.message);
      }
      const refreshed = await getReservationByReference(db, bookingReference);
      if (refreshed) return formatStatusPayload(refreshed, env);
    }
  }

  return formatStatusPayload(reservation, env);
}

function formatStatusPayload(reservation, env) {
  return {
    bookingReference: reservation.bookingReference,
    reservationStatus: reservation.status,
    paymentStatus: reservation.paymentStatus,
    guestName: reservation.guestName,
    checkInDate: reservation.checkInDate,
    checkOutDate: reservation.checkOutDate,
    nights: reservation.nights,
    totalRooms: reservation.totalRooms,
    totalAmount: reservation.totalAmount,
    formattedTotalAmount: reservation.formattedTotalAmount,
    currency: reservation.currency,
    holdExpiresAt: reservation.holdExpiresAt,
    rooms: reservation.rooms,
    latestPayment: reservation.latestPayment,
    globalpayMode: (env?.GLOBALPAY_MODE || 'mock').toLowerCase(),
  };
}

export async function reconcilePendingPayments(db, env) {
  if ((env?.GLOBALPAY_MODE || 'mock').toLowerCase() !== 'live') {
    return { checked: 0, confirmed: 0, mode: 'mock' };
  }

  const pendingRes = await db
    .prepare(
      `SELECT id, merchant_txn_ref, globalpay_txn_ref, created_at
       FROM dpb_payments
       WHERE status IN ('pending', 'processing')
         AND created_at >= datetime('now', '-24 hours')
       ORDER BY created_at DESC
       LIMIT 25`
    )
    .all();

  const rows = pendingRes.results || [];
  if (rows.length === 0) return { checked: 0, confirmed: 0, mode: 'live' };

  let confirmed = 0;

  // Try batch reconciliation download first when secretKey is configured, fallback to individual requeries
  if (env.GLOBALPAY_SECRET_KEY) {
    try {
      const endIso = new Date().toISOString();
      const startIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const txns = await downloadReconciliation(env, startIso, endIso);
      const byMerchantRef = new Map(
        txns.filter((t) => t.merchantTxnref).map((t) => [t.merchantTxnref, t])
      );

      for (const row of rows) {
        const match = byMerchantRef.get(row.merchant_txn_ref);
        if (match && normalizeGatewayStatus(match.paymentStatus) === 'successful') {
          const outcome = await verifyAndFinalizePayment(db, env, {
            merchantTxnRef: row.merchant_txn_ref,
            globalpayTxnRef: match.txnref || row.globalpay_txn_ref,
            source: 'cron_reconciliation',
          });
          if (outcome.status === 'successful' && !outcome.alreadyConfirmed) confirmed++;
        }
      }
      return { checked: rows.length, confirmed, mode: 'live-batch' };
    } catch (err) {
      console.warn('[Cron Reconciliation Batch Fallback]', err.message);
    }
  }

  for (const row of rows) {
    try {
      const outcome = await verifyAndFinalizePayment(db, env, {
        merchantTxnRef: row.merchant_txn_ref,
        globalpayTxnRef: row.globalpay_txn_ref,
        source: 'cron_requery',
      });
      if (outcome.status === 'successful' && !outcome.alreadyConfirmed) confirmed++;
    } catch (err) {
      console.warn('[Cron Requery Item Error]', row.merchant_txn_ref, err.message);
    }
  }

  return { checked: rows.length, confirmed, mode: 'live-requery' };
}
