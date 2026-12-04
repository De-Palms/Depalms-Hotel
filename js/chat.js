/**
 * ══════════════════════════════════════════════════════════════
 * DE PALMS HOTEL — AI CONCIERGE CHAT WIDGET (D1-BACKED)
 * ──────────────────────────────────────────────────────────────
 * • Authoritative server-side persistence via D1 (/api/chat/*)
 * • localStorage used strictly as a fast render cache
 * • Structured quote, reservation & verified GlobalPay payment cards
 * • Non-AI guided booking fallback when Gemini is unavailable
 * ══════════════════════════════════════════════════════════════
 */
(() => {
  'use strict';

  const CHAT_ENDPOINT = '/api/chat/message';
  const SESSION_ENDPOINT = '/api/chat/session';
  const MESSAGES_ENDPOINT = '/api/chat/messages';
  const ROOMS_PRICES_ENDPOINT = '/api/rooms/prices';
  const AVAILABILITY_ENDPOINT = '/api/rooms/availability';
  const QUOTE_ENDPOINT = '/api/reservations/quote';
  const RESERVATIONS_ENDPOINT = '/api/reservations';
  const CACHE_KEY = 'dp_chat_cache_v4';

  const WELCOME_TEXT =
    'Hey there! Welcome to De Palms Hotel Port Harcourt 👋\n\nI’m here if you’d like to chat about our rooms, dining, or anything about your stay—and whenever you’re ready, I can check live availability and help you book right here.';

  /* ─── State ─────────────────────────────────────────────── */

  let chatHistory = [];
  let currentSession = null;
  let activeReservation = null;
  let cachedRooms = [];
  let isWaiting = false;
  let isOpen = false;
  let greetPopTimer = null;

  /* ─── SVG Icons ─────────────────────────────────────────── */

  const ICON = {
    chat: '<svg class="dp-icon-chat" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
    close: '<svg class="dp-icon-close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    minus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    restart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
    whatsapp: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.04 2c-5.46 0-9.91 4.45-9.91 9.91 0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2m.01 1.67c2.2 0 4.26.86 5.82 2.42a8.23 8.23 0 0 1 2.41 5.83c0 4.54-3.7 8.24-8.24 8.24-1.45 0-2.87-.38-4.12-1.1l-.3-.17-3.12.82.83-3.04-.19-.3a8.21 8.21 0 0 1-1.26-4.44c0-4.54 3.7-8.24 8.24-8.24m4.52 11.66c-.25-.13-1.47-.72-1.7-.81-.23-.08-.39-.13-.56.13-.17.25-.64.81-.79.97-.14.17-.29.19-.54.06-.25-.13-1.06-.39-2.02-1.25-.75-.67-1.26-1.5-1.4-1.75-.15-.25-.02-.39.11-.51.11-.11.25-.29.38-.44.12-.14.17-.25.25-.42.08-.17.04-.31-.02-.44-.06-.13-.56-1.35-.77-1.85-.2-.49-.4-.42-.56-.43h-.47c-.17 0-.44.06-.67.31-.23.25-.88.86-.88 2.1 0 1.23.9 2.43 1.02 2.6.13.16 1.77 2.7 4.28 3.79.6.26 1.07.41 1.44.53.6.19 1.15.17 1.58.1.48-.07 1.47-.6 1.68-1.18.21-.58.21-1.07.15-1.18-.06-.11-.22-.18-.47-.3z"/></svg>',
    checkDouble: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L7 17l-5-5"/><path d="M22 10l-7.5 7.5-1.5-1.5"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><circle cx="12" cy="3" r="1" fill="currentColor"/></svg>',
  };

  /* ─── Helpers ────────────────────────────────────────────── */

  function esc(text) {
    const d = document.createElement('div');
    d.textContent = text == null ? '' : String(text);
    return d.innerHTML;
  }

  function timeStr(isoStr) {
    const dt = isoStr ? new Date(isoStr.includes('T') ? isoStr : `${isoStr}Z`) : new Date();
    if (isNaN(dt.getTime())) {
      return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function sessionDateStr() {
    const now = new Date();
    const t = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
    return `TODAY • ${t} GMT+1`;
  }

  function formatNaira(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n)) return '₦0';
    return `₦${Math.round(n).toLocaleString('en-NG')}`;
  }

  /* ─── Local Render Cache (Not Source of Truth) ──────────── */

  function loadRenderCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      return Array.isArray(data?.history) ? data.history : null;
    } catch {
      return null;
    }
  }

  function saveRenderCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        history: chatHistory.slice(-40),
        cachedAt: Date.now(),
      }));
    } catch { /* ignore quota errors */ }
  }

  /* ─── Inject Widget HTML ────────────────────────────────── */

  function injectWidget() {
    const root = document.createElement('div');
    root.id = 'dp-chat-root';
    root.setAttribute('data-lenis-prevent', 'true');

    root.innerHTML = `
      <div class="dp-greet-pop is-hidden" id="dp-greet-pop" role="alert">
        <button class="dp-greet-close" id="dp-greet-close" aria-label="Close greeting">×</button>
        <div class="dp-greet-body">
          <div class="dp-greet-avatar">
            ${ICON.bell}
            <div class="dp-avatar-pip"></div>
          </div>
          <div class="dp-greet-content">
            <div class="dp-greet-title">De Palms Concierge</div>
            <div class="dp-greet-msg">Warm welcome to De Palms Hotel Port Harcourt! Check room availability or book directly in chat.</div>
          </div>
        </div>
      </div>

      <button class="dp-launcher" id="dp-launcher" aria-label="Open De Palms Hotel Live Concierge Chat">
        <div class="dp-launcher-pip" title="Online"></div>
        ${ICON.chat}
        ${ICON.close}
      </button>

      <div class="dp-card" id="dp-card" role="dialog" aria-modal="true" aria-label="De Palms Concierge Chat" data-lenis-prevent="true">
        <div class="dp-header">
          <div class="dp-header-brand" id="dp-header-brand" title="De Palms Hotel Port Harcourt">
            <div class="dp-header-avatar">
              ${ICON.bell}
              <div class="dp-avatar-pip"></div>
            </div>
            <div class="dp-header-info">
              <h3>De Palms Concierge</h3>
              <p>ONLINE • PORT HARCOURT</p>
            </div>
          </div>
          <div class="dp-header-actions">
            <a href="tel:+2349153111592" class="dp-header-btn" title="Call Front Desk (+234 915 311 1592)">
              ${ICON.phone}
            </a>
            <a href="https://wa.me/2349153111592?text=Hello%20De%20Palms%2C%20I%20would%20like%20to%20inquire%20about%20a%20reservation." target="_blank" rel="noopener noreferrer" class="dp-header-btn" title="Open in WhatsApp">
              ${ICON.whatsapp}
            </a>
            <button class="dp-header-btn" id="dp-restart" title="Start fresh conversation">
              ${ICON.restart}
            </button>
            <button class="dp-header-btn" id="dp-minimize" title="Minimize chat">
              ${ICON.minus}
            </button>
            <button class="dp-header-btn" id="dp-close-btn" title="Close chat">
              ${ICON.close}
            </button>
          </div>
        </div>

        <div class="dp-messages" id="dp-messages" data-lenis-prevent="true">
          <div class="dp-date-badge">
            <span id="dp-session-date">${sessionDateStr()}</span>
          </div>
        </div>

        <div class="dp-chips-bar" id="dp-chips-bar">
          <button type="button" class="dp-chip-btn" data-text="What rooms and prices are currently available?">ROOM RATES</button>
          <button type="button" class="dp-chip-btn" data-text="I would like to check room availability and book a stay.">BOOK A ROOM</button>
          <button type="button" class="dp-chip-btn" data-text="What is your check-in and check-out policy?">CHECK-IN INFO</button>
        </div>

        <form class="dp-input-bar" id="dp-chat-form">
          <div class="dp-input-row">
            <input
              type="text"
              class="dp-chat-input"
              id="dp-chat-input"
              placeholder="Ask about rooms, dates, or booking..."
              autocomplete="off"
            />
            <button type="submit" class="dp-send-btn" id="dp-send" title="Transmit message" aria-label="Send">
              ${ICON.send}
            </button>
          </div>
          <div class="dp-input-micro">
            <span>PRESS [ENTER] TO SEND</span>
            <span>D1 PERSISTED CONCIERGE</span>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(root);
  }

  /* ─── DOM References ────────────────────────────────────── */

  let $root, $launcher, $greetPop, $greetClose, $card;
  let $minimize, $closeBtn, $restart, $messages, $chatForm, $chatInput, $sendBtn;

  function bindDOM() {
    $root       = document.getElementById('dp-chat-root');
    $launcher   = document.getElementById('dp-launcher');
    $greetPop   = document.getElementById('dp-greet-pop');
    $greetClose = document.getElementById('dp-greet-close');
    $card       = document.getElementById('dp-card');
    $minimize   = document.getElementById('dp-minimize');
    $closeBtn   = document.getElementById('dp-close-btn');
    $restart    = document.getElementById('dp-restart');
    $messages   = document.getElementById('dp-messages');
    $chatForm   = document.getElementById('dp-chat-form');
    $chatInput  = document.getElementById('dp-chat-input');
    $sendBtn    = document.getElementById('dp-send');
  }

  /* ─── Scroll Isolation ──────────────────────────────────── */

  function setupScrollIsolation() {
    if (!$card || !$messages) return;
    $card.addEventListener('wheel', (e) => {
      e.stopPropagation();
      const maxScroll = $messages.scrollHeight - $messages.clientHeight;
      if (maxScroll > 0) $messages.scrollTop += e.deltaY;
      e.preventDefault();
    }, { passive: false });
    $card.addEventListener('touchmove', (e) => e.stopPropagation(), { passive: true });
  }

  function toggleWidget(forceState) {
    isOpen = typeof forceState === 'boolean' ? forceState : !isOpen;
    if (isOpen) {
      $card.classList.add('is-open');
      $launcher.classList.add('is-open');
      if ($greetPop) $greetPop.classList.add('is-hidden');
      setTimeout(() => {
        if ($chatInput) $chatInput.focus();
        $messages.scrollTop = $messages.scrollHeight;
      }, 200);
    } else {
      $card.classList.remove('is-open');
      $launcher.classList.remove('is-open');
    }
  }

  /* ─── Structured Verified Cards ─────────────────────────── */

  function renderQuoteCard(quote) {
    if (!quote || !Array.isArray(quote.items)) return '';
    const lines = quote.items
      .map(
        (i) => `
          <div class="dp-struct-line">
            <span>${esc(i.quantity)}× ${esc(i.name)} (${esc(i.nights)} night${i.nights > 1 ? 's' : ''})</span>
            <strong>${esc(i.formattedSubtotal)}</strong>
          </div>`
      )
      .join('');

    return `
      <div class="dp-struct-card">
        <div class="dp-struct-head">
          <span class="dp-struct-title">Booking Quote</span>
          <span class="dp-struct-badge">${esc(quote.nights)} NIGHT${quote.nights > 1 ? 'S' : ''}</span>
        </div>
        <div class="dp-struct-grid">
          <div>
            <span class="dp-struct-field-label">CHECK-IN</span>
            <span class="dp-struct-field-val">${esc(quote.checkIn)}</span>
          </div>
          <div>
            <span class="dp-struct-field-label">CHECK-OUT</span>
            <span class="dp-struct-field-val">${esc(quote.checkOut)}</span>
          </div>
        </div>
        <div class="dp-struct-lines">${lines}</div>
        <div class="dp-struct-total">
          <span>TOTAL</span>
          <span>${esc(quote.formattedTotalAmount)}</span>
        </div>
      </div>
    `;
  }

  function renderReservationCard(res, paymentLink) {
    if (!res) return '';
    const status = String(res.status || 'pending_payment').toUpperCase().replace(/_/g, ' ');
    const payStatus = String(res.paymentStatus || 'not_started').toUpperCase().replace(/_/g, ' ');
    const badgeCls =
      res.status === 'confirmed'
        ? 'dp-struct-badge'
        : res.status === 'expired' || res.status === 'cancelled'
          ? 'dp-struct-badge dp-struct-badge--danger'
          : 'dp-struct-badge dp-struct-badge--warn';

    const roomLines = (res.rooms || [])
      .map(
        (r) => `
          <div class="dp-struct-line">
            <span>${esc(r.quantity)}× ${esc(r.name)}</span>
            <strong>${esc(r.formattedSubtotal)}</strong>
          </div>`
      )
      .join('');

    const checkoutUrl = paymentLink?.checkoutUrl || res.latestPayment?.checkoutUrl || '';
    const hasPartialPaid = Number(res.amountPaid || 0) > 0 && Number(res.balanceRemaining || 0) > 0;
    const canPay = Boolean(checkoutUrl) && (res.status === 'pending_payment' || Number(res.balanceRemaining || 0) > 0);

    const payLabel = hasPartialPaid
      ? `PAY REMAINING BALANCE (${esc(res.formattedBalanceRemaining)}) →`
      : 'PROCEED TO GLOBALPAY PAYMENT →';

    const payAction = canPay
      ? `<a class="dp-pay-btn" href="${esc(checkoutUrl)}" target="_blank" rel="noopener noreferrer">${payLabel}</a>`
      : '';

    const balanceRows = hasPartialPaid
      ? `
          <div>
            <span class="dp-struct-field-label">AMOUNT PAID</span>
            <span class="dp-struct-field-val">${esc(res.formattedAmountPaid)}</span>
          </div>
          <div>
            <span class="dp-struct-field-label">BALANCE DUE</span>
            <span class="dp-struct-field-val" style="color:#92400e;">${esc(res.formattedBalanceRemaining)}</span>
          </div>`
      : '';

    return `
      <div class="dp-struct-card" data-res-card="${esc(res.bookingReference)}">
        <div class="dp-struct-head">
          <span class="dp-struct-title">REF: ${esc(res.bookingReference)}</span>
          <span class="${badgeCls}">${esc(status)}</span>
        </div>
        <div class="dp-struct-grid">
          <div>
            <span class="dp-struct-field-label">GUEST</span>
            <span class="dp-struct-field-val">${esc(res.guestName)}</span>
          </div>
          <div>
            <span class="dp-struct-field-label">PAYMENT</span>
            <span class="dp-struct-field-val">${esc(payStatus)}</span>
          </div>
          <div>
            <span class="dp-struct-field-label">CHECK-IN</span>
            <span class="dp-struct-field-val">${esc(res.checkInDate)}</span>
          </div>
          <div>
            <span class="dp-struct-field-label">CHECK-OUT</span>
            <span class="dp-struct-field-val">${esc(res.checkOutDate)}</span>
          </div>
          ${balanceRows}
        </div>
        ${roomLines ? `<div class="dp-struct-lines">${roomLines}</div>` : ''}
        <div class="dp-struct-total">
          <span>TOTAL BILL</span>
          <span>${esc(res.formattedTotalAmount)}</span>
        </div>
        <div class="dp-struct-actions">
          ${payAction}
          <button type="button" class="dp-status-btn" data-refresh-status="${esc(res.bookingReference)}">CHECK PAYMENT STATUS ↻</button>
        </div>
        ${res.status === 'pending_payment' ? '<div class="dp-struct-note">Room inventory is held for 30 minutes while awaiting payment verification.</div>' : ''}
      </div>
    `;
  }

  function renderCardsHtml(cards) {
    if (!Array.isArray(cards) || cards.length === 0) return '';

    // Avoid rendering duplicate reservation card if payment_link card in same turn already carries the updated reservation
    const hasPaymentLinkCard = cards.some((c) => c.type === 'payment_link' && c.reservation);

    return cards
      .map((card) => {
        if (card.type === 'quote') return renderQuoteCard(card.quote);
        if (card.type === 'reservation') {
          if (hasPaymentLinkCard) return '';
          return renderReservationCard(card.reservation, null);
        }
        if (card.type === 'payment_link') {
          return renderReservationCard(card.reservation || activeReservation, card.paymentLink);
        }
        if (card.type === 'payment_status') {
          return renderReservationCard(card.reservation || activeReservation, null);
        }
        return '';
      })
      .join('');
  }

  /* ─── Inline Non-AI Guided Fallback (SRS §7.3) ──────────── */

  async function ensureRoomsLoaded() {
    if (cachedRooms.length > 0) return cachedRooms;
    try {
      const res = await fetch(ROOMS_PRICES_ENDPOINT, { headers: { Accept: 'application/json' } });
      if (res.ok) {
        const payload = await res.json();
        cachedRooms = (payload.rooms || []).filter((r) => r.isActive);
      }
    } catch { /* ignore */ }
    return cachedRooms;
  }

  function renderGuidedFallbackCard(rooms, reservation, draft) {
    const wrapper = document.createElement('div');
    wrapper.className = 'dp-msg dp-msg--ai';

    if (reservation && reservation.status === 'pending_payment') {
      wrapper.innerHTML = `
        <div class="dp-fallback-box">
          <div class="dp-fallback-title">Guided Booking Recovery (Direct Mode)</div>
          ${renderReservationCard(reservation, null)}
        </div>
      `;
      $messages.appendChild(wrapper);
      $messages.scrollTop = $messages.scrollHeight;
      return;
    }

    const roomOptions = (rooms || [])
      .map((r) => {
        const selected = draft?.preferredCategory === r.slug ? ' selected' : '';
        return `<option value="${esc(r.slug)}"${selected}>${esc(r.name)} — ${esc(r.formattedEffectiveRate)}/night</option>`;
      })
      .join('') || '<option value="super-deluxe">Super Deluxe Room</option>';

    const buildRoomRowHtml = (removable = false) => `
      <div class="dp-fallback-room-row">
        <select class="dp-fallback-input" name="categorySlug" required>${roomOptions}</select>
        <input class="dp-fallback-input" type="number" name="quantity" min="1" max="10" value="1" required aria-label="Room count" />
        ${removable ? '<button type="button" class="dp-status-btn" data-remove-room-row aria-label="Remove room">×</button>' : '<span></span>'}
      </div>
    `;

    wrapper.innerHTML = `
      <div class="dp-fallback-box">
        <div class="dp-fallback-title">Guided Booking (Direct Mode — No AI Needed)</div>
        <form class="dp-fallback-form" data-guided-form>
          <div class="dp-fallback-field">
            <label>Rooms (Category &amp; Count)</label>
            <div class="dp-fallback-room-rows" data-room-rows>
              ${buildRoomRowHtml(false)}
            </div>
            <button type="button" class="dp-status-btn" data-add-room-row style="margin-top:6px;">+ ADD ANOTHER ROOM CATEGORY</button>
          </div>
          <div class="dp-fallback-row">
            <div class="dp-fallback-field">
              <label>Check-in</label>
              <input class="dp-fallback-input" type="date" name="checkIn" value="${esc(draft?.checkIn || '')}" required />
            </div>
            <div class="dp-fallback-field">
              <label>Check-out</label>
              <input class="dp-fallback-input" type="date" name="checkOut" value="${esc(draft?.checkOut || '')}" required />
            </div>
          </div>
          <div class="dp-fallback-field">
            <label>Total Guests</label>
            <input class="dp-fallback-input" type="number" name="numGuests" min="1" max="20" value="${esc(draft?.numGuests || 1)}" required />
          </div>
          <div class="dp-fallback-field">
            <label>Full Name</label>
            <input class="dp-fallback-input" type="text" name="guestName" value="${esc(draft?.guestName || '')}" placeholder="Guest full name" required />
          </div>
          <div class="dp-fallback-row">
            <div class="dp-fallback-field">
              <label>Email</label>
              <input class="dp-fallback-input" type="email" name="guestEmail" value="${esc(draft?.guestEmail || '')}" placeholder="name@email.com" required />
            </div>
            <div class="dp-fallback-field">
              <label>Phone</label>
              <input class="dp-fallback-input" type="tel" name="guestPhone" value="${esc(draft?.guestPhone || '')}" placeholder="080..." required />
            </div>
          </div>
          <div class="dp-fallback-msg" data-guided-status hidden></div>
          <button type="button" class="dp-status-btn" data-guided-check>CHECK AVAILABILITY &amp; QUOTE</button>
          <button type="submit" class="dp-pay-btn">CREATE RESERVATION &amp; GET PAYMENT LINK →</button>
        </form>
      </div>
    `;

    const form = wrapper.querySelector('[data-guided-form]');
    const rowsContainer = wrapper.querySelector('[data-room-rows]');
    const addRoomBtn = wrapper.querySelector('[data-add-room-row]');
    const statusEl = wrapper.querySelector('[data-guided-status]');
    const checkBtn = wrapper.querySelector('[data-guided-check]');

    const collectItems = () =>
      Array.from(rowsContainer.querySelectorAll('.dp-fallback-room-row')).map((row) => ({
        categorySlug: row.querySelector('select[name="categorySlug"]').value,
        quantity: Number(row.querySelector('input[name="quantity"]').value || 1),
      }));

    addRoomBtn.addEventListener('click', () => {
      rowsContainer.insertAdjacentHTML('beforeend', buildRoomRowHtml(true));
    });

    rowsContainer.addEventListener('click', (e) => {
      const rmBtn = e.target.closest('[data-remove-room-row]');
      if (rmBtn) rmBtn.closest('.dp-fallback-room-row')?.remove();
    });

    const showStatus = (msg, isErr = false) => {
      statusEl.hidden = false;
      statusEl.textContent = msg;
      statusEl.className = isErr ? 'dp-fallback-msg dp-fallback-msg--err' : 'dp-fallback-msg';
    };

    checkBtn.addEventListener('click', async () => {
      const fd = new FormData(form);
      const checkIn = fd.get('checkIn');
      const checkOut = fd.get('checkOut');
      const items = collectItems();
      if (!checkIn || !checkOut) {
        showStatus('Please choose check-in and check-out dates first.', true);
        return;
      }
      showStatus('Checking live availability...');
      try {
        const res = await fetch(QUOTE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checkIn, checkOut, items }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not check availability.');
        const q = data.quote;
        const summary = q.items.map((i) => `${i.quantity}× ${i.name}`).join(' + ');
        showStatus(`Available: ${summary} · ${q.nights} night(s) = ${q.formattedTotalAmount}`);
      } catch (err) {
        showStatus(err.message, true);
      }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const items = collectItems();
      showStatus('Creating reservation and generating payment link...');
      try {
        const res = await fetch(RESERVATIONS_ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guestName: fd.get('guestName'),
            guestEmail: fd.get('guestEmail'),
            guestPhone: fd.get('guestPhone'),
            checkIn: fd.get('checkIn'),
            checkOut: fd.get('checkOut'),
            numGuests: Number(fd.get('numGuests') || 1),
            items,
            createPaymentLink: true,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to create reservation.');
        activeReservation = data.reservation;
        const cardHtml = renderReservationCard(data.reservation, data.paymentLink);
        appendMessage('assistant', `Reservation ${data.reservation.bookingReference} created. Use the button below to complete payment:`, cardHtml);
      } catch (err) {
        showStatus(err.message, true);
      }
    });

    $messages.appendChild(wrapper);
    $messages.scrollTop = $messages.scrollHeight;
  }

  function buildErrorCard(customMsg) {
    return `
      <div class="dp-error-card">
        <div class="dp-error-header">
          <span>🛎️</span>
          <span>DIRECT FRONT-DESK ASSISTANCE</span>
        </div>
        <div class="dp-error-body">
          <p>${esc(customMsg || 'Our automated concierge is momentarily experiencing network latency. Our front-desk team is available 24/7:')}</p>
          <div class="dp-error-actions">
            <a href="https://wa.me/2349153111592?text=Hello%20De%20Palms%20Hotel%2C%20I%20need%20assistance%20with%20a%20reservation." target="_blank" rel="noopener noreferrer" class="dp-error-btn dp-error-btn--wa">
              ${ICON.whatsapp} CHAT ON WHATSAPP
            </a>
            <a href="tel:+2349153111592" class="dp-error-btn dp-error-btn--call">
              ${ICON.phone} CALL RECEPTION (+234 915 311 1592)
            </a>
          </div>
        </div>
      </div>
    `;
  }

  /* ─── Markdown Parser to Architectural Cards ────────────── */

  function formatAiContent(text) {
    if (!text) return '';
    const safeHrefRe = /^(\/[a-zA-Z0-9._~:/?#@!$&'()*+,;=-]*|https:\/\/wa\.me\/[^\s<>"']+|tel:[+\d-]+|mailto:[^\s<>"']+)$/;
    const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    return paragraphs
      .map((p) => {
        let html = esc(p);
        const anchors = [];
        html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full, label, rawHref) => {
          const cleanHref = rawHref.replace(/&amp;/g, '&').trim();
          const normalized = /^\/restaurant\/?$/i.test(cleanHref) ? '/restaurant.html' : cleanHref;
          if (!safeHrefRe.test(normalized)) return label;
          const isExternal = normalized.startsWith('https://');
          const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
          const idx = anchors.length;
          anchors.push(`<a class="dp-inline-link" href="${esc(normalized)}"${attrs}>${label}</a>`);
          return `\u0000DPLINK_${idx}\u0000`;
        });
        html = html.replace(/(^|[\s(>])(\/restaurant(?:\.html)?)(?=$|[\s.,!?)<])/gi, (m, pre) => {
          const idx = anchors.length;
          anchors.push('<a class="dp-inline-link" href="/restaurant.html">Restaurant &amp; Menu</a>');
          return `${pre}\u0000DPLINK_${idx}\u0000`;
        });
        html = html.replace(/\[\*\*(DP-\d+)\*\*\]/g, '<span class="dp-tag-ref">$1</span>');
        html = html.replace(/\*\*(DP-\d+)\*\*/g, '<span class="dp-tag-ref">$1</span>');
        html = html.replace(/\b(DP-\d{5,})\b/g, '<span class="dp-tag-ref">$1</span>');
        html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        html = html.replace(/\n/g, '<br>');
        html = html.replace(/\u0000DPLINK_(\d+)\u0000/g, (m, i) => anchors[Number(i)] || '');
        return `<div class="dp-msg-card">${html}</div>`;
      })
      .join('');
  }

  /* ─── Message Rendering ─────────────────────────────────── */

  function appendMessage(role, text, extraHtml = '', customTime = '') {
    const isUser = role === 'user' || role === 'guest';
    const div = document.createElement('div');
    div.className = `dp-msg dp-msg--${isUser ? 'user' : 'ai'}`;

    const displayTime = customTime || timeStr();
    const ticksHtml = isUser ? `<span class="dp-bubble-ticks" title="Delivered">${ICON.checkDouble}</span>` : '';

    if (isUser) {
      div.innerHTML = `
        <div class="dp-user-bubble">
          <div>${esc(text).replace(/\n/g, '<br>')}</div>
          <div class="dp-bubble-meta">
            <span>${displayTime}</span>
            ${ticksHtml}
          </div>
        </div>
      `;
    } else {
      const cardsHtml = text ? formatAiContent(text) : '';
      div.innerHTML = `
        ${cardsHtml}
        ${extraHtml || ''}
        <div class="dp-bubble-meta" style="margin-top: 4px; padding: 0 4px;">
          <span>${displayTime}</span>
        </div>
      `;
    }

    $messages.appendChild(div);
    $messages.scrollTop = $messages.scrollHeight;
  }

  function renderFullHistory() {
    $messages.innerHTML = `
      <div class="dp-date-badge">
        <span id="dp-session-date">${sessionDateStr()}</span>
      </div>
    `;

    if (chatHistory.length === 0) {
      appendMessage('assistant', WELCOME_TEXT, '', timeStr());
      return;
    }

    for (const m of chatHistory) {
      const extraHtml = m.cards ? renderCardsHtml(m.cards) : (m.extraHtml || '');
      appendMessage(m.role, m.content, extraHtml, m.time);
    }
  }

  /* ─── Typing Indicator ──────────────────────────────────── */

  let typingEl = null;

  function showTyping() {
    if (typingEl) return;
    typingEl = document.createElement('div');
    typingEl.className = 'dp-typing-bubble';
    typingEl.innerHTML = `
      <div class="dp-typing-dot"></div>
      <div class="dp-typing-dot"></div>
      <div class="dp-typing-dot"></div>
      <span class="dp-typing-text">Concierge is typing…</span>
    `;
    $messages.appendChild(typingEl);
    $messages.scrollTop = $messages.scrollHeight;
  }

  function hideTyping() {
    if (typingEl && typingEl.parentNode) typingEl.parentNode.removeChild(typingEl);
    typingEl = null;
  }

  /* ─── D1 Session Init & Recovery ────────────────────────── */

  async function ensureServerSession() {
    try {
      const res = await fetch(SESSION_ENDPOINT, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });

      if (res.ok) {
        const data = await res.json();
        currentSession = data.session || null;
        activeReservation = data.reservation || null;
        return true;
      }

      if (res.status === 401) {
        const createRes = await fetch(SESSION_ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        });
        if (createRes.ok) {
          const created = await createRes.json();
          currentSession = created.session || null;
          activeReservation = null;
          return true;
        }
      }
    } catch (err) {
      console.warn('[Session Sync]', err.message);
    }
    return false;
  }

  async function initConversation() {
    // 1. Fast render from local cache while D1 syncs
    const cached = loadRenderCache();
    if (cached && cached.length > 0) {
      chatHistory = cached;
    } else {
      chatHistory = [];
    }
    renderFullHistory();

    // 2. Sync authoritative session & messages from D1
    const ok = await ensureServerSession();
    if (!ok) return;

    try {
      const msgRes = await fetch(MESSAGES_ENDPOINT, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      if (msgRes.ok) {
        const payload = await msgRes.json();
        const serverMsgs = (payload.messages || []).map((m) => ({
          role: m.sender === 'guest' ? 'user' : 'assistant',
          content: m.content,
          cards: m.metadata?.cards || [],
          time: timeStr(m.createdAt),
        }));

        if (serverMsgs.length > 0) {
          chatHistory = serverMsgs;
          saveRenderCache();
          renderFullHistory();
        } else if (activeReservation) {
          // Session has a reservation even if messages list was trimmed
          const cardHtml = renderReservationCard(activeReservation, null);
          appendMessage('assistant', `Welcome back! Here is your active reservation ${activeReservation.bookingReference}:`, cardHtml);
        }
      }
    } catch (err) {
      console.warn('[Messages Sync]', err.message);
    }
  }

  /* ─── Send Message ──────────────────────────────────────── */

  async function sendMessage() {
    const text = $chatInput.value.trim();
    if (!text || isWaiting) return;

    $chatInput.value = '';
    $chatInput.disabled = true;
    $sendBtn.disabled = true;
    isWaiting = true;

    const userTime = timeStr();
    appendMessage('user', text, '', userTime);
    chatHistory.push({ role: 'user', content: text, time: userTime });
    saveRenderCache();

    showTyping();

    try {
      const res = await fetch(CHAT_ENDPOINT, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
        },
        body: JSON.stringify({ message: text, stream: true }),
      });

      if (!res.ok) throw new Error(`Server returned ${res.status}`);

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      let data = null;
      let streamedEl = null;
      let streamedBodyEl = null;
      let streamedText = '';

      if (contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = '';
        let curEvent = 'message';

        const ensureStreamBubble = () => {
          if (streamedEl) return;
          hideTyping();
          streamedEl = document.createElement('div');
          streamedEl.className = 'dp-msg dp-msg--ai';
          streamedBodyEl = document.createElement('div');
          streamedEl.appendChild(streamedBodyEl);
          $messages.appendChild(streamedEl);
        };

        const dispatchSseBlock = (block) => {
          if (!block.trim()) return;
          let eventName = 'message';
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) return;
          let payload;
          try {
            payload = JSON.parse(dataLines.join('\n'));
          } catch {
            return;
          }
          if (eventName === 'delta' && typeof payload.text === 'string') {
            ensureStreamBubble();
            streamedText += payload.text;
            streamedBodyEl.innerHTML = formatAiContent(streamedText);
            $messages.scrollTop = $messages.scrollHeight;
          } else if (eventName === 'done') {
            data = payload;
          }
          curEvent = eventName;
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const parts = sseBuf.split(/\r?\n\r?\n/);
          sseBuf = parts.pop() || '';
          for (const part of parts) dispatchSseBlock(part);
        }
        if (sseBuf.trim()) dispatchSseBlock(sseBuf);
        void curEvent;
      } else {
        data = await res.json();
      }

      hideTyping();
      if (!data) {
        data = { reply: streamedText || 'Thank you. Our front desk remains at your complete disposal.', cards: [] };
      }

      if (data.session) currentSession = data.session;
      if (data.reservation) activeReservation = data.reservation;

      const cardsHtml = renderCardsHtml(data.cards);
      const reply = data.reply || streamedText || 'Thank you. Our front desk remains at your complete disposal.';
      const aiTime = timeStr();

      if (streamedEl) {
        streamedEl.innerHTML = `
          ${reply ? formatAiContent(reply) : ''}
          ${cardsHtml || ''}
          <div class="dp-bubble-meta" style="margin-top: 4px; padding: 0 4px;">
            <span>${aiTime}</span>
          </div>
        `;
        $messages.scrollTop = $messages.scrollHeight;
      } else {
        appendMessage('assistant', reply, cardsHtml, aiTime);
      }

      chatHistory.push({
        role: 'assistant',
        content: reply,
        cards: data.cards || [],
        time: aiTime,
      });
      saveRenderCache();

      if (data.aiUnavailable) {
        const rooms = Array.isArray(data.rooms) && data.rooms.length ? data.rooms : await ensureRoomsLoaded();
        renderGuidedFallbackCard(rooms, activeReservation, currentSession?.draft);
      }
    } catch (err) {
      hideTyping();
      console.error('[De Palms Chat Error]', err);
      const rooms = await ensureRoomsLoaded();
      appendMessage('assistant', '', buildErrorCard());
      renderGuidedFallbackCard(rooms, activeReservation, currentSession?.draft);
    } finally {
      isWaiting = false;
      $chatInput.disabled = false;
      $sendBtn.disabled = false;
      $chatInput.focus();
    }
  }

  /* ─── Status Refresh Handler inside Chat Cards ──────────── */

  async function refreshReservationStatus(bookingRef, btnEl) {
    if (!bookingRef) return;
    const orig = btnEl.textContent;
    btnEl.disabled = true;
    btnEl.textContent = 'CHECKING...';
    try {
      const res = await fetch(`${RESERVATIONS_ENDPOINT}/${encodeURIComponent(bookingRef)}`, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not retrieve status.');
      activeReservation = data.reservation;
      const cardEl = btnEl.closest('[data-res-card]');
      if (cardEl) {
        cardEl.outerHTML = renderReservationCard(data.reservation, null);
      }
    } catch (err) {
      btnEl.textContent = orig;
      btnEl.disabled = false;
      appendMessage('assistant', `Status check note: ${err.message}`);
    }
  }

  /* ─── Greeting Popout ───────────────────────────────────── */

  function triggerGreetingNotification() {
    greetPopTimer = setTimeout(() => {
      if (!isOpen && $greetPop) $greetPop.classList.remove('is-hidden');
    }, 2500);
  }

  /* ─── Event Wiring ──────────────────────────────────────── */

  function wireEvents() {
    $launcher.addEventListener('click', () => toggleWidget());
    if ($minimize) $minimize.addEventListener('click', () => toggleWidget(false));
    if ($closeBtn) $closeBtn.addEventListener('click', () => toggleWidget(false));

    if ($greetPop) {
      $greetPop.addEventListener('click', (e) => {
        if (e.target && e.target.id === 'dp-greet-close') return;
        toggleWidget(true);
      });
    }

    if ($greetClose) {
      $greetClose.addEventListener('click', (e) => {
        e.stopPropagation();
        if ($greetPop) $greetPop.classList.add('is-hidden');
      });
    }

    $restart.addEventListener('click', async () => {
      if (!confirm('Start a fresh conversation with De Palms front desk?')) return;
      try {
        localStorage.removeItem(CACHE_KEY);
        const res = await fetch(SESSION_ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = await res.json();
          currentSession = data.session || null;
          activeReservation = null;
        }
      } catch { /* ignore */ }
      chatHistory = [];
      renderFullHistory();
    });

    $chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      sendMessage();
    });

    $messages.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-refresh-status]');
      if (btn) {
        refreshReservationStatus(btn.getAttribute('data-refresh-status'), btn);
      }
    });

    document.querySelectorAll('.dp-chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const text = btn.getAttribute('data-text');
        if (text && !isWaiting) {
          $chatInput.value = text;
          sendMessage();
        }
      });
    });

    document.addEventListener('click', (e) => {
      if (!isOpen) return;
      if (e.target.closest('[data-open-chat], [data-room-chat]')) return;
      if ($root && !$root.contains(e.target)) toggleWidget(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen) toggleWidget(false);
    });
  }

  window.openLiveChat = function (event) {
    if (event && event.preventDefault) event.preventDefault();
    const mobileMenu = document.querySelector('[data-mobile-menu]');
    const menuToggle = document.querySelector('[data-menu-toggle]');
    if (mobileMenu && mobileMenu.classList.contains('is-open')) {
      mobileMenu.classList.remove('is-open');
      mobileMenu.setAttribute('aria-hidden', 'true');
      if (menuToggle) menuToggle.setAttribute('aria-expanded', 'false');
      if ($root) $root.style.display = '';
    }
    toggleWidget(true);
  };

  window.openLiveChatWithMessage = function (message, event) {
    window.openLiveChat(event);
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text || !$chatInput) return;
    if (!isWaiting) {
      $chatInput.value = text;
      sendMessage();
    } else {
      $chatInput.value = text;
      $chatInput.focus();
    }
  };

  function wireOpenChatTriggers() {
    document.querySelectorAll('[data-open-chat]').forEach((el) => {
      el.addEventListener('click', window.openLiveChat);
    });
  }

  function syncMobileMenu() {
    const mobileMenu = document.querySelector('[data-mobile-menu]');
    if (!mobileMenu) return;
    const observer = new MutationObserver(() => {
      if ($root) $root.style.display = mobileMenu.classList.contains('is-open') ? 'none' : '';
    });
    observer.observe(mobileMenu, { attributes: true, attributeFilter: ['class'] });
  }

  function init() {
    injectWidget();
    bindDOM();
    setupScrollIsolation();
    wireEvents();
    wireOpenChatTriggers();
    syncMobileMenu();
    initConversation();
    triggerGreetingNotification();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
