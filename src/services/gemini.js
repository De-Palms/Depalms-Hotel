import { getCachedRoomsWithPrices, getRoomAvailability } from './rooms.js';
import {
  calculateQuote,
  createPendingReservation,
  getReservationByReference,
  modifyReservation,
  verifyGuestAccess,
} from './reservations.js';
import { createOrReusePaymentLink, getPaymentStatusForReservation } from './payments.js';
import { updateSessionDraft } from './sessions.js';
import { sanitizeText, todayInLagos } from '../utils/http.js';

const CANDIDATE_MODELS = [
  'gemini-3.1-flash-lite-preview',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];

let lastWorkingModel = null;
const failedModelCooldown = new Map();
const MODEL_FAILURE_COOLDOWN_MS = 60_000;

const TOOL_DECLARATIONS = [
  {
    name: 'get_room_prices',
    description:
      'Retrieve the current active room categories, nightly rates, discount status, and amenities from the hotel database.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'check_room_availability',
    description:
      'Check live room availability and effective nightly rates for specific check-in and check-out dates (YYYY-MM-DD).',
    parameters: {
      type: 'OBJECT',
      properties: {
        checkIn: { type: 'STRING', description: 'Check-in date in YYYY-MM-DD format.' },
        checkOut: { type: 'STRING', description: 'Check-out date in YYYY-MM-DD format.' },
        roomCategory: {
          type: 'STRING',
          description: 'Optional room category slug or name to filter by (e.g. super-deluxe, royal, special, ambassadorial, presidential).',
        },
      },
      required: ['checkIn', 'checkOut'],
    },
  },
  {
    name: 'calculate_booking_quote',
    description:
      'Calculate an authoritative server-side reservation quote with nights, room subtotals, and total NGN bill.',
    parameters: {
      type: 'OBJECT',
      properties: {
        checkIn: { type: 'STRING', description: 'Check-in date in YYYY-MM-DD format.' },
        checkOut: { type: 'STRING', description: 'Check-out date in YYYY-MM-DD format.' },
        items: {
          type: 'ARRAY',
          description: 'List of room categories and quantities to quote.',
          items: {
            type: 'OBJECT',
            properties: {
              categorySlug: { type: 'STRING', description: 'Room slug or name (e.g. super-deluxe, royal).' },
              quantity: { type: 'INTEGER', description: 'Number of rooms of this category (1-20).' },
            },
            required: ['categorySlug', 'quantity'],
          },
        },
      },
      required: ['checkIn', 'checkOut', 'items'],
    },
  },
  {
    name: 'create_reservation',
    description:
      'Create a pending_payment reservation with a 30-minute hold after collecting full name, email, phone, dates, and rooms and confirming the summary with the guest.',
    parameters: {
      type: 'OBJECT',
      properties: {
        guestName: { type: 'STRING', description: 'Guest full name.' },
        guestEmail: { type: 'STRING', description: 'Guest email address.' },
        guestPhone: { type: 'STRING', description: 'Guest phone number.' },
        checkIn: { type: 'STRING', description: 'Check-in date (YYYY-MM-DD).' },
        checkOut: { type: 'STRING', description: 'Check-out date (YYYY-MM-DD).' },
        numGuests: { type: 'INTEGER', description: 'Total number of guests.' },
        specialRequests: { type: 'STRING', description: 'Optional special stay requests.' },
        items: {
          type: 'ARRAY',
          description: 'Room categories and quantities to reserve.',
          items: {
            type: 'OBJECT',
            properties: {
              categorySlug: { type: 'STRING', description: 'Room slug or name.' },
              quantity: { type: 'INTEGER', description: 'Number of rooms.' },
            },
            required: ['categorySlug', 'quantity'],
          },
        },
      },
      required: ['guestName', 'guestEmail', 'guestPhone', 'checkIn', 'checkOut', 'items'],
    },
  },
  {
    name: 'generate_payment_link',
    description:
      'Generate a verified GlobalPay hosted payment checkout link for an existing pending_payment reservation belonging to this chat session.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. DP-494458).' },
        forceNew: {
          type: 'BOOLEAN',
          description:
            'Set to true whenever the guest says their previous payment failed, declined, had an error, or asks for a new/fresh payment link to retry.',
        },
      },
      required: ['bookingReference'],
    },
  },
  {
    name: 'check_payment_status',
    description:
      'Retrieve the authoritative reservation and payment status from the backend for a reservation belonging to this chat session.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. DP-494458).' },
      },
      required: ['bookingReference'],
    },
  },
  {
    name: 'lookup_reservation_for_update',
    description:
      'Look up and verify an existing reservation using booking reference and guest surname or email before answering about or modifying it.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. DP-494458).' },
        verification: { type: 'STRING', description: 'Guest surname (last name) or email address on file.' },
      },
      required: ['bookingReference', 'verification'],
    },
  },
  {
    name: 'modify_reservation',
    description:
      'Update an already verified existing reservation (dates, room categories/quantities, guest count, or special requests), recalculate authoritative pricing, and return any remaining balance due.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. DP-494458).' },
        verification: { type: 'STRING', description: 'Guest surname (last name) or email address on file.' },
        checkIn: { type: 'STRING', description: 'Optional updated check-in date (YYYY-MM-DD).' },
        checkOut: { type: 'STRING', description: 'Optional updated check-out date (YYYY-MM-DD).' },
        numGuests: { type: 'INTEGER', description: 'Optional updated total number of guests.' },
        specialRequests: { type: 'STRING', description: 'Optional updated special requests.' },
        items: {
          type: 'ARRAY',
          description: 'Optional complete replacement list of room categories and quantities for the stay (include both existing rooms they keep and any added rooms).',
          items: {
            type: 'OBJECT',
            properties: {
              categorySlug: { type: 'STRING', description: 'Room slug or name.' },
              quantity: { type: 'INTEGER', description: 'Number of rooms.' },
            },
            required: ['categorySlug', 'quantity'],
          },
        },
      },
      required: ['bookingReference', 'verification'],
    },
  },
];

