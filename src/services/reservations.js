import { generateBookingReference, generateId } from '../utils/crypto.js';
import { calculateNights, formatNaira, isValidEmail, sanitizeText, todayInLagos } from '../utils/http.js';
import { getRoomAvailability } from './rooms.js';

function normalizeRequestedItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one room selection is required.');
  }

  const merged = new Map();
  for (const item of items) {
    const key = sanitizeText(item?.categorySlug || item?.roomCategory || item?.category || '', 64).toLowerCase();
    const quantity = Number(item?.quantity || 1);
    if (!key) throw new Error('Room category is required for each line item.');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      throw new Error('Room quantity must be a whole number between 1 and 20.');
    }
    merged.set(key, (merged.get(key) || 0) + quantity);
  }
  return Array.from(merged.entries()).map(([key, quantity]) => ({ key, quantity }));
}

export async function calculateQuote(db, items, checkIn, checkOut, options = {}) {
  const { excludeReservationId = null, allowPastCheckIn = false } = options;
  const nights = calculateNights(checkIn, checkOut);
  if (!nights) {
    throw new Error('Check-out date must be after check-in date (max 90 nights).');
  }
  if (!allowPastCheckIn && checkIn < todayInLagos()) {
    throw new Error('Check-in date cannot be in the past.');
  }

  const normalized = normalizeRequestedItems(items);
  const { rooms: availableRooms } = await getRoomAvailability(
    db,
    checkIn,
    checkOut,
    null,
    excludeReservationId,
    allowPastCheckIn
  );

  const lineItems = [];
  let totalAmount = 0;
  let totalRooms = 0;

  for (const req of normalized) {
    const match = availableRooms.find(
      (r) =>
        r.slug.toLowerCase() === req.key ||
        r.name.toLowerCase() === req.key ||
        r.name.toLowerCase().replace(/\s+room$/i, '') === req.key.replace(/\s+room$/i, '')
    );

    if (!match) {
      throw new Error(`Room category "${req.key}" is unavailable or does not exist.`);
    }
    if (match.availableCount < req.quantity) {
      throw new Error(
        `Only ${match.availableCount} ${match.name}(s) available for ${checkIn} to ${checkOut} (requested ${req.quantity}).`
      );
    }

    const subtotal = match.effectiveRate * req.quantity * nights;
    totalAmount += subtotal;
    totalRooms += req.quantity;

    lineItems.push({
      roomCategoryId: match.id,
      slug: match.slug,
      name: match.name,
      rateType: match.activeRateType,
      normalRate: match.normalRate,
      nightlyRate: match.effectiveRate,
      formattedNightlyRate: formatNaira(match.effectiveRate),
      quantity: req.quantity,
      nights,
      subtotal,
      formattedSubtotal: formatNaira(subtotal),
      availableCount: match.availableCount,
    });
  }

  return {
    checkIn,
    checkOut,
    nights,
    totalRooms,
    currency: 'NGN',
    totalAmount,
    formattedTotalAmount: formatNaira(totalAmount),
    items: lineItems,
  };
}

