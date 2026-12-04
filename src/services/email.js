import { generateId } from '../utils/crypto.js';
import { getReservationByReference } from './reservations.js';

export function formatCurrencyNaira(amount) {
  const num = Number(amount || 0);
  if (!Number.isFinite(num)) return '₦0.00';
  return `₦${num.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatReadableDate(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return '';
  const dt = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDate;
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(dt);
}

export function buildConfirmedTemplateVariables(reservation, env) {
  const appBase = (env?.APP_BASE_URL || 'https://depalmshotel.com').replace(/\/+$/, '');
  const totalAmount = Number(reservation.totalAmount || 0);
  const amountPaid =
    reservation.amountPaid != null
      ? Number(reservation.amountPaid)
      : reservation.paymentStatus === 'successful' || reservation.latestPayment?.status === 'successful'
        ? totalAmount
        : 0;
  const balanceRemaining =
    reservation.balanceRemaining != null
      ? Number(reservation.balanceRemaining)
      : Math.max(0, totalAmount - amountPaid);

  const roomCategorySummary =
    (reservation.rooms || [])
      .map((r) => `${r.quantity}x ${r.name}`)
      .join(', ') || 'Hotel Room';

  return {
    logo_url: `${appBase}/assets/logo/Logo-words.png`,
    guest_name: reservation.guestName || 'Valued Guest',
    guest_email: reservation.guestEmail || '',
    reservation_reference: reservation.bookingReference,
    arrival_date: formatReadableDate(reservation.checkInDate),
    arrival_time: '2:00 PM',
    departure_date: formatReadableDate(reservation.checkOutDate),
    departure_time: '12:00 PM',
    room_category: roomCategorySummary,
    room_number: reservation.assignedRoomNumber || 'Assigned at check-in',
    number_of_guests: String(reservation.numGuests || 1),
    nights: String(reservation.nights || 1),
    total_amount: formatCurrencyNaira(totalAmount),
    amount_paid: formatCurrencyNaira(amountPaid),
    balance_remaining: formatCurrencyNaira(balanceRemaining),
  };
}

function buildLifecycleHtmlEmail(templateKey, reservation, extra = {}) {
  const roomSummary =
    (reservation.rooms || [])
      .map((r) => `${r.quantity}× ${r.name} (${formatCurrencyNaira(r.subtotal)})`)
      .join('<br>') || 'Selected Room';

  const titles = {
    reservation_initiated: 'Reservation Received — Awaiting Payment',
    payment_link: 'Complete Your De Palms Reservation Payment',
    reservation_confirmed: 'Your Reservation is Confirmed',
    reservation_modified: 'Reservation Updated',
    reservation_cancelled: 'Reservation Cancelled',
    payment_failed: 'Payment Issue — Action Required',
    pre_arrival_reminder: 'We Look Forward to Welcoming You Tomorrow',
  };

  const heading = titles[templateKey] || 'De Palms Reservation Update';
  const payCta =
    extra.checkoutUrl || reservation.latestPayment?.checkoutUrl
      ? `<p style="margin:20px 0;"><a href="${extra.checkoutUrl || reservation.latestPayment.checkoutUrl}" style="display:inline-block;background:#183c30;color:#ffffff;padding:12px 22px;text-decoration:none;font-weight:700;font-size:13px;">Complete Payment via GlobalPay →</a></p>`
      : '';

  return {
    subject: `${heading} | De Palms Hotel – ${reservation.bookingReference}`,
    html: `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f2f4f3;font-family:Arial,Helvetica,sans-serif;color:#202a27;">
  <table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e1e8e3;">
    <tr>
      <td style="background:#183c30;padding:22px 24px;color:#ffffff;">
        <div style="font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#b9d0c3;">De Palms Hotel · Port Harcourt</div>
        <h1 style="margin:8px 0 0;font-size:20px;line-height:1.3;">${heading}</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;font-size:14px;line-height:1.65;">
        <p>Dear ${reservation.guestName},</p>
        <p>Reference: <strong>${reservation.bookingReference}</strong> · Status: <strong>${reservation.status.toUpperCase()}</strong></p>
        <table role="presentation" width="100%" style="border-top:1px solid #e1e8e3;border-bottom:1px solid #e1e8e3;margin:16px 0;padding:12px 0;font-size:13px;">
          <tr><td style="padding:4px 0;color:#66736b;">Check-in</td><td style="text-align:right;font-weight:700;">${formatReadableDate(reservation.checkInDate)} (2:00 PM)</td></tr>
          <tr><td style="padding:4px 0;color:#66736b;">Check-out</td><td style="text-align:right;font-weight:700;">${formatReadableDate(reservation.checkOutDate)} (12:00 PM)</td></tr>
          <tr><td style="padding:4px 0;color:#66736b;">Room(s)</td><td style="text-align:right;font-weight:700;">${roomSummary}</td></tr>
          <tr><td style="padding:4px 0;color:#66736b;">Total Amount</td><td style="text-align:right;font-weight:700;">${formatCurrencyNaira(reservation.totalAmount)}</td></tr>
        </table>
        ${payCta}
        <p style="font-size:12px;color:#53645c;">Need help? Call +234 915 311 1592 or reply to bookings@depalmshotel.com.</p>
      </td>
    </tr>
    <tr>
      <td style="background:#183c30;padding:16px 24px;text-align:center;color:#d3e0d8;font-size:11px;">
        78 Elelenwo Street, GRA, Port Harcourt, Nigeria · depalmshotel.com
      </td>
    </tr>
  </table>
</body>
</html>`,
  };
}

export async function sendReservationEmail(db, env, {
  reservationId = null,
  bookingReference = null,
  templateKey = 'reservation_confirmed',
  eventVersion = 'v1',
  extra = {},
}) {
  if (!db) throw new Error('Database binding missing.');

  let ref = bookingReference;
  if (!ref && reservationId) {
    const row = await db
      .prepare('SELECT booking_reference FROM dpb_reservations WHERE id = ?')
      .bind(reservationId)
      .first();
    ref = row?.booking_reference;
  }
  if (!ref) throw new Error('Reservation reference not found for email.');

  const reservation = await getReservationByReference(db, ref);
  if (!reservation) throw new Error(`Reservation ${ref} not found.`);
  if (!reservation.guestEmail) throw new Error(`No guest email for ${ref}.`);

  const idempotencyKey = `${reservation.id}:${templateKey}:${eventVersion}`;
  const existingLog = await db
    .prepare('SELECT id, status, resend_id FROM dpb_email_logs WHERE idempotency_key = ?')
    .bind(idempotencyKey)
    .first();

  if (existingLog?.status === 'sent') {
    return { skipped: true, reason: 'already_sent', resendId: existingLog.resend_id };
  }

  const logId = existingLog?.id || generateId('eml');
  if (!existingLog) {
    await db
      .prepare(
        `INSERT INTO dpb_email_logs (id, reservation_id, template_key, recipient_email, idempotency_key, status, attempts)
         VALUES (?, ?, ?, ?, ?, 'queued', 1)`
      )
      .bind(logId, reservation.id, templateKey, reservation.guestEmail, idempotencyKey)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE dpb_email_logs
         SET status = 'queued', attempts = attempts + 1
         WHERE id = ?`
      )
      .bind(logId)
      .run();
  }

  const apiKey = (env?.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    await db
      .prepare(
        `UPDATE dpb_email_logs
         SET status = 'failed', last_error = 'RESEND_API_KEY not configured'
         WHERE id = ?`
      )
      .bind(logId)
      .run();
    return { skipped: true, reason: 'missing_api_key' };
  }

  const fromEmail = env.RESEND_FROM_EMAIL || 'De Palms Hotel <bookings@depalmshotel.com>';
  const confirmedTemplateId = (env.RESEND_TEMPLATE_CONFIRMED || '').trim();

  let requestBody;
  if (templateKey === 'reservation_confirmed' && confirmedTemplateId) {
    requestBody = {
      from: fromEmail,
      to: [reservation.guestEmail],
      subject: `Reservation Confirmed | De Palms Hotel – ${reservation.bookingReference}`,
      template: {
        id: confirmedTemplateId,
        variables: buildConfirmedTemplateVariables(reservation, env),
      },
    };
  } else {
    const built = buildLifecycleHtmlEmail(templateKey, reservation, extra);
    requestBody = {
      from: fromEmail,
      to: [reservation.guestEmail],
      subject: built.subject,
      html: built.html,
    };
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(requestBody),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.id) {
      const errMsg = data?.message || data?.name || `Resend HTTP ${res.status}`;
      throw new Error(errMsg);
    }

    await db
      .prepare(
        `UPDATE dpb_email_logs
         SET status = 'sent', resend_id = ?, last_error = NULL, sent_at = datetime('now')
         WHERE id = ?`
      )
      .bind(data.id, logId)
      .run();

    return { sent: true, resendId: data.id, idempotencyKey };
  } catch (err) {
    await db
      .prepare(
        `UPDATE dpb_email_logs
         SET status = 'failed', last_error = ?
         WHERE id = ?`
      )
      .bind(String(err.message || 'Unknown Resend error').slice(0, 500), logId)
      .run();
    throw err;
  }
}