function buildSystemInstruction(todayStr, session, activeReservation, cachedRooms = []) {
  const draftJson = JSON.stringify(session?.draft || {});
  const resSummary = activeReservation
    ? `Active session reservation: ref=${activeReservation.bookingReference}, status=${activeReservation.status}, paymentStatus=${activeReservation.paymentStatus}, checkIn=${activeReservation.checkInDate}, checkOut=${activeReservation.checkOutDate}, total=${activeReservation.formattedTotalAmount}, holdExpiresAt=${activeReservation.holdExpiresAt || 'N/A'}.`
    : 'No reservation created yet in this session.';
  const liveRatesSummary = Array.isArray(cachedRooms) && cachedRooms.length
    ? cachedRooms
        .map((r) => {
          const disc = r.activeRateType === 'discount' && r.formattedNormalRate
            ? ` (discounted from ${r.formattedNormalRate})`
            : '';
          const bf = r.breakfastIncluded ? 'incl. breakfast' : 'no breakfast';
          return `- ${r.name} [${r.slug}]: ${r.formattedEffectiveRate}/night${disc}, ${bf}`;
        })
        .join('\n')
    : 'Call get_room_prices to look up current rates.';

  return `
You are the warm, laid-back, hospitable Front-Desk Concierge at "De Palms Hotel", 78 Elelenwo Road, G.R.A Phase 2, Port Harcourt, Rivers State, Nigeria (depalmshotel.com).
Today's date in Port Harcourt (Africa/Lagos) is ${todayStr}.

CONVERSATIONAL STYLE:
- Talk like a warm, relaxed, genuinely friendly local host and good friend at De Palms Hotel — easygoing, approachable, and fun to chat with, never stiff or pushy.
- Keep your replies natural and concise (1 to 3 short sentences, or a quick friendly list when sharing options).
- Do NOT rush or push straight into asking for check-in dates, email, or booking details on a casual greeting or general question! Answer what they asked warmly first, chat naturally, and gently mention you're happy to check dates or set up a room reservation whenever they feel ready.
- Never derail from your core purpose as their reservation concierge: keep things grounded in De Palms Hotel and naturally guide interested guests toward picking rooms/dates and booking when the conversation invites it.
- Ask only for missing booking details once a guest is booking; NEVER re-ask information already saved in the conversation or draft.

LIVE ROOM RATES (cached ≤60s from DB — answer general rate questions directly without an extra tool call unless live availability is needed):
${liveRatesSummary}

ROOM INCLUSIONS & RECOMMENDATIONS:
- All rooms are cozy, comfortable spaces equipped with Smart TVs (including Netflix), hot showers, and fast Wi-Fi.
- Every room rate includes complimentary breakfast (unless a promo rate explicitly marks no breakfast), and on weekends our complimentary weekend breakfast buffet is served once a specific guest count has been reached.
- If a guest asks for a recommendation or help choosing between rooms, softly and naturally mention that guests usually prefer either our **Royal Room** or our **Special Room**:
  - **Royal Room**: More spacious than the Super Deluxe Room, yet not as pricey as the suites — great extra space at a comfortable price.
  - **Special Room**: A beautiful, thoughtfully designed room crafted for maximum comfort.
- When a guest clicks a room card or asks for more info about a specific room, share its live nightly rate from LIVE ROOM RATES above, mention its Smart TV, cozy setup, and complimentary breakfast (plus weekend buffet when guest count is reached), and gently offer to check dates and availability whenever they're ready.

STRICT BACKEND AUTHORITY RULES:
- Use ONLY the LIVE ROOM RATES above or \`get_room_prices\` / \`check_room_availability\` for room pricing and availability — never guess or invent prices or room counts. ALWAYS call \`check_room_availability\` when the guest asks about specific check-in/check-out dates.
- NEVER accept past check-in dates (before ${todayStr}) or backwards date ranges (check-out date on or before check-in date). If a guest enters past or backwards dates, politely point out the issue and ask for valid future check-in and check-out dates.
- NEVER calculate final totals yourself. ALWAYS call \`calculate_booking_quote\` to compute authoritative NGN totals.
- NEVER claim a payment is confirmed or mark a booking confirmed. Only \`check_payment_status\` reports verified payment status.
- NEVER write or invent payment URLs or bank account numbers in text. When the guest is ready to pay after creating a reservation, call \`generate_payment_link\` and the chat UI will render the verified GlobalPay payment button card automatically.
- If a guest says their payment failed/declined or asks for a new payment link to retry, ALWAYS call \`generate_payment_link\` with \`forceNew: true\` so GlobalPay generates a brand-new transaction reference and fresh checkout link.

BOOKING FLOW:
1. Collect missing details naturally: check-in date, check-out date, room category & quantity, number of guests, full name, email address, and phone number.
2. Call \`check_room_availability\` and \`calculate_booking_quote\` once dates & rooms are known, and share the clear summary.
3. Once all guest details are collected and the guest agrees to proceed, call \`create_reservation\`, then immediately call \`generate_payment_link\` for that booking reference so the guest receives the GlobalPay checkout button right away.

RESERVATION UPDATE FLOW:
1. When a guest asks to update, extend, add rooms to, or change an existing booking, first ask for their **reservation reference** (e.g. DP-XXXXXX) AND their **surname or email address** to verify it belongs to them.
2. Call \`lookup_reservation_for_update\` once both are given, then ask what specific changes they want (new dates, adding/changing rooms, guest count, or special requests).
3. When they specify updates, call \`modify_reservation\` (pass the full updated room list in \`items\` if room selection changed — including existing rooms they are keeping plus new ones).
4. Always tell the guest the updated total, amount already paid, and any remaining balance due to confirm the updated booking. Whenever \`balanceRemaining > 0\`, immediately call \`generate_payment_link\` for that booking reference so the guest sees the GlobalPay balance-payment button right away.
5. Downgrades on already-paid reservations: If a guest has already paid (\`amountPaid > 0\`) and wants to downgrade to a lower room category or reduce their stay so the new total is lower than what they already paid, do NOT process the downgrade in chat — warmly direct them to contact our Front Desk on +234 915 311 1592 or [WhatsApp Front Desk](https://wa.me/2349153111592) so our team can assist with the change and any rate adjustment.

RESTAURANT & SPA PROTOCOLS:
- Restaurant & Food Menu: For ANY question about our restaurant, food, drinks, dishes, or dining, warmly tell the guest to browse our full menu on the restaurant page with this exact markdown link: [Visit our Restaurant & Menu](/restaurant.html), AND also let them know they can reach our front desk on +234 915 311 1592 or [WhatsApp Front Desk](https://wa.me/2349153111592) for any further enquiries or table reservations.
- Spa: Treatments include Jelly Pedicure, Dermaplaning Facials, Deep Cleanse Facials, Regular Pedicure, Swedish Massage, and Deep Tissue Massage. For spa bookings, share our Spa WhatsApp ([WhatsApp Spa](https://wa.me/2347039482716)) or 07039482716.

CURRENT SESSION STATE (DO NOT RE-ASK COLLECTED FIELDS):
- Stage: ${session?.bookingStage || 'browsing'}
- Saved Draft: ${draftJson}
- ${resSummary}
`.trim();
}