export async function createPendingReservation(db, env, input) {
  const guestName = sanitizeText(input.guestName, 120);
  const guestEmail = sanitizeText(input.guestEmail, 160).toLowerCase();
  const guestPhone = sanitizeText(input.guestPhone, 40);
  const specialRequests = sanitizeText(input.specialRequests || '', 500);
  const assignedRoomNumber = input.assignedRoomNumber ? sanitizeText(input.assignedRoomNumber, 40) : null;
  const numGuests = Math.max(1, Math.min(40, Number(input.numGuests || 1)));
  const source = input.source === 'front_desk' ? 'front_desk' : 'online';
  const sessionId = input.sessionId || null;
  const createdByStaffId = input.createdByStaffId || null;

  if (!guestName || guestName.length < 2) throw new Error('Guest full name is required.');
  if (!isValidEmail(guestEmail)) throw new Error('A valid guest email address is required.');
  if (!guestPhone || guestPhone.length < 7) throw new Error('A valid guest phone number is required.');

  const quote = await calculateQuote(db, input.items, input.checkIn, input.checkOut);
  const holdMinutes = Math.max(5, Number(env.PENDING_HOLD_MINUTES || 30));

  const reservationId = generateId('res');
  const bookingReference = generateBookingReference();
  const status = input.initialStatus === 'confirmed' && source === 'front_desk' ? 'confirmed' : 'pending_payment';
  const paymentStatus = input.initialPaymentStatus && source === 'front_desk' ? input.initialPaymentStatus : 'not_started';

  const insertReservationStmt = db
    .prepare(
      `INSERT INTO dpb_reservations (
         id, booking_reference, session_id, source, assigned_room_number,
         guest_name, guest_email, guest_phone, special_requests,
         check_in_date, check_out_date, nights, num_guests, total_rooms,
         currency, total_amount, status, payment_status, hold_expires_at, created_by_staff_id
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${
         status === 'pending_payment' ? `datetime('now', '+${holdMinutes} minutes')` : 'NULL'
       }, ?)`
    )
    .bind(
      reservationId,
      bookingReference,
      sessionId,
      source,
      assignedRoomNumber,
      guestName,
      guestEmail,
      guestPhone,
      specialRequests,
      quote.checkIn,
      quote.checkOut,
      quote.nights,
      numGuests,
      quote.totalRooms,
      quote.currency,
      quote.totalAmount,
      status,
      paymentStatus,
      createdByStaffId
    );

  // Atomic capacity-guarded inserts enforcing BOTH shared parent pool and optional child allocation_cap
  const roomInsertStmts = quote.items.map((item) =>
    db
      .prepare(
        `INSERT INTO dpb_reservation_rooms (
           id, reservation_id, room_category_id, room_name_snapshot,
           rate_type_snapshot, nightly_rate_snapshot, quantity, nights, subtotal
         )
         SELECT ?, ?, rc.id, ?, ?, ?, ?, ?, ?
         FROM dpb_room_categories rc
         LEFT JOIN dpb_room_categories parent ON parent.id = rc.parent_category_id
         WHERE rc.id = ?
           AND rc.is_active = 1
           AND (
             COALESCE(parent.total_inventory, rc.total_inventory) - COALESCE((
               SELECT SUM(rr.quantity)
               FROM dpb_reservation_rooms rr
               JOIN dpb_reservations r ON r.id = rr.reservation_id
               JOIN dpb_room_categories pool_rc ON pool_rc.id = rr.room_category_id
               WHERE (
                   pool_rc.id = COALESCE(rc.parent_category_id, rc.id)
                   OR pool_rc.parent_category_id = COALESCE(rc.parent_category_id, rc.id)
                 )
                 AND (
                   r.status IN ('confirmed', 'modified', 'manual_review')
                   OR (r.status = 'pending_payment' AND (r.hold_expires_at IS NULL OR r.hold_expires_at > datetime('now')))
                 )
                 AND r.check_in_date < ?
                 AND r.check_out_date > ?
             ), 0)
           ) >= ?
           AND (
             rc.parent_category_id IS NULL
             OR rc.allocation_cap IS NULL
             OR (
               rc.allocation_cap - COALESCE((
                 SELECT SUM(rr.quantity)
                 FROM dpb_reservation_rooms rr
                 JOIN dpb_reservations r ON r.id = rr.reservation_id
                 WHERE rr.room_category_id = rc.id
                   AND (
                     r.status IN ('confirmed', 'modified', 'manual_review')
                     OR (r.status = 'pending_payment' AND (r.hold_expires_at IS NULL OR r.hold_expires_at > datetime('now')))
                   )
                   AND r.check_in_date < ?
                   AND r.check_out_date > ?
               ), 0)
             ) >= ?
           )`
      )
      .bind(
        generateId('rrm'),
        reservationId,
        item.name,
        item.rateType,
        item.nightlyRate,
        item.quantity,
        item.nights,
        item.subtotal,
        item.roomCategoryId,
        quote.checkOut,
        quote.checkIn,
        item.quantity,
        quote.checkOut,
        quote.checkIn,
        item.quantity
      )
  );

  const batchResults = await db.batch([insertReservationStmt, ...roomInsertStmts]);

  const roomResults = batchResults.slice(1);
  const allInserted = roomResults.every((r) => (r.meta?.changes || 0) === 1);
  if (!allInserted) {
    await db.prepare('DELETE FROM dpb_reservations WHERE id = ?').bind(reservationId).run();
    const err = new Error('Selected room inventory was just reserved by another guest. Please re-check availability.');
    err.statusCode = 409;
    throw err;
  }

  if (sessionId) {
    await db
      .prepare(
        `UPDATE dpb_chat_sessions
         SET reservation_id = ?, booking_stage = 'awaiting_payment', last_activity_at = datetime('now')
         WHERE id = ?`
      )
      .bind(reservationId, sessionId)
      .run();
  }

  await db
    .prepare(
      `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, after_json)
       VALUES (?, ?, ?, 'RESERVATION_CREATED', 'reservation', ?, ?, ?)`
    )
    .bind(
      generateId('aud'),
      source === 'front_desk' ? 'staff' : 'system',
      createdByStaffId || sessionId || 'guest',
      reservationId,
      source === 'front_desk' ? 'Front desk manual reservation' : 'Guest reservation initiated',
      JSON.stringify({ bookingReference, totalAmount: quote.totalAmount, status, source })
    )
    .run();

  return getReservationByReference(db, bookingReference);
}

