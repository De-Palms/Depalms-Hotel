(() => {
  'use strict';

  const yearEl = document.getElementById('pay-year');
  if (yearEl) yearEl.textContent = new Date().getFullYear();

  const root = document.getElementById('pay-return-root');
  const params = new URLSearchParams(window.location.search);
  const bookingRef = (params.get('ref') || params.get('reference') || '').trim();
  const isMockParam = params.get('mock') === '1';

  let pollTimer = null;
  let pollCount = 0;
  const MAX_POLLS = 15;

  function esc(val) {
    const d = document.createElement('div');
    d.textContent = val == null ? '' : String(val);
    return d.innerHTML;
  }

  function renderMissingRef() {
    root.innerHTML = `
      <div class="pay-return-head pay-return-head--expired">
        <p class="kicker">De Palms Reservations</p>
        <h1 class="display pay-return-title">Reservation reference missing.</h1>
      </div>
      <div class="pay-return-body">
        <div class="pay-notice pay-notice--danger">
          No booking reference was provided in the link. Return to the De Palms website to view or start your booking.
        </div>
        <div class="pay-actions">
          <a class="button" href="/">Return to De Palms Hotel <span>↗</span></a>
        </div>
      </div>
    `;
  }

  function renderError(msg) {
    root.innerHTML = `
      <div class="pay-return-head pay-return-head--failed">
        <p class="kicker">De Palms Reservations</p>
        <h1 class="display pay-return-title">Unable to verify status.</h1>
      </div>
      <div class="pay-return-body">
        <div class="pay-notice pay-notice--danger">${esc(msg)}</div>
        <div class="pay-actions">
          <button type="button" class="button" id="pay-retry-fetch">Try Again <span>↻</span></button>
          <a class="pay-btn-secondary" href="/">Back to Hotel</a>
        </div>
      </div>
    `;
    const btn = document.getElementById('pay-retry-fetch');
    if (btn) btn.addEventListener('click', () => loadStatus(true));
  }

  function buildSummaryHtml(data) {
    const roomLines = (data.rooms || [])
      .map(
        (r) => `
          <div class="pay-room-line">
            <span>${esc(r.quantity)}× ${esc(r.name)} (${esc(r.nights)} night${r.nights > 1 ? 's' : ''})</span>
            <strong>${esc(r.formattedSubtotal)}</strong>
          </div>`
      )
      .join('');

    return `
      <div class="pay-summary-grid">
        <div>
          <span class="pay-field-label">BOOKING REFERENCE</span>
          <span class="pay-field-val">${esc(data.bookingReference)}</span>
        </div>
        <div>
          <span class="pay-field-label">GUEST</span>
          <span class="pay-field-val">${esc(data.guestName)}</span>
        </div>
        <div>
          <span class="pay-field-label">CHECK-IN</span>
          <span class="pay-field-val">${esc(data.checkInDate)}</span>
        </div>
        <div>
          <span class="pay-field-label">CHECK-OUT</span>
          <span class="pay-field-val">${esc(data.checkOutDate)}</span>
        </div>
      </div>
      ${roomLines ? `<div class="pay-rooms-list">${roomLines}</div>` : ''}
      <div class="pay-total-row">
        <span>TOTAL AMOUNT</span>
        <span>${esc(data.formattedTotalAmount)}</span>
      </div>
    `;
  }

  function renderStatus(data) {
    const resStatus = data.reservationStatus;
    const payStatus = data.paymentStatus;
    const showMockSimulator =
      isMockParam &&
      data.globalpayMode !== 'live' &&
      resStatus === 'pending_payment';

    const mockHtml = showMockSimulator
      ? `
        <div class="pay-mock-box">
          <h3>GlobalPay Test Checkout Simulator (Mock Mode)</h3>
          <p>Live GlobalPay credentials are not active yet. Simulate a GlobalPay encrypted webhook + verification callback below:</p>
          <div class="pay-actions" style="margin-top:0;">
            <button type="button" class="button" data-mock-outcome="successful">Simulate Successful Payment</button>
            <button type="button" class="pay-btn-secondary" data-mock-outcome="failed">Simulate Failed Payment</button>
          </div>
        </div>`
      : '';

    // 1. Confirmed
    if (resStatus === 'confirmed' || payStatus === 'successful') {
      stopPolling();
      root.innerHTML = `
        <div class="pay-return-head pay-return-head--confirmed">
          <div class="pay-return-status-row">
            <p class="kicker">Payment Confirmed</p>
            <span class="pay-return-badge">CONFIRMED</span>
          </div>
          <h1 class="display pay-return-title">Your stay is confirmed.</h1>
        </div>
        <div class="pay-return-body">
          <div class="pay-notice">
            Thank you, <strong>${esc(data.guestName)}</strong>. Your GlobalPay transaction has been verified and your confirmation email is being processed.
          </div>
          ${buildSummaryHtml(data)}
          <div class="pay-actions">
            <a class="button" href="/">Return to De Palms Hotel <span>↗</span></a>
            <a class="pay-btn-secondary" href="tel:+2349153111592">Call Front Desk</a>
          </div>
        </div>
      `;
      return;
    }

    // 2. Expired or Cancelled
    if (resStatus === 'expired' || resStatus === 'cancelled') {
      stopPolling();
      const label = resStatus === 'expired' ? 'Reservation Expired' : 'Reservation Cancelled';
      const msg =
        resStatus === 'expired'
          ? 'The 30-minute payment window for this reservation has expired and the room hold was released. Please start a fresh availability check on the hotel website.'
          : 'This reservation has been cancelled.';

      root.innerHTML = `
        <div class="pay-return-head pay-return-head--expired">
          <div class="pay-return-status-row">
            <p class="kicker">${esc(label)}</p>
            <span class="pay-return-badge pay-return-badge--danger">${esc(resStatus.toUpperCase())}</span>
          </div>
          <h1 class="display pay-return-title">${esc(label)}.</h1>
        </div>
        <div class="pay-return-body">
          <div class="pay-notice pay-notice--danger">${esc(msg)}</div>
          ${buildSummaryHtml(data)}
          <div class="pay-actions">
            <a class="button" href="/#rooms">Check Availability Again <span>↗</span></a>
          </div>
        </div>
      `;
      return;
    }

    // 3. Payment Failed (Hold or modified stay still valid -> mint brand-new merchantTxnRef on retry)
    if (payStatus === 'failed' && (resStatus === 'pending_payment' || resStatus === 'modified')) {
      stopPolling();
      const prevTxnRef = data.latestPayment?.merchantTxnRef || '';
      root.innerHTML = `
        <div class="pay-return-head pay-return-head--failed">
          <div class="pay-return-status-row">
            <p class="kicker">Payment Failed</p>
            <span class="pay-return-badge pay-return-badge--danger">FAILED</span>
          </div>
          <h1 class="display pay-return-title">Payment could not be completed.</h1>
        </div>
        <div class="pay-return-body">
          <div class="pay-notice pay-notice--danger" id="pay-retry-notice">
            Your transaction was not successful. Your reservation hold is still active—click retry below to generate a fresh payment link.
          </div>
          ${buildSummaryHtml(data)}
          ${mockHtml}
          <div class="pay-actions">
            ${prevTxnRef ? '<button type="button" class="button" id="pay-retry-btn">Retry GlobalPay Payment <span>→</span></button>' : ''}
            <button type="button" class="pay-btn-secondary" id="pay-manual-refresh">Check Status ↻</button>
            <a class="pay-btn-secondary" href="/">Back to Hotel</a>
          </div>
        </div>
      `;
      wireDynamicHandlers(prevTxnRef);
      return;
    }

    // 4. Processing / Pending / Manual Review
    const isReview = resStatus === 'manual_review' || payStatus === 'manual_review';
    root.innerHTML = `
      <div class="pay-return-head pay-return-head--processing">
        <div class="pay-return-status-row">
          <p class="kicker">${isReview ? 'Manual Review' : 'Verifying Payment'}</p>
          <span class="pay-return-badge pay-return-badge--warn">${esc((isReview ? 'MANUAL REVIEW' : payStatus || 'PROCESSING').toUpperCase())}</span>
        </div>
        <h1 class="display pay-return-title">${isReview ? 'Payment under front-desk review.' : 'Verifying your payment…'}</h1>
      </div>
      <div class="pay-return-body">
        <div class="pay-notice pay-notice--warn">
          ${
            isReview
              ? 'We received a payment update that requires front desk verification. Please do not pay again — our reception team has been alerted.'
              : '<strong>Please do not pay again</strong> while we verify your transaction with GlobalPay. This page refreshes automatically.'
          }
        </div>
        ${buildSummaryHtml(data)}
        ${mockHtml}
        <div class="pay-actions">
          <button type="button" class="button" id="pay-manual-refresh">Refresh Status <span>↻</span></button>
          <a class="pay-btn-secondary" href="/">Back to Hotel</a>
        </div>
      </div>
    `;
    wireDynamicHandlers();
    if (!isReview && !showMockSimulator) {
      schedulePoll();
    }
  }

  function wireDynamicHandlers(prevTxnRef = '') {
    const refreshBtn = document.getElementById('pay-manual-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => loadStatus(true));
    }

    const retryBtn = document.getElementById('pay-retry-btn');
    if (retryBtn && prevTxnRef) {
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = 'Generating fresh payment link…';
        try {
          const res = await fetch(`/api/payments/${encodeURIComponent(bookingRef)}/retry`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ previousMerchantTxnRef: prevTxnRef }),
          });
          const payload = await res.json();
          if (!res.ok || !payload?.paymentLink?.checkoutUrl) {
            throw new Error(payload.error || 'Could not generate a new payment link.');
          }
          window.location.href = payload.paymentLink.checkoutUrl;
        } catch (err) {
          retryBtn.disabled = false;
          retryBtn.innerHTML = 'Retry GlobalPay Payment <span>→</span>';
          const notice = document.getElementById('pay-retry-notice');
          if (notice) notice.textContent = err.message;
        }
      });
    }

    document.querySelectorAll('[data-mock-outcome]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const outcome = btn.getAttribute('data-mock-outcome');
        btn.disabled = true;
        btn.textContent = 'Processing…';
        try {
          const res = await fetch('/api/payments/mock/simulate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bookingReference: bookingRef, outcome }),
          });
          const payload = await res.json();
          if (!res.ok) throw new Error(payload.error || 'Simulation failed');
          if (payload.status) renderStatus(payload.status);
        } catch (err) {
          renderError(err.message);
        }
      });
    });
  }

  function schedulePoll() {
    if (pollTimer || pollCount >= MAX_POLLS) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      pollCount++;
      loadStatus(false);
    }, 4000);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  async function loadStatus(isManual) {
    if (isManual) stopPolling();
    try {
      const res = await fetch(`/api/payments/${encodeURIComponent(bookingRef)}/status`, {
        headers: { Accept: 'application/json' },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Server returned ${res.status}`);
      renderStatus(data);
    } catch (err) {
      renderError(err.message);
    }
  }

  if (!bookingRef) {
    renderMissingRef();
  } else {
    loadStatus(false);
  }
})();