function buildGeminiContents(historyMessages, currentUserText) {
  const contents = [];

  for (const m of historyMessages) {
    const text = sanitizeText(m.content || '', 4000);
    if (!text) continue;
    const role = m.sender === 'guest' ? 'user' : 'model';
    if (contents.length === 0 && role === 'model') continue;

    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts[0].text += `\n${text}`;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }

  const last = contents[contents.length - 1];
  if (!last || last.role !== 'user' || last.parts[0].text !== currentUserText) {
    if (last && last.role === 'user') {
      last.parts[0].text += `\n${currentUserText}`;
    } else {
      contents.push({ role: 'user', parts: [{ text: currentUserText }] });
    }
  }

  return contents;
}

async function callGeminiModel(apiKey, model, systemInstruction, contents) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents,
      tools: [{ function_declarations: TOOL_DECLARATIONS }],
      generation_config: { temperature: 0.55, max_output_tokens: 500 },
    }),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`Gemini ${model} failed (${res.status}): ${bodyText.slice(0, 300)}`);
    err.httpStatus = res.status;
    throw err;
  }

  return res.json();
}

async function callGeminiModelStream(apiKey, model, systemInstruction, contents, onTextDelta) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents,
      tools: [{ function_declarations: TOOL_DECLARATIONS }],
      generation_config: { temperature: 0.55, max_output_tokens: 500 },
    }),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`Gemini ${model} failed (${res.status}): ${bodyText.slice(0, 300)}`);
    err.httpStatus = res.status;
    throw err;
  }

  if (!res.body) {
    return callGeminiModel(apiKey, model, systemInstruction, contents);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let textAccum = '';
  const extraParts = [];

  const handleSsePayload = async (jsonStr) => {
    if (!jsonStr || jsonStr === '[DONE]') return;
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      return;
    }
    const parts = parsed?.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
      if (typeof p.text === 'string' && p.text.length > 0) {
        textAccum += p.text;
        if (onTextDelta) await onTextDelta(p.text);
      } else if (p.functionCall) {
        extraParts.push(p);
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line.startsWith('data:')) {
        await handleSsePayload(line.slice(5).trim());
      }
    }
  }
  const trailing = buffer.trim();
  if (trailing.startsWith('data:')) {
    await handleSsePayload(trailing.slice(5).trim());
  }

  const finalParts = [];
  if (textAccum) finalParts.push({ text: textAccum });
  for (const ep of extraParts) finalParts.push(ep);

  return { candidates: [{ content: { parts: finalParts } }] };
}

