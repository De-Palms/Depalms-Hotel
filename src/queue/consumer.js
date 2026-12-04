import { sendReservationEmail } from '../services/email.js';
import { sendFrontDeskPushAlert } from '../services/push.js';

export async function processBackgroundJob(job, env) {
  if (!job || !job.type) return;

  if (job.type === 'RESERVATION_CONFIRMED') {
    await sendReservationEmail(env.DB, env, {
      reservationId: job.reservationId,
      bookingReference: job.bookingReference,
      templateKey: 'reservation_confirmed',
      eventVersion: job.eventVersion || 'v1',
    });

    await sendFrontDeskPushAlert(env.DB, env, {
      reservationId: job.reservationId,
      title: `Booking Confirmed — ${job.bookingReference}`,
      message: job.pushMessage || `Reservation ${job.bookingReference} has been confirmed.`,
      tag: `confirmed-${job.bookingReference}`,
      url: '/frontdesk/',
    });
    return;
  }

  if (job.type === 'SEND_EMAIL') {
    await sendReservationEmail(env.DB, env, {
      reservationId: job.reservationId,
      bookingReference: job.bookingReference,
      templateKey: job.templateKey || 'reservation_confirmed',
      eventVersion: job.eventVersion || 'v1',
      extra: job.extra || {},
    });
    return;
  }

  if (job.type === 'SEND_PUSH_ALERT') {
    await sendFrontDeskPushAlert(env.DB, env, {
      reservationId: job.reservationId,
      title: job.title || 'De Palms Front Desk Alert',
      message: job.message || 'New reservation activity.',
      tag: job.tag,
      url: job.url || '/frontdesk/',
    });
  }
}

export async function handleQueueBatch(batch, env) {
  for (const message of batch.messages) {
    try {
      await processBackgroundJob(message.body, env);
      message.ack();
    } catch (err) {
      console.error('[Queue Consumer Error]', message.body?.type, err.message);
      message.retry();
    }
  }
}