export async function getReservationByReference(db, reference) {
  const ref = sanitizeText(reference, 32).toUpperCase();
  if (!ref) return null;

  const row = await db
    .prepare('SELECT * FROM dpb_reservations WHERE booking_reference = ?')
    .bind(ref)
    .first();
  if (!row) return null;

  const roomsRes = await db
    .prepare(
      `SELECT rr.*, rc.slug AS category_slug
       FROM dpb_reservation_rooms rr
       LEFT JOIN dpb_room_categories rc ON rc.id = rr.room_category_id
       WHERE rr.reservation_id = ?`
    )
    .bind(row.id)
    .all();

  const paymentRow = await db
    .prepare(
      `SELECT id, merchant_txn_ref, globalpay_txn_ref, checkout_url, expected_amount, amount_paid, currency, status, payment_channel, verified_at, created_at
       FROM dpb_payments
       WHERE reservation_id = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .bind(row.id)
    .first();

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
    .bind(row.id)
    .first();

  const totalAmount = Number(row.total_amount);
  const amountPaid = Math.min(totalAmount, Math.max(0, Number(paidSumRow?.total_paid || 0)));
  const balanceRemaining = Math.max(0, totalAmount - amountPaid);

  return {
    id: row.id,
    bookingReference: row.booking_reference,
    sessionId: row.session_id,
    source: row.source,
    assignedRoomNumber: row.assigned_room_number,
    guestName: row.guest_name,
    guestEmail: row.guest_email,
    guestPhone: row.guest_phone,
    specialRequests: row.special_requests,
    checkInDate: row.check_in_date,
    checkOutDate: row.check_out_date,
    nights: Number(row.nights),
    numGuests: Number(row.num_guests),
    totalRooms: Number(row.total_rooms),
    currency: row.currency,
    totalAmount,
    formattedTotalAmount: formatNaira(totalAmount),
    amountPaid,
    formattedAmountPaid: formatNaira(amountPaid),
    balanceRemaining,
    formattedBalanceRemaining: formatNaira(balanceRemaining),
    status: row.status,
    paymentStatus: row.payment_status,
    holdExpiresAt: row.hold_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rooms: (roomsRes.results || []).map((r) => ({
      id: r.id,
      roomCategoryId: r.room_category_id,
      categorySlug: r.category_slug,
      name: r.room_name_snapshot,
      rateType: r.rate_type_snapshot,
      nightlyRate: Number(r.nightly_rate_snapshot),
      formattedNightlyRate: formatNaira(r.nightly_rate_snapshot),
      quantity: Number(r.quantity),
      nights: Number(r.nights),
      subtotal: Number(r.subtotal),
      formattedSubtotal: formatNaira(r.subtotal),
    })),
    latestPayment: paymentRow
      ? {
          id: paymentRow.id,
          merchantTxnRef: paymentRow.merchant_txn_ref,
          globalpayTxnRef: paymentRow.globalpay_txn_ref,
          checkoutUrl: paymentRow.checkout_url,
          expectedAmount: Number(paymentRow.expected_amount),
          amountPaid: paymentRow.amount_paid != null ? Number(paymentRow.amount_paid) : null,
          currency: paymentRow.currency,
          status: paymentRow.status,
          paymentChannel: paymentRow.payment_channel,
          verifiedAt: paymentRow.verified_at,
          createdAt: paymentRow.created_at,
        }
      : null,
  };
}

export function verifyGuestAccess(reservation, verification) {
  const input = sanitizeText(String(verification || ''), 160).toLowerCase();
  if (!input || !reservation) return false;
  const email = String(reservation.guestEmail || '').trim().toLowerCase();
  if (email && email !== 'walkin@depalmshotel.com' && input === email) return true;
  const parts = String(reservation.guestName || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const surname = parts[parts.length - 1] || '';
  if (surname && surname.length >= 2 && input === surname) return true;
  return false;
}

export async function modifyReservation(
  db,
  env,
  reference,
  input = {},
  actor = { type: 'system', id: 'guest', reason: 'Reservation updated' }
) {
  const existing = await getReservationByReference(db, reference);
  if (!existing) {
    const err = new Error(`Reservation ${reference} not found.`);
    err.statusCode = 404;
    throw err;
  }
  if (existing.status === 'cancelled' || existing.status === 'expired') {
    throw new Error(`Reservation ${existing.bookingReference} is ${existing.status} and cannot be edited.`);
  }

  const nextName =
    input.guestName !== undefined ? sanitizeText(input.guestName, 120) : existing.guestName;
  const rawEmail =
    input.guestEmail !== undefined ? sanitizeText(input.guestEmail, 160).toLowerCase() : existing.guestEmail;
  const nextEmail = rawEmail || existing.guestEmail;
  const nextPhone =
    input.guestPhone !== undefined ? sanitizeText(input.guestPhone, 40) : existing.guestPhone;
  const nextSpecialRequests =
    input.specialRequests !== undefined
      ? sanitizeText(input.specialRequests || '', 500)
      : existing.specialRequests || '';
  const nextAssignedRoomNumber =
    input.assignedRoomNumber !== undefined
      ? sanitizeText(input.assignedRoomNumber || '', 40) || null
      : existing.assignedRoomNumber;
  const nextCheckIn = input.checkIn ? sanitizeText(input.checkIn, 20) : existing.checkInDate;
  const nextCheckOut = input.checkOut ? sanitizeText(input.checkOut, 20) : existing.checkOutDate;
  const nextNumGuests =
    input.numGuests != null
      ? Math.max(1, Math.min(40, Number(input.numGuests || 1)))
      : existing.numGuests;

  if (!nextName || nextName.length < 2) throw new Error('Guest full name is required.');
  if (!isValidEmail(nextEmail)) throw new Error('A valid guest email address is required.');
  if (!nextPhone || nextPhone.length < 7) throw new Error('A valid guest phone number is required.');

  const nextItems =
    Array.isArray(input.items) && input.items.length > 0
      ? input.items
      : existing.rooms.map((r) => ({
          categorySlug: r.categorySlug || r.name,
          quantity: r.quantity,
        }));

  const quote = await calculateQuote(db, nextItems, nextCheckIn, nextCheckOut, {
    excludeReservationId: existing.id,
    allowPastCheckIn: actor.type === 'staff',
  });

  const alreadyPaid = Number(existing.amountPaid || 0);
  const newTotal = quote.totalAmount;
  const balanceRemaining = Math.max(0, newTotal - alreadyPaid);

  if (actor?.type !== 'staff' && alreadyPaid > 0 && newTotal < alreadyPaid) {
    const err = new Error(
      'Downgrading or reducing an already-paid reservation must be handled by our Front Desk team so they can assist with any rate difference or credit. Please call +234 915 311 1592 or contact Front Desk on WhatsApp.'
    );
    err.statusCode = 400;
    throw err;
  }

  let nextStatus = existing.status;
  let nextPaymentStatus = existing.paymentStatus;
  if (balanceRemaining > 0) {
    nextStatus = existing.status === 'pending_payment' ? 'pending_payment' : 'modified';
    nextPaymentStatus =
      alreadyPaid > 0
        ? 'processing'
        : existing.paymentStatus === 'pending'
          ? 'pending'
          : 'not_started';
  } else if (alreadyPaid > 0) {
    nextStatus = 'confirmed';
    nextPaymentStatus = 'successful';
  }

  const beforeSnapshot = {
    guestName: existing.guestName,
    guestEmail: existing.guestEmail,
    guestPhone: existing.guestPhone,
    checkInDate: existing.checkInDate,
    checkOutDate: existing.checkOutDate,
    totalRooms: existing.totalRooms,
    totalAmount: existing.totalAmount,
    status: existing.status,
    paymentStatus: existing.paymentStatus,
    rooms: existing.rooms.map((r) => ({ categorySlug: r.categorySlug, quantity: r.quantity })),
  };

  const afterSnapshot = {
    guestName: nextName,
    guestEmail: nextEmail,
    guestPhone: nextPhone,
    checkInDate: quote.checkIn,
    checkOutDate: quote.checkOut,
    totalRooms: quote.totalRooms,
    previousTotal: existing.totalAmount,
    newTotal,
    amountPaid: alreadyPaid,
    balanceRemaining,
    status: nextStatus,
    paymentStatus: nextPaymentStatus,
    rooms: quote.items.map((i) => ({ categorySlug: i.slug, quantity: i.quantity })),
  };

  const deleteRoomsStmt = db
    .prepare('DELETE FROM dpb_reservation_rooms WHERE reservation_id = ?')
    .bind(existing.id);

  const insertRoomStmts = quote.items.map((item) =>
    db
      .prepare(
        `INSERT INTO dpb_reservation_rooms (
           id, reservation_id, room_category_id, room_name_snapshot,
           rate_type_snapshot, nightly_rate_snapshot, quantity, nights, subtotal
         )
         SELECT ?, ?, rc.id, ?, ?, ?, ?, ?, ?
         FROM dpb_room_categories rc
         LEFT JOIN dpb_room_categories parent ON parent.id = rc.parent_category_id
         WHERE rc.id = ?
           AND rc.is_active = 1
           AND (
             COALESCE(parent.total_inventory, rc.total_inventory) - COALESCE((
               SELECT SUM(rr.quantity)
               FROM dpb_reservation_rooms rr
               JOIN dpb_reservations r ON r.id = rr.reservation_id
               JOIN dpb_room_categories pool_rc ON pool_rc.id = rr.room_category_id
               WHERE (
                   pool_rc.id = COALESCE(rc.parent_category_id, rc.id)
                   OR pool_rc.parent_category_id = COALESCE(rc.parent_category_id, rc.id)
                 )
                 AND (
                   r.status IN ('confirmed', 'modified', 'manual_review')
                   OR (r.status = 'pending_payment' AND (r.hold_expires_at IS NULL OR r.hold_expires_at > datetime('now')))
                 )
                 AND r.check_in_date < ?
                 AND r.check_out_date > ?
                 AND r.id != ?
             ), 0)
           ) >= ?
           AND (
             rc.parent_category_id IS NULL
             OR rc.allocation_cap IS NULL
             OR (
               rc.allocation_cap - COALESCE((
                 SELECT SUM(rr.quantity)
                 FROM dpb_reservation_rooms rr
                 JOIN dpb_reservations r ON r.id = rr.reservation_id
                 WHERE rr.room_category_id = rc.id
                   AND (
                     r.status IN ('confirmed', 'modified', 'manual_review')
                     OR (r.status = 'pending_payment' AND (r.hold_expires_at IS NULL OR r.hold_expires_at > datetime('now')))
                   )
                   AND r.check_in_date < ?
                   AND r.check_out_date > ?
                   AND r.id != ?
               ), 0)
             ) >= ?
           )`
      )
      .bind(
        generateId('rrm'),
        existing.id,
        item.name,
        item.rateType,
        item.nightlyRate,
        item.quantity,
        item.nights,
        item.subtotal,
        item.roomCategoryId,
        quote.checkOut,
        quote.checkIn,
        existing.id,
        item.quantity,
        quote.checkOut,
        quote.checkIn,
        existing.id,
        item.quantity
      )
  );

  const updateResStmt = db
    .prepare(
      `UPDATE dpb_reservations
       SET guest_name = ?,
           guest_email = ?,
           guest_phone = ?,
           special_requests = ?,
           assigned_room_number = ?,
           check_in_date = ?,
           check_out_date = ?,
           nights = ?,
           num_guests = ?,
           total_rooms = ?,
           total_amount = ?,
           status = ?,
           payment_status = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      nextName,
      nextEmail,
      nextPhone,
      nextSpecialRequests,
      nextAssignedRoomNumber,
      quote.checkIn,
      quote.checkOut,
      quote.nights,
      nextNumGuests,
      quote.totalRooms,
      newTotal,
      nextStatus,
      nextPaymentStatus,
      existing.id
    );

  const auditStmt = db
    .prepare(
      `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, before_json, after_json)
       VALUES (?, ?, ?, 'RESERVATION_MODIFIED', 'reservation', ?, ?, ?, ?)`
    )
    .bind(
      generateId('aud'),
      actor.type || 'system',
      actor.id || 'guest',
      existing.id,
      sanitizeText(actor.reason || 'Reservation updated', 250),
      JSON.stringify(beforeSnapshot),
      JSON.stringify(afterSnapshot)
    );

  const batchResults = await db.batch([deleteRoomsStmt, ...insertRoomStmts, updateResStmt, auditStmt]);
  const insertResults = batchResults.slice(1, 1 + insertRoomStmts.length);
  const allInserted = insertResults.every((r) => (r.meta?.changes || 0) === 1);

  if (!allInserted) {
    // Restore original room items & reservation state if concurrent booking grabbed inventory
    const restoreRoomStmts = existing.rooms.map((r) =>
      db
        .prepare(
          `INSERT INTO dpb_reservation_rooms (
             id, reservation_id, room_category_id, room_name_snapshot,
             rate_type_snapshot, nightly_rate_snapshot, quantity, nights, subtotal
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateId('rrm'),
          existing.id,
          r.roomCategoryId,
          r.name,
          r.rateType,
          r.nightlyRate,
          r.quantity,
          r.nights,
          r.subtotal
        )
    );
    const revertStmt = db
      .prepare(
        `UPDATE dpb_reservations
         SET guest_name = ?, guest_email = ?, guest_phone = ?, special_requests = ?,
             assigned_room_number = ?, check_in_date = ?, check_out_date = ?,
             nights = ?, num_guests = ?, total_rooms = ?, total_amount = ?,
             status = ?, payment_status = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        existing.guestName,
        existing.guestEmail,
        existing.guestPhone,
        existing.specialRequests || '',
        existing.assignedRoomNumber,
        existing.checkInDate,
        existing.checkOutDate,
        existing.nights,
        existing.numGuests,
        existing.totalRooms,
        existing.totalAmount,
        existing.status,
        existing.paymentStatus,
        existing.id
      );
    await db.batch([
      db.prepare('DELETE FROM dpb_reservation_rooms WHERE reservation_id = ?').bind(existing.id),
      ...restoreRoomStmts,
      revertStmt,
    ]);
    const err = new Error('Selected room inventory is unavailable for those updated dates/quantities. Please check availability.');
    err.statusCode = 409;
    throw err;
  }

  const updated = await getReservationByReference(db, existing.bookingReference);
  return {
    reservation: updated,
    previousTotal: existing.totalAmount,
    newTotal: updated.totalAmount,
    amountPaid: updated.amountPaid,
    balanceRemaining: updated.balanceRemaining,
  };
}

export async function cancelReservation(db, reference, actor = { type: 'system', id: 'guest', reason: 'Cancelled by guest' }) {
  const existing = await getReservationByReference(db, reference);
  if (!existing) return null;

  if (existing.status === 'cancelled') return existing;
  if (existing.status === 'expired') {
    throw new Error('Reservation has already expired.');
  }

  await db
    .prepare(
      `UPDATE dpb_reservations
       SET status = 'cancelled', updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(existing.id)
    .run();

  await db
    .prepare(
      `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, before_json, after_json)
       VALUES (?, ?, ?, 'RESERVATION_CANCELLED', 'reservation', ?, ?, ?, ?)`
    )
    .bind(
      generateId('aud'),
      actor.type || 'system',
      actor.id || 'guest',
      existing.id,
      actor.reason || 'Cancelled',
      JSON.stringify({ status: existing.status }),
      JSON.stringify({ status: 'cancelled' })
    )
    .run();

  return getReservationByReference(db, existing.bookingReference);
}

export async function expirePendingReservations(db) {
  const res = await db
    .prepare(
      `UPDATE dpb_reservations
       SET status = 'expired', updated_at = datetime('now')
       WHERE status = 'pending_payment'
         AND hold_expires_at IS NOT NULL
         AND hold_expires_at <= datetime('now')`
    )
    .run();
  return res.meta?.changes || 0;
}