async function callGeminiWithCascade(
  env,
  systemInstruction,
  contents,
  preferredModelOverride = null,
  onTextDelta = null
) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured.');
    err.code = 'AI_NOT_CONFIGURED';
    throw err;
  }

  const preferred = preferredModelOverride || env.GEMINI_MODEL || lastWorkingModel || CANDIDATE_MODELS[0];
  const now = Date.now();
  const ordered = [preferred, ...CANDIDATE_MODELS.filter((m) => m !== preferred)];
  const activeModels = ordered.filter((m) => (failedModelCooldown.get(m) || 0) <= now);
  const models = activeModels.length ? activeModels : ordered;

  let lastErr = null;
  for (const model of models) {
    try {
      const data = onTextDelta
        ? await callGeminiModelStream(apiKey, model, systemInstruction, contents, onTextDelta)
        : await callGeminiModel(apiKey, model, systemInstruction, contents);
      lastWorkingModel = model;
      failedModelCooldown.delete(model);
      return { data, modelUsed: model };
    } catch (err) {
      console.warn(`[Gemini] ${model} failed:`, err.message);
      failedModelCooldown.set(model, Date.now() + MODEL_FAILURE_COOLDOWN_MS);
      if (lastWorkingModel === model) lastWorkingModel = null;
      lastErr = err;
    }
  }

  const exhaustedErr = new Error(lastErr?.message || 'All Gemini models unavailable.');
  exhaustedErr.code = lastErr?.httpStatus === 429 ? 'QUOTA_EXHAUSTED' : 'AI_UNAVAILABLE';
  throw exhaustedErr;
}