function escapeHtmlText(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function sendStaffPasswordResetEmail(env, { email, name, resetUrl, resetToken }) {
  const apiKey = (env?.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    return { skipped: true, reason: 'missing_api_key' };
  }

  const fromEmail = env.RESEND_FROM_EMAIL || 'De Palms Hotel <bookings@depalmshotel.com>';
  const safeName = escapeHtmlText(name || 'Staff Member');
  const safeToken = escapeHtmlText(resetToken);
  const safeUrl = escapeHtmlText(resetUrl);

  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f2f4f3;font-family:Arial,Helvetica,sans-serif;color:#202a27;">
  <table role="presentation" width="100%" style="max-width:540px;margin:0 auto;background:#ffffff;border:1px solid #e1e8e3;">
    <tr>
      <td style="background:#183c30;padding:22px 24px;color:#ffffff;">
        <div style="font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#b9d0c3;">De Palms Hotel · Front Desk</div>
        <h1 style="margin:8px 0 0;font-size:20px;line-height:1.3;">Reset Your Front Desk Password</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;font-size:14px;line-height:1.65;">
        <p>Hello ${safeName},</p>
        <p>We received a request to reset the password for your De Palms Front Desk account. This link and reset code is valid for <strong>15 minutes</strong> and can only be used once.</p>
        <p style="margin:22px 0;">
          <a href="${safeUrl}" style="display:inline-block;background:#183c30;color:#ffffff;padding:12px 22px;text-decoration:none;font-weight:700;font-size:13px;letter-spacing:0.06em;text-transform:uppercase;">Reset Password →</a>
        </p>
        <p style="margin:16px 0 6px;font-size:12px;color:#53645c;">Or copy and paste this single-use reset code into the Front Desk app:</p>
        <div style="padding:10px 12px;background:#f7f8f5;border:1px solid #d5ded8;font-family:monospace;font-size:13px;word-break:break-all;color:#151815;">${safeToken}</div>
        <p style="margin:18px 0 0;font-size:12px;color:#53645c;">If you did not request a password reset, you can safely ignore this email — your existing password has not changed.</p>
      </td>
    </tr>
    <tr>
      <td style="background:#183c30;padding:16px 24px;text-align:center;color:#d3e0d8;font-size:11px;">
        De Palms Hotel · 78 Elelenwo Street, GRA, Port Harcourt
      </td>
    </tr>
  </table>
</body>
</html>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [email],
      subject: 'Reset Your Front Desk Password | De Palms Hotel',
      html,
    }),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.id) {
    const errMsg = data?.message || data?.name || `Resend HTTP ${res.status}`;
    throw new Error(errMsg);
  }

  return { sent: true, resendId: data.id };
}
