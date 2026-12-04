import {
  generateId,
  hashPassword,
  randomTokenHex,
  sha256Hex,
  verifyPassword,
} from '../utils/crypto.js';
import {
  buildCookie,
  errorJson,
  formatNaira,
  isValidEmail,
  json,
  parseCookies,
  readJsonBody,
  sanitizeText,
  todayInLagos,
} from '../utils/http.js';
import { invalidateRoomsCache, listRoomsWithPrices } from '../services/rooms.js';
import {
  cancelReservation,
  createPendingReservation,
  getReservationByReference,
  modifyReservation,
} from '../services/reservations.js';
import { sendReservationEmail, sendStaffPasswordResetEmail } from '../services/email.js';

const ADMIN_COOKIE_NAME = 'dp_admin_session';
const ADMIN_SESSION_HOURS = 12;

function extractAdminToken(request) {
  const auth = request.headers.get('authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[ADMIN_COOKIE_NAME] || null;
}

async function getAuthenticatedStaff(request, db) {
  const token = extractAdminToken(request);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.id AS staff_session_id, u.id, u.email, u.name, u.role, u.is_active
       FROM dpb_staff_sessions s
       JOIN dpb_staff_users u ON u.id = s.staff_user_id
       WHERE s.token_hash = ?
         AND s.expires_at > datetime('now')
         AND u.is_active = 1`
    )
    .bind(tokenHash)
    .first();

  if (!row) return null;
  return {
    sessionId: row.staff_session_id,
    user: {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
    },
  };
}

async function createStaffSessionCookie(db, staffUserId, requestUrl) {
  const sessionId = generateId('stfsess');
  const rawToken = randomTokenHex(32);
  const tokenHash = await sha256Hex(rawToken);

  await db
    .prepare(
      `INSERT INTO dpb_staff_sessions (id, staff_user_id, token_hash, expires_at)
       VALUES (?, ?, ?, datetime('now', '+${ADMIN_SESSION_HOURS} hours'))`
    )
    .bind(sessionId, staffUserId, tokenHash)
    .run();

  return buildCookie(ADMIN_COOKIE_NAME, rawToken, requestUrl, {
    maxAge: ADMIN_SESSION_HOURS * 3600,
    httpOnly: true,
    sameSite: 'Strict',
    path: '/',
  });
}

export async function handleAdminRoute(request, env, pathname) {
  if (!pathname.startsWith('/api/admin')) return null;
  if (!env.DB) return errorJson('Database binding is not configured.', 503, 'DB_UNAVAILABLE');
  const db = env.DB;

  /* ─── 1. Staff Authentication & First-Time Bootstrap ─────── */

  if (pathname === '/api/admin/auth/me' && request.method === 'GET') {
    const countRow = await db.prepare('SELECT COUNT(*) AS cnt FROM dpb_staff_users').first();
    const needsBootstrap = Number(countRow?.cnt || 0) === 0;
    const auth = await getAuthenticatedStaff(request, db);
    return json({
      authenticated: Boolean(auth),
      user: auth?.user || null,
      needsBootstrap,
    });
  }

  if (pathname === '/api/admin/auth/bootstrap' && request.method === 'POST') {
    const countRow = await db.prepare('SELECT COUNT(*) AS cnt FROM dpb_staff_users').first();
    if (Number(countRow?.cnt || 0) > 0) {
      return errorJson('Initial admin account already exists. Please log in.', 403, 'BOOTSTRAP_LOCKED');
    }

    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const name = sanitizeText(body.name, 100);
    const email = sanitizeText(body.email, 160).toLowerCase();
    const password = String(body.password || '');

    if (!name || name.length < 2) return errorJson('Staff full name is required.', 400);
    if (!isValidEmail(email)) return errorJson('Valid email address is required.', 400);
    if (password.length < 8) return errorJson('Password must be at least 8 characters.', 400);

    const userId = generateId('stf');
    const passwordHash = await hashPassword(password);

    await db
      .prepare(
        `INSERT INTO dpb_staff_users (id, email, name, role, password_hash, is_active)
         VALUES (?, ?, ?, 'admin', ?, 1)`
      )
      .bind(userId, email, name, passwordHash)
      .run();

    const cookie = await createStaffSessionCookie(db, userId, request.url);
    return json(
      { user: { id: userId, email, name, role: 'admin' } },
      201,
      { 'Set-Cookie': cookie }
    );
  }

  if (pathname === '/api/admin/auth/login' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const email = sanitizeText(body.email, 160).toLowerCase();
    const password = String(body.password || '');
    if (!email || !password) return errorJson('Email and password are required.', 400);

    const userRow = await db
      .prepare('SELECT id, email, name, role, password_hash, is_active FROM dpb_staff_users WHERE email = ?')
      .bind(email)
      .first();

    if (!userRow || !userRow.is_active) {
      return errorJson('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
    }

    const ok = await verifyPassword(password, userRow.password_hash);
    if (!ok) {
      return errorJson('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
    }

    const cookie = await createStaffSessionCookie(db, userRow.id, request.url);
    return json(
      {
        user: {
          id: userRow.id,
          email: userRow.email,
          name: userRow.name,
          role: userRow.role,
        },
      },
      200,
      { 'Set-Cookie': cookie }
    );
  }

  if (pathname === '/api/admin/auth/logout' && request.method === 'POST') {
    const auth = await getAuthenticatedStaff(request, db);
    if (auth?.sessionId) {
      await db.prepare('DELETE FROM dpb_staff_sessions WHERE id = ?').bind(auth.sessionId).run();
    }
    return json(
      { ok: true },
      200,
      {
        'Set-Cookie': buildCookie(ADMIN_COOKIE_NAME, '', request.url, {
          maxAge: 0,
          httpOnly: true,
          sameSite: 'Strict',
          path: '/',
        }),
      }
    );
  }

  if (pathname === '/api/admin/auth/forgot-password' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const email = sanitizeText(body.email, 160).toLowerCase();
    if (!isValidEmail(email)) {
      return errorJson('Valid email address is required.', 400);
    }

    const genericMsg =
      'If an active staff account matches that email, a password reset link and code has been sent.';

    const userRow = await db
      .prepare('SELECT id, email, name, is_active FROM dpb_staff_users WHERE email = ?')
      .bind(email)
      .first();

    if (userRow && Number(userRow.is_active) === 1) {
      const rawToken = randomTokenHex(24);
      const tokenHash = await sha256Hex(rawToken);
      const resetId = generateId('pwreset');
      const auditId = generateId('aud');

      await db.batch([
        db
          .prepare('DELETE FROM dpb_staff_password_resets WHERE staff_user_id = ? AND used_at IS NULL')
          .bind(userRow.id),
        db
          .prepare(
            `INSERT INTO dpb_staff_password_resets (id, staff_user_id, token_hash, expires_at)
             VALUES (?, ?, ?, datetime('now', '+15 minutes'))`
          )
          .bind(resetId, userRow.id, tokenHash),
        db
          .prepare(
            `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason)
             VALUES (?, 'staff', ?, 'STAFF_PASSWORD_RESET_REQUESTED', 'staff_user', ?, ?)`
          )
          .bind(auditId, userRow.id, userRow.id, 'Self-service password reset requested'),
      ]);

      const origin = new URL(request.url).origin;
      const resetUrl = `${origin}/frontdesk/?reset=${encodeURIComponent(rawToken)}`;
      try {
        await sendStaffPasswordResetEmail(env, {
          email: userRow.email,
          name: userRow.name,
          resetUrl,
          resetToken: rawToken,
        });
      } catch (err) {
        console.error('[Staff Forgot Password Email]', err.message);
      }
    }

    return json({ ok: true, message: genericMsg });
  }

  if (pathname === '/api/admin/auth/reset-password' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const token = sanitizeText(body.token, 200);
    const newPassword = String(body.newPassword || '');
    if (!token) {
      return errorJson('Reset code or link token is required.', 400);
    }
    if (newPassword.length < 8) {
      return errorJson('New password must be at least 8 characters.', 400);
    }

    const tokenHash = await sha256Hex(token);
    const resetRow = await db
      .prepare(
        `SELECT r.id AS reset_id, r.staff_user_id, u.email, u.is_active
         FROM dpb_staff_password_resets r
         JOIN dpb_staff_users u ON u.id = r.staff_user_id
         WHERE r.token_hash = ?
           AND r.used_at IS NULL
           AND r.expires_at > datetime('now')
           AND u.is_active = 1`
      )
      .bind(tokenHash)
      .first();

    if (!resetRow) {
      return errorJson('Reset link or code is invalid or has expired.', 400, 'INVALID_OR_EXPIRED_TOKEN');
    }

    const passwordHash = await hashPassword(newPassword);
    await db.batch([
      db
        .prepare('UPDATE dpb_staff_users SET password_hash = ? WHERE id = ?')
        .bind(passwordHash, resetRow.staff_user_id),
      db
        .prepare("UPDATE dpb_staff_password_resets SET used_at = datetime('now') WHERE id = ?")
        .bind(resetRow.reset_id),
      db
        .prepare('DELETE FROM dpb_staff_sessions WHERE staff_user_id = ?')
        .bind(resetRow.staff_user_id),
      db
        .prepare(
          `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason)
           VALUES (?, 'staff', ?, 'STAFF_PASSWORD_RESET', 'staff_user', ?, ?)`
        )
        .bind(generateId('aud'), resetRow.staff_user_id, resetRow.staff_user_id, 'Password reset completed via email token'),
    ]);

    return json({
      ok: true,
      message: 'Password updated successfully. You can now sign in with your new password.',
    });
  }

  /* ─── Auth Guard for All Protected Admin Endpoints ──────── */
  const auth = await getAuthenticatedStaff(request, db);
  if (!auth) {
    return errorJson('Staff authentication required.', 401, 'UNAUTHORIZED');
  }
  const staff = auth.user;

  /* ─── 2. Staff Management (Admin Role) ──────────────────── */

  if (pathname === '/api/admin/staff' && request.method === 'GET') {
    if (staff.role !== 'admin') return errorJson('Admin role required.', 403, 'FORBIDDEN');
    const res = await db
      .prepare('SELECT id, email, name, role, is_active, created_at FROM dpb_staff_users ORDER BY created_at ASC')
      .all();
    return json({ staff: res.results || [] });
  }

  if (pathname === '/api/admin/staff' && request.method === 'POST') {
    if (staff.role !== 'admin') return errorJson('Admin role required.', 403, 'FORBIDDEN');
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);
    const name = sanitizeText(body.name, 100);
    const email = sanitizeText(body.email, 160).toLowerCase();
    const role = body.role === 'admin' ? 'admin' : 'front_desk';
    const password = String(body.password || '');

    if (!name || !isValidEmail(email) || password.length < 8) {
      return errorJson('Valid name, email, and password (8+ chars) are required.', 400);
    }

    const id = generateId('stf');
    const hash = await hashPassword(password);
    try {
      await db
        .prepare(
          `INSERT INTO dpb_staff_users (id, email, name, role, password_hash, is_active)
           VALUES (?, ?, ?, ?, ?, 1)`
        )
        .bind(id, email, name, role, hash)
        .run();
      return json({ staff: { id, email, name, role, isActive: true } }, 201);
    } catch {
      return errorJson('A staff account with that email already exists.', 409);
    }
  }

  const staffMatch = pathname.match(/^\/api\/admin\/staff\/([A-Za-z0-9_-]+)$/);
  if (staffMatch && request.method === 'PATCH') {
    if (staff.role !== 'admin') return errorJson('Admin role required.', 403, 'FORBIDDEN');

    const targetId = staffMatch[1];
    const target = await db
      .prepare('SELECT id, email, name, role, is_active FROM dpb_staff_users WHERE id = ?')
      .bind(targetId)
      .first();

    if (!target) {
      return errorJson('Staff account not found.', 404, 'NOT_FOUND');
    }

    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const hasPassword = body.newPassword !== undefined && body.newPassword !== null && String(body.newPassword) !== '';
    const hasIsActive = typeof body.isActive === 'boolean';

    if (!hasPassword && !hasIsActive) {
      return errorJson('No valid staff update fields provided.', 400);
    }

    const statements = [];
    let nextIsActive = Boolean(target.is_active);
    let clearSessions = false;

    if (hasPassword) {
      const newPassword = String(body.newPassword);
      if (newPassword.length < 8) {
        return errorJson('Password must be at least 8 characters.', 400);
      }
      const nextHash = await hashPassword(newPassword);
      statements.push(
        db
          .prepare('UPDATE dpb_staff_users SET password_hash = ? WHERE id = ?')
          .bind(nextHash, target.id)
      );
      clearSessions = true;
      statements.push(
        db
          .prepare(
            `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason)
             VALUES (?, 'staff', ?, 'STAFF_PASSWORD_RESET_BY_ADMIN', 'staff_user', ?, ?)`
          )
          .bind(generateId('aud'), staff.id, target.id, `${staff.name} reset password for ${target.email}`)
      );
    }

    if (hasIsActive) {
      if (target.id === staff.id && !body.isActive) {
        return errorJson('You cannot disable your own active admin account.', 400, 'CANNOT_DISABLE_SELF');
      }
      nextIsActive = Boolean(body.isActive);
      const nextActiveInt = nextIsActive ? 1 : 0;
      statements.push(
        db
          .prepare('UPDATE dpb_staff_users SET is_active = ? WHERE id = ?')
          .bind(nextActiveInt, target.id)
      );
      if (!nextIsActive) {
        clearSessions = true;
      }
      statements.push(
        db
          .prepare(
            `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, before_json, after_json)
             VALUES (?, 'staff', ?, 'STAFF_STATUS_UPDATED', 'staff_user', ?, ?, ?, ?)`
          )
          .bind(
            generateId('aud'),
            staff.id,
            target.id,
            `${staff.name} ${nextIsActive ? 'enabled' : 'disabled'} ${target.email}`,
            JSON.stringify({ isActive: Boolean(target.is_active) }),
            JSON.stringify({ isActive: nextIsActive })
          )
      );
    }

    if (clearSessions) {
      statements.push(
        db.prepare('DELETE FROM dpb_staff_sessions WHERE staff_user_id = ?').bind(target.id)
      );
    }

    await db.batch(statements);

    return json({
      staff: {
        id: target.id,
        email: target.email,
        name: target.name,
        role: target.role,
        isActive: nextIsActive,
      },
    });
  }

  /* ─── 3. Dashboard Summary ──────────────────────────────── */

  if (pathname === '/api/admin/dashboard' && request.method === 'GET') {
    const today = todayInLagos();
    const [countsRow, arrivalsRow, departuresRow, unreadRow] = await Promise.all([
      db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed,
             SUM(CASE WHEN status = 'pending_payment' THEN 1 ELSE 0 END) AS pending_payment,
             SUM(CASE WHEN status = 'manual_review' THEN 1 ELSE 0 END) AS manual_review
           FROM dpb_reservations`
        )
        .first(),
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM dpb_reservations
           WHERE check_in_date = ? AND status IN ('confirmed', 'modified')`
        )
        .bind(today)
        .first(),
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM dpb_reservations
           WHERE check_out_date = ? AND status IN ('confirmed', 'modified')`
        )
        .bind(today)
        .first(),
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM dpb_notification_logs WHERE is_read = 0`)
        .first(),
    ]);

    return json({
      today,
      metrics: {
        totalReservations: Number(countsRow?.total || 0),
        confirmedReservations: Number(countsRow?.confirmed || 0),
        pendingPayments: Number(countsRow?.pending_payment || 0),
        manualReview: Number(countsRow?.manual_review || 0),
        todayArrivals: Number(arrivalsRow?.cnt || 0),
        todayDepartures: Number(departuresRow?.cnt || 0),
        unreadNotifications: Number(unreadRow?.cnt || 0),
      },
    });
  }

  /* ─── 4. Reservations List & Manual Reservation Creation ──── */

  if (pathname === '/api/admin/reservations' && request.method === 'GET') {
    const url = new URL(request.url);
    const search = sanitizeText(url.searchParams.get('search') || '', 100).toLowerCase();
    const status = sanitizeText(url.searchParams.get('status') || '', 32);
    const source = sanitizeText(url.searchParams.get('source') || '', 32);
    const dateFrom = sanitizeText(url.searchParams.get('dateFrom') || '', 20);
    const dateTo = sanitizeText(url.searchParams.get('dateTo') || '', 20);

    const conditions = [];
    const params = [];

    if (search) {
      const like = `%${search}%`;
      conditions.push(
        `(LOWER(r.booking_reference) LIKE ? OR LOWER(r.guest_name) LIKE ? OR LOWER(r.guest_email) LIKE ? OR LOWER(r.guest_phone) LIKE ? OR LOWER(COALESCE(r.assigned_room_number, '')) LIKE ?)`
      );
      params.push(like, like, like, like, like);
    }
    if (status && status !== 'all') {
      conditions.push('r.status = ?');
      params.push(status);
    }
    if (source && source !== 'all') {
      conditions.push('r.source = ?');
      params.push(source);
    }
    if (dateFrom) {
      conditions.push('r.check_out_date >= ?');
      params.push(dateFrom);
    }
    if (dateTo) {
      conditions.push('r.check_in_date <= ?');
      params.push(dateTo);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const rowsRes = await db
      .prepare(
        `SELECT
           r.*,
           (
             SELECT GROUP_CONCAT(rr.quantity || '× ' || rr.room_name_snapshot, ', ')
             FROM dpb_reservation_rooms rr
             WHERE rr.reservation_id = r.id
           ) AS room_summary,
           COALESCE((
             SELECT SUM(
               CASE
                 WHEN p.merchant_txn_ref LIKE 'MANUAL-%' THEN COALESCE(p.amount_paid, p.expected_amount)
                 ELSE COALESCE(p.expected_amount, p.amount_paid)
               END
             )
             FROM dpb_payments p
             WHERE p.reservation_id = r.id AND p.status = 'successful'
           ), 0) AS paid_amount
         FROM dpb_reservations r
         ${where}
         ORDER BY r.created_at DESC
         LIMIT 150`
      )
      .bind(...params)
      .all();

    const reservations = (rowsRes.results || []).map((r) => {
      const totalAmount = Number(r.total_amount || 0);
      const amountPaid = Math.min(totalAmount, Math.max(0, Number(r.paid_amount || 0)));
      const balanceRemaining = Math.max(0, totalAmount - amountPaid);
      return {
        id: r.id,
        bookingReference: r.booking_reference,
        source: r.source,
        assignedRoomNumber: r.assigned_room_number || '',
        guestName: r.guest_name,
        guestEmail: r.guest_email,
        guestPhone: r.guest_phone,
        specialRequests: r.special_requests || '',
        checkInDate: r.check_in_date,
        checkOutDate: r.check_out_date,
        nights: Number(r.nights),
        numGuests: Number(r.num_guests),
        totalRooms: Number(r.total_rooms),
        roomSummary: r.room_summary || 'Room',
        currency: r.currency || 'NGN',
        totalAmount,
        formattedTotalAmount: formatNaira(totalAmount),
        amountPaid,
        formattedAmountPaid: formatNaira(amountPaid),
        balanceRemaining,
        formattedBalanceRemaining: formatNaira(balanceRemaining),
        status: r.status,
        paymentStatus: r.payment_status,
        createdAt: r.created_at,
      };
    });

    return json({ reservations });
  }

  if (pathname === '/api/admin/reservations' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const sendEmail = body.sendEmail !== false;
    const rawEmail = sanitizeText(body.guestEmail || '', 160).toLowerCase();
    const effectiveEmail = rawEmail || (!sendEmail ? 'walkin@depalmshotel.com' : '');

    if (sendEmail && !isValidEmail(effectiveEmail)) {
      return errorJson('A valid guest email is required to send confirmation email.', 400);
    }

    const items = Array.isArray(body.items) && body.items.length
      ? body.items
      : [{ categorySlug: body.categorySlug || body.roomCategory, quantity: Number(body.quantity || 1) }];

    const amountPaidInput = Math.max(0, Number(body.amountPaid || 0));

    try {
      const created = await createPendingReservation(db, env, {
        guestName: body.guestName,
        guestEmail: effectiveEmail,
        guestPhone: body.guestPhone,
        checkIn: body.checkIn,
        checkOut: body.checkOut,
        numGuests: Number(body.numGuests || 1),
        specialRequests: body.specialRequests || '',
        assignedRoomNumber: body.assignedRoomNumber || null,
        items,
        source: 'front_desk',
        createdByStaffId: staff.id,
        initialStatus: 'confirmed',
        initialPaymentStatus: amountPaidInput > 0 ? 'processing' : 'not_started',
      });

      if (amountPaidInput > 0) {
        const cappedPaid = Math.min(created.totalAmount, amountPaidInput);
        const payStatus = cappedPaid >= created.totalAmount ? 'successful' : 'processing';
        await db.batch([
          db
            .prepare(
              `INSERT INTO dpb_payments (
                 id, reservation_id, merchant_txn_ref, expected_amount,
                 amount_paid, currency, status, payment_channel, verified_at
               )
               VALUES (?, ?, ?, ?, ?, ?, 'successful', ?, datetime('now'))`
            )
            .bind(
              generateId('pay'),
              created.id,
              `MANUAL-FD-${created.bookingReference}-${randomTokenHex(3).toUpperCase()}`,
              created.totalAmount,
              cappedPaid,
              created.currency,
              sanitizeText(body.paymentChannel || 'Front Desk', 60)
            ),
          db
            .prepare(
              `UPDATE dpb_reservations
               SET payment_status = ?, updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(payStatus, created.id),
        ]);
      }

      await db
        .prepare(
          `INSERT INTO dpb_notification_logs (id, type, reservation_id, title, message)
           VALUES (?, 'front_desk_reservation', ?, ?, ?)`
        )
        .bind(
          generateId('ntf'),
          created.id,
          `Manual Booking — ${created.bookingReference}`,
          `${staff.name} logged ${created.guestName} (${created.checkInDate} → ${created.checkOutDate}).`
        )
        .run();

      const fullReservation = await getReservationByReference(db, created.bookingReference);

      let emailResult = null;
      if (sendEmail && isValidEmail(rawEmail)) {
        try {
          emailResult = await sendReservationEmail(db, env, {
            reservationId: fullReservation.id,
            bookingReference: fullReservation.bookingReference,
            templateKey: 'reservation_confirmed',
            eventVersion: 'manual_v1',
          });
        } catch (emailErr) {
          emailResult = { sent: false, error: emailErr.message };
        }
      }

      return json({ reservation: fullReservation, emailResult }, 201);
    } catch (err) {
      return errorJson(err.message, err.statusCode || 400, 'MANUAL_RESERVATION_ERROR');
    }
  }

  /* ─── 5. Single Reservation Detail, Patch, & Resend Email ─ */

  const detailMatch = pathname.match(/^\/api\/admin\/reservations\/([A-Za-z0-9_-]+)$/);
  if (detailMatch && request.method === 'GET') {
    const idOrRef = detailMatch[1];
    const row = await db
      .prepare('SELECT booking_reference FROM dpb_reservations WHERE id = ? OR booking_reference = ?')
      .bind(idOrRef, idOrRef.toUpperCase())
      .first();
    if (!row) return errorJson('Reservation not found.', 404, 'NOT_FOUND');

    const reservation = await getReservationByReference(db, row.booking_reference);
    const [paymentsRes, emailsRes, auditsRes] = await Promise.all([
      db
        .prepare('SELECT * FROM dpb_payments WHERE reservation_id = ? ORDER BY created_at DESC')
        .bind(reservation.id)
        .all(),
      db
        .prepare('SELECT * FROM dpb_email_logs WHERE reservation_id = ? ORDER BY created_at DESC')
        .bind(reservation.id)
        .all(),
      db
        .prepare(
          `SELECT * FROM dpb_audit_logs
           WHERE entity_type = 'reservation' AND entity_id = ?
           ORDER BY created_at DESC LIMIT 25`
        )
        .bind(reservation.id)
        .all(),
    ]);

    return json({
      reservation,
      payments: paymentsRes.results || [],
      emails: emailsRes.results || [],
      audits: auditsRes.results || [],
    });
  }

  if (detailMatch && request.method === 'PATCH') {
    const idOrRef = detailMatch[1];
    const row = await db
      .prepare('SELECT * FROM dpb_reservations WHERE id = ? OR booking_reference = ?')
      .bind(idOrRef, idOrRef.toUpperCase())
      .first();
    if (!row) return errorJson('Reservation not found.', 404, 'NOT_FOUND');

    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const beforeSnapshot = {
      status: row.status,
      paymentStatus: row.payment_status,
      assignedRoomNumber: row.assigned_room_number,
      specialRequests: row.special_requests,
    };

    // Handle cancellation
    if (body.action === 'cancel' || body.status === 'cancelled') {
      const reason = sanitizeText(body.reason || '', 300);
      if (!reason) return errorJson('A reason is required to cancel a reservation.', 400);

      const updated = await cancelReservation(db, row.booking_reference, {
        type: 'staff',
        id: staff.id,
        reason: `${staff.name}: ${reason}`,
      });
      return json({ reservation: updated });
    }

    // Handle full reservation edit (dates, rooms, guest details) from Front Desk PWA
    if (
      body.checkIn ||
      body.checkOut ||
      Array.isArray(body.items) ||
      body.guestName ||
      body.guestEmail ||
      body.guestPhone ||
      body.numGuests != null
    ) {
      try {
        const rawEmail = body.guestEmail !== undefined ? sanitizeText(body.guestEmail || '', 160).toLowerCase() : undefined;
        const sendEmail = body.sendEmail === true;
        const effectiveEmail = rawEmail === '' ? (row.guest_email || 'walkin@depalmshotel.com') : rawEmail;

        const mod = await modifyReservation(
          db,
          env,
          row.booking_reference,
          {
            guestName: body.guestName,
            guestEmail: effectiveEmail,
            guestPhone: body.guestPhone,
            checkIn: body.checkIn,
            checkOut: body.checkOut,
            numGuests: body.numGuests,
            specialRequests: body.specialRequests,
            assignedRoomNumber: body.assignedRoomNumber,
            items: Array.isArray(body.items) && body.items.length ? body.items : undefined,
          },
          {
            type: 'staff',
            id: staff.id,
            reason: sanitizeText(body.reason || `${staff.name} edited reservation details`, 250),
          }
        );

        let emailResult = null;
        if (sendEmail && isValidEmail(mod.reservation.guestEmail) && mod.reservation.guestEmail !== 'walkin@depalmshotel.com') {
          try {
            emailResult = await sendReservationEmail(db, env, {
              reservationId: mod.reservation.id,
              bookingReference: mod.reservation.bookingReference,
              templateKey: 'reservation_confirmed',
              eventVersion: `staff_mod_${Date.now()}`,
            });
          } catch (emailErr) {
            emailResult = { sent: false, error: emailErr.message };
          }
        }

        return json({
          reservation: mod.reservation,
          previousTotal: mod.previousTotal,
          newTotal: mod.newTotal,
          balanceRemaining: mod.balanceRemaining,
          emailResult,
        });
      } catch (err) {
        return errorJson(err.message, err.statusCode || 400, 'RESERVATION_EDIT_ERROR');
      }
    }

    // Handle authorized manual payment recording (admin only per SRS §9.3)
    if (body.manualPaymentAmount != null) {
      if (staff.role !== 'admin') {
        return errorJson('Only an Admin can record or verify manual payments.', 403, 'FORBIDDEN');
      }
      const addAmount = Number(body.manualPaymentAmount);
      const reason = sanitizeText(body.reason || '', 300);
      if (!Number.isFinite(addAmount) || addAmount <= 0) {
        return errorJson('Payment amount must be greater than zero.', 400);
      }
      if (!reason) {
        return errorJson('A verification reason is required for manual payment entry.', 400);
      }

      const currentRes = await getReservationByReference(db, row.booking_reference);
      const maxRemaining = Math.max(0, currentRes.totalAmount - currentRes.amountPaid);
      const credited = Math.min(maxRemaining || addAmount, addAmount);
      const newTotalPaid = currentRes.amountPaid + credited;
      const newPayStatus = newTotalPaid >= currentRes.totalAmount ? 'successful' : 'processing';

      await db.batch([
        db
          .prepare(
            `INSERT INTO dpb_payments (
               id, reservation_id, merchant_txn_ref, expected_amount,
               amount_paid, currency, status, payment_channel, verified_at
             )
             VALUES (?, ?, ?, ?, ?, ?, 'successful', ?, datetime('now'))`
          )
          .bind(
            generateId('pay'),
            row.id,
            `MANUAL-ADM-${row.booking_reference}-${randomTokenHex(3).toUpperCase()}`,
            row.total_amount,
            credited,
            row.currency,
            sanitizeText(body.paymentChannel || 'Manual Admin Verification', 60)
          ),
        db
          .prepare(
            `UPDATE dpb_reservations
             SET status = CASE WHEN ? = 'successful' AND status IN ('pending_payment', 'manual_review', 'modified') THEN 'confirmed' ELSE status END,
                 payment_status = ?,
                 hold_expires_at = NULL,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(newPayStatus, newPayStatus, row.id),
        db
          .prepare(
            `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, before_json, after_json)
             VALUES (?, 'staff', ?, 'MANUAL_PAYMENT_RECORDED', 'reservation', ?, ?, ?, ?)`
          )
          .bind(
            generateId('aud'),
            staff.id,
            row.id,
            reason,
            JSON.stringify(beforeSnapshot),
            JSON.stringify({ amountAdded: credited, totalPaid: newTotalPaid, paymentStatus: newPayStatus })
          ),
      ]);
    }

    // Handle room assignment & special requests edits
    const nextRoomNum =
      body.assignedRoomNumber !== undefined
        ? sanitizeText(body.assignedRoomNumber || '', 40) || null
        : row.assigned_room_number;
    const nextRequests =
      body.specialRequests !== undefined
        ? sanitizeText(body.specialRequests || '', 500)
        : row.special_requests;

    if (
      nextRoomNum !== row.assigned_room_number ||
      nextRequests !== row.special_requests
    ) {
      await db.batch([
        db
          .prepare(
            `UPDATE dpb_reservations
             SET assigned_room_number = ?, special_requests = ?, updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(nextRoomNum, nextRequests, row.id),
        db
          .prepare(
            `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, before_json, after_json)
             VALUES (?, 'staff', ?, 'RESERVATION_UPDATED', 'reservation', ?, ?, ?, ?)`
          )
          .bind(
            generateId('aud'),
            staff.id,
            row.id,
            sanitizeText(body.reason || 'Front desk detail update', 250),
            JSON.stringify(beforeSnapshot),
            JSON.stringify({ assignedRoomNumber: nextRoomNum, specialRequests: nextRequests })
          ),
      ]);
    }

    const updated = await getReservationByReference(db, row.booking_reference);
    return json({ reservation: updated });
  }

  const resendMatch = pathname.match(/^\/api\/admin\/reservations\/([A-Za-z0-9_-]+)\/resend-email$/);
  if (resendMatch && request.method === 'POST') {
    const idOrRef = resendMatch[1];
    const row = await db
      .prepare('SELECT id, booking_reference, guest_email FROM dpb_reservations WHERE id = ? OR booking_reference = ?')
      .bind(idOrRef, idOrRef.toUpperCase())
      .first();
    if (!row) return errorJson('Reservation not found.', 404, 'NOT_FOUND');
    if (!isValidEmail(row.guest_email) || row.guest_email === 'walkin@depalmshotel.com') {
      return errorJson('Guest does not have a valid email address on file.', 400);
    }

    try {
      const result = await sendReservationEmail(db, env, {
        reservationId: row.id,
        bookingReference: row.booking_reference,
        templateKey: 'reservation_confirmed',
        eventVersion: `staff_${Date.now()}`,
      });
      return json({ emailResult: result });
    } catch (err) {
      return errorJson(`Resend email failed: ${err.message}`, 502, 'EMAIL_FAILED');
    }
  }

  /* ─── 6. Room Pricing Management (Pricing Only) ─────────── */

  if (pathname === '/api/admin/room-prices' && request.method === 'GET') {
    if (staff.role !== 'admin') {
      return errorJson('Admin role required.', 403, 'FORBIDDEN');
    }
    invalidateRoomsCache();
    const rooms = await listRoomsWithPrices(db, { includeInactive: true });
    return json({ rooms });
  }

  const priceMatch = pathname.match(/^\/api\/admin\/room-prices\/([A-Za-z0-9_-]+)$/);
  if (priceMatch && request.method === 'PATCH') {
    if (staff.role !== 'admin') {
      return errorJson('Only an Admin can edit room pricing.', 403, 'FORBIDDEN');
    }

    const catKey = priceMatch[1];
    const existing = await db
      .prepare(
        `SELECT rc.*, rp.id AS price_id, rp.normal_rate, rp.discount_rate, rp.active_rate_type
         FROM dpb_room_categories rc
         JOIN dpb_room_prices rp ON rp.room_category_id = rc.id AND rp.is_active = 1
         WHERE rc.id = ? OR rc.slug = ?`
      )
      .bind(catKey, catKey)
      .first();

    if (!existing) return errorJson('Room category not found.', 404, 'NOT_FOUND');

    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const normalRate =
      body.normalRate != null ? Math.round(Number(body.normalRate)) : Number(existing.normal_rate);
    const discountRate =
      body.discountRate === null || body.discountRate === ''
        ? null
        : body.discountRate != null
          ? Math.round(Number(body.discountRate))
          : existing.discount_rate != null
            ? Number(existing.discount_rate)
            : null;

    const activeRateType =
      body.activeRateType === 'discount' || body.activeRateType === 'normal'
        ? body.activeRateType
        : existing.active_rate_type;

    if (!Number.isFinite(normalRate) || normalRate < 1000) {
      return errorJson('Normal nightly rate must be at least ₦1,000.', 400);
    }
    if (discountRate !== null && (!Number.isFinite(discountRate) || discountRate < 1000 || discountRate >= normalRate)) {
      return errorJson('Discount rate must be at least ₦1,000 and lower than the normal rate.', 400);
    }
    if (activeRateType === 'discount' && !discountRate) {
      return errorJson('Please set a valid discount rate before activating discount pricing.', 400);
    }

    // Shared-pool promo categories (e.g., Mini Deluxe) may toggle promo active state and allocation cap
    let nextIsActive = existing.is_active;
    let nextCap = existing.allocation_cap;
    if (existing.parent_category_id) {
      if (body.isActive !== undefined) nextIsActive = body.isActive ? 1 : 0;
      if (body.allocationCap !== undefined && body.allocationCap !== null) {
        const cap = Math.round(Number(body.allocationCap));
        if (!Number.isFinite(cap) || cap < 0 || cap > 16) {
          return errorJson('Promo allocation cap must be between 0 and 16 rooms.', 400);
        }
        nextCap = cap;
      }
    }

    const beforeJson = JSON.stringify({
      normalRate: existing.normal_rate,
      discountRate: existing.discount_rate,
      activeRateType: existing.active_rate_type,
      isActive: existing.is_active,
      allocationCap: existing.allocation_cap,
    });
    const afterJson = JSON.stringify({
      normalRate,
      discountRate,
      activeRateType,
      isActive: nextIsActive,
      allocationCap: nextCap,
    });

    await db.batch([
      db
        .prepare(
          `UPDATE dpb_room_prices
           SET normal_rate = ?, discount_rate = ?, active_rate_type = ?, updated_by = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(normalRate, discountRate, activeRateType, staff.id, existing.price_id),
      db
        .prepare(
          `UPDATE dpb_room_categories
           SET is_active = ?, allocation_cap = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(nextIsActive, nextCap, existing.id),
      db
        .prepare(
          `INSERT INTO dpb_audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, reason, before_json, after_json)
           VALUES (?, 'staff', ?, 'ROOM_PRICE_UPDATED', 'room_category', ?, ?, ?, ?)`
        )
        .bind(
          generateId('aud'),
          staff.id,
          existing.id,
          sanitizeText(body.reason || `${staff.name} updated ${existing.name} pricing`, 250),
          beforeJson,
          afterJson
        ),
    ]);

    invalidateRoomsCache();
    const rooms = await listRoomsWithPrices(db, { includeInactive: true });
    return json({ room: rooms.find((r) => r.id === existing.id), rooms });
  }

  /* ─── 7. Notifications & Push Subscriptions ─────────────── */

  if (pathname === '/api/admin/notifications' && request.method === 'GET') {
    const [listRes, unreadRow] = await Promise.all([
      db
        .prepare('SELECT * FROM dpb_notification_logs ORDER BY created_at DESC LIMIT 60')
        .all(),
      db
        .prepare('SELECT COUNT(*) AS cnt FROM dpb_notification_logs WHERE is_read = 0')
        .first(),
    ]);

    return json({
      notifications: listRes.results || [],
      unreadCount: Number(unreadRow?.cnt || 0),
      vapidPublicKey: (env.VAPID_PUBLIC_KEY || '').trim() || null,
    });
  }

  const readOneMatch = pathname.match(/^\/api\/admin\/notifications\/([A-Za-z0-9_-]+)\/read$/);
  if (readOneMatch && request.method === 'POST') {
    await db
      .prepare('UPDATE dpb_notification_logs SET is_read = 1 WHERE id = ?')
      .bind(readOneMatch[1])
      .run();
    return json({ ok: true });
  }

  if (pathname === '/api/admin/notifications/read-all' && request.method === 'POST') {
    await db.prepare('UPDATE dpb_notification_logs SET is_read = 1 WHERE is_read = 0').run();
    return json({ ok: true });
  }

  if (pathname === '/api/admin/push/subscribe' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body?.endpoint || !body?.keys?.p256dh || !body?.keys?.auth) {
      return errorJson('Valid Web Push subscription object is required.', 400);
    }

    await db
      .prepare(
        `INSERT INTO dpb_push_subscriptions (id, staff_user_id, endpoint, p256dh, auth)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           staff_user_id = excluded.staff_user_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth`
      )
      .bind(generateId('psh'), staff.id, body.endpoint, body.keys.p256dh, body.keys.auth)
      .run();

    return json({ subscribed: true });
  }

  return errorJson('Admin API endpoint not found.', 404, 'NOT_FOUND');
}