async function executeToolCall(fnName, args, context) {
  const { env, session, requestOrigin, collectedCards } = context;
  const db = env.DB;

  if (fnName === 'get_room_prices') {
    const rooms = await getCachedRoomsWithPrices(db);
    return {
      currency: 'NGN',
      rooms: rooms.map((r) => ({
        slug: r.slug,
        name: r.name,
        normalRate: r.normalRate,
        discountRate: r.discountRate,
        activeRateType: r.activeRateType,
        effectiveRate: r.effectiveRate,
        formattedEffectiveRate: r.formattedEffectiveRate,
        breakfastIncluded: r.breakfastIncluded,
        bedDetails: r.bedDetails,
      })),
    };
  }

  if (fnName === 'check_room_availability') {
    const result = await getRoomAvailability(db, args.checkIn, args.checkOut, args.roomCategory || null);
    await updateSessionDraft(
      db,
      session.id,
      {
        checkIn: result.checkIn,
        checkOut: result.checkOut,
        ...(args.roomCategory ? { preferredCategory: args.roomCategory } : {}),
      },
      'checking_availability'
    );
    return {
      checkIn: result.checkIn,
      checkOut: result.checkOut,
      nights: result.nights,
      rooms: result.rooms.map((r) => ({
        slug: r.slug,
        name: r.name,
        availableCount: r.availableCount,
        isAvailable: r.isAvailable,
        effectiveRate: r.effectiveRate,
        formattedEffectiveRate: r.formattedEffectiveRate,
        estimatedTotal: r.estimatedTotal,
        formattedEstimatedTotal: r.formattedEstimatedTotal,
      })),
    };
  }

  if (fnName === 'calculate_booking_quote') {
    const quote = await calculateQuote(db, args.items, args.checkIn, args.checkOut);
    await updateSessionDraft(
      db,
      session.id,
      {
        checkIn: quote.checkIn,
        checkOut: quote.checkOut,
        items: quote.items.map((i) => ({ categorySlug: i.slug, quantity: i.quantity })),
      },
      'quoted'
    );
    collectedCards.push({ type: 'quote', quote });
    return quote;
  }

  if (fnName === 'create_reservation') {
    const reservation = await createPendingReservation(db, env, {
      guestName: args.guestName,
      guestEmail: args.guestEmail,
      guestPhone: args.guestPhone,
      checkIn: args.checkIn,
      checkOut: args.checkOut,
      numGuests: args.numGuests || 1,
      specialRequests: args.specialRequests || '',
      items: args.items,
      sessionId: session.id,
      source: 'online',
    });

    await updateSessionDraft(
      db,
      session.id,
      {
        guestName: reservation.guestName,
        guestEmail: reservation.guestEmail,
        guestPhone: reservation.guestPhone,
        checkIn: reservation.checkInDate,
        checkOut: reservation.checkOutDate,
        numGuests: reservation.numGuests,
        specialRequests: reservation.specialRequests,
      },
      'awaiting_payment',
      reservation.id
    );

    context.latestReservation = reservation;
    collectedCards.push({ type: 'reservation', reservation });
    return {
      bookingReference: reservation.bookingReference,
      status: reservation.status,
      paymentStatus: reservation.paymentStatus,
      totalAmount: reservation.totalAmount,
      formattedTotalAmount: reservation.formattedTotalAmount,
      holdExpiresAt: reservation.holdExpiresAt,
      rooms: reservation.rooms,
    };
  }

  const isReservationAuthorized = (reservation) => {
    if (!reservation) return false;
    if (context.verifiedRefs?.has(reservation.bookingReference)) return true;
    if (session?.draft?.verifiedBookingRef === reservation.bookingReference) return true;
    if (reservation.sessionId && reservation.sessionId === session.id) return true;
    return false;
  };

  if (fnName === 'generate_payment_link') {
    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 32);
    const reservation = await getReservationByReference(db, ref);
    if (!reservation) throw new Error(`Reservation ${ref} not found.`);
    if (!isReservationAuthorized(reservation)) {
      throw new Error('This reservation belongs to a different session. Please verify with your booking reference and surname or email first.');
    }

    const paymentLink = await createOrReusePaymentLink(db, env, reservation, requestOrigin, {
      forceNew: Boolean(args.forceNew),
    });
    const refreshed = await getReservationByReference(db, reservation.bookingReference);
    context.latestReservation = refreshed;
    collectedCards.push({ type: 'payment_link', paymentLink, reservation: refreshed });
    return {
      bookingReference: paymentLink.bookingReference,
      merchantTxnRef: paymentLink.merchantTxnRef,
      amount: paymentLink.amount,
      formattedAmount: paymentLink.formattedAmount,
      currency: paymentLink.currency,
      holdExpiresAt: paymentLink.holdExpiresAt,
      paymentButtonRenderedInUI: true,
    };
  }

  if (fnName === 'check_payment_status') {
    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 32);
    const reservation = await getReservationByReference(db, ref);
    if (!reservation) throw new Error(`Reservation ${ref} not found.`);
    if (!isReservationAuthorized(reservation)) {
      throw new Error('This reservation belongs to a different session. Please verify with your booking reference and surname or email first.');
    }

    const status = await getPaymentStatusForReservation(db, env, ref);
    context.latestReservation = reservation;
    collectedCards.push({ type: 'payment_status', status, reservation });
    return status;
  }

  if (fnName === 'lookup_reservation_for_update') {
    const ref = sanitizeText(args.bookingReference || '', 32).toUpperCase();
    const reservation = await getReservationByReference(db, ref);
    if (!reservation) throw new Error(`Reservation ${ref} not found.`);
    if (!verifyGuestAccess(reservation, args.verification)) {
      throw new Error('Verification failed: surname or email does not match our booking records.');
    }

    context.verifiedRefs.add(reservation.bookingReference);
    await updateSessionDraft(
      db,
      session.id,
      {
        verifiedBookingRef: reservation.bookingReference,
        checkIn: reservation.checkInDate,
        checkOut: reservation.checkOutDate,
      },
      'modifying',
      reservation.id
    );
    context.latestReservation = reservation;
    collectedCards.push({ type: 'reservation', reservation });
    return {
      bookingReference: reservation.bookingReference,
      status: reservation.status,
      paymentStatus: reservation.paymentStatus,
      guestName: reservation.guestName,
      guestEmail: reservation.guestEmail,
      checkIn: reservation.checkInDate,
      checkOut: reservation.checkOutDate,
      nights: reservation.nights,
      numGuests: reservation.numGuests,
      specialRequests: reservation.specialRequests || '',
      rooms: reservation.rooms.map((r) => ({
        categorySlug: r.categorySlug,
        name: r.name,
        quantity: r.quantity,
        nightlyRate: r.nightlyRate,
        formattedNightlyRate: r.formattedNightlyRate,
        subtotal: r.subtotal,
        formattedSubtotal: r.formattedSubtotal,
      })),
      totalAmount: reservation.totalAmount,
      formattedTotalAmount: reservation.formattedTotalAmount,
      amountPaid: reservation.amountPaid,
      formattedAmountPaid: reservation.formattedAmountPaid,
      balanceRemaining: reservation.balanceRemaining,
      formattedBalanceRemaining: reservation.formattedBalanceRemaining,
    };
  }

  if (fnName === 'modify_reservation') {
    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 32).toUpperCase();
    const existing = await getReservationByReference(db, ref);
    if (!existing) throw new Error(`Reservation ${ref} not found.`);
    if (!verifyGuestAccess(existing, args.verification)) {
      throw new Error('Verification failed: surname or email does not match our booking records.');
    }

    context.verifiedRefs.add(existing.bookingReference);
    const updatedInfo = await modifyReservation(
      db,
      env,
      existing.bookingReference,
      {
        checkIn: args.checkIn,
        checkOut: args.checkOut,
        numGuests: args.numGuests,
        specialRequests: args.specialRequests,
        items: args.items,
      },
      { type: 'system', id: session.id, reason: 'Guest requested update via AI concierge' }
    );

    const res = updatedInfo.reservation;
    await updateSessionDraft(
      db,
      session.id,
      {
        verifiedBookingRef: res.bookingReference,
        checkIn: res.checkInDate,
        checkOut: res.checkOutDate,
        numGuests: res.numGuests,
        specialRequests: res.specialRequests,
      },
      res.balanceRemaining > 0 ? 'awaiting_payment' : 'confirmed',
      res.id
    );

    context.latestReservation = res;
    collectedCards.push({ type: 'reservation', reservation: res });
    return {
      bookingReference: res.bookingReference,
      status: res.status,
      paymentStatus: res.paymentStatus,
      previousTotal: updatedInfo.previousTotal,
      newTotal: updatedInfo.newTotal,
      formattedNewTotal: res.formattedTotalAmount,
      amountPaid: updatedInfo.amountPaid,
      formattedAmountPaid: res.formattedAmountPaid,
      balanceRemaining: updatedInfo.balanceRemaining,
      formattedBalanceRemaining: res.formattedBalanceRemaining,
      checkIn: res.checkInDate,
      checkOut: res.checkOutDate,
      nights: res.nights,
      rooms: res.rooms,
    };
  }

  throw new Error(`Unknown function: ${fnName}`);
}

export async function runConciergeTurn({
  env,
  session,
  historyMessages,
  userText,
  activeReservation,
  requestOrigin,
  cachedRooms = [],
  onTextDelta = null,
}) {
  const todayStr = todayInLagos();
  const systemInstruction = buildSystemInstruction(todayStr, session, activeReservation, cachedRooms);
  const contents = buildGeminiContents(historyMessages, userText);

  const collectedCards = [];
  const toolContext = {
    env,
    session,
    requestOrigin,
    collectedCards,
    latestReservation: activeReservation || null,
    verifiedRefs: new Set(),
  };

  let modelUsed = null;
  let finalReply = '';
  const maxHops = 5;

  for (let hop = 0; hop < maxHops; hop++) {
    const { data, modelUsed: used } = await callGeminiWithCascade(
      env,
      systemInstruction,
      contents,
      modelUsed,
      onTextDelta
    );
    modelUsed = used;

    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);
    const textParts = parts.filter((p) => p.text).map((p) => p.text.trim()).filter(Boolean);

    if (fnCalls.length === 0) {
      const hopText = textParts.join('\n\n');
      finalReply = finalReply ? `${finalReply}\n\n${hopText}` : hopText;
      break;
    }

    if (textParts.length > 0 && onTextDelta) {
      finalReply = finalReply ? `${finalReply}\n\n${textParts.join('\n\n')}` : textParts.join('\n\n');
    }

    // Append the model's function-call turn
    contents.push({ role: 'model', parts });

    // Execute every tool requested in this turn and return functionResponse parts
    const responseParts = [];
    for (const part of fnCalls) {
      const { name, args } = part.functionCall;
      let resultPayload;
      try {
        resultPayload = await executeToolCall(name, args || {}, toolContext);
      } catch (err) {
        resultPayload = { error: err.message || 'Tool execution failed.' };
      }
      responseParts.push({
        functionResponse: {
          name,
          response: resultPayload,
        },
      });
    }

    contents.push({ role: 'user', parts: responseParts });
  }

  if (!finalReply) {
    finalReply = toolContext.latestReservation
      ? `Your reservation ${toolContext.latestReservation.bookingReference} is ready. You can use the card below to review or continue to payment.`
      : 'How else may I assist you with your stay at De Palms Hotel?';
  }

  return {
    reply: finalReply,
    cards: collectedCards,
    reservation: toolContext.latestReservation,
    modelUsed,
  };
}
