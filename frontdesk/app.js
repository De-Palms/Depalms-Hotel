(() => {
  'use strict';

  /* ─── State ─────────────────────────────────────────────── */
  let currentUser = null;
  let isBootstrapMode = false;
  let reservationsList = [];
  let bookableRoomsList = [];
  let roomPricesList = [];
  let staffList = [];
  let editingReservation = null;
  let resettingStaffUser = null;
  let notificationsList = [];
  let lastSeenNotifId = null;
  let soundEnabled = localStorage.getItem('dp_admin_sound') === '1';
  let audioCtx = null;
  let swRegistration = null;
  let pollTimer = null;

  /* ─── Helpers ───────────────────────────────────────────── */
  function esc(val) {
    const d = document.createElement('div');
    d.textContent = val == null ? '' : String(val);
    return d.innerHTML;
  }

  function formatNaira(amount) {
    const n = Number(amount || 0);
    return `₦${Math.round(n).toLocaleString('en-NG')}`;
  }

  function todayLagosIso() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  }

  function addDaysIso(isoDate, days) {
    if (!isoDate) return '';
    const ms = Date.parse(`${isoDate}T00:00:00Z`);
    if (!Number.isFinite(ms)) return '';
    return new Date(ms + days * 86400000).toISOString().slice(0, 10);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function statusBadge(status) {
    const s = String(status || '').toLowerCase();
    const label = s.replace(/_/g, ' ').toUpperCase();
    if (s === 'confirmed' || s === 'successful') return `<span class="badge badge--confirmed">${esc(label)}</span>`;
    if (s === 'pending_payment' || s === 'pending' || s === 'processing') return `<span class="badge badge--pending">${esc(label)}</span>`;
    if (s === 'manual_review' || s === 'failed' || s === 'cancelled') return `<span class="badge badge--danger">${esc(label)}</span>`;
    return `<span class="badge badge--muted">${esc(label)}</span>`;
  }

  /* ─── Loud Alert Tone (Web Audio API Multi-Chime Bell) ───── */
  function ensureAudioUnlocked() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playLoudAlertTone() {
    const ctx = ensureAudioUnlocked();
    if (!ctx) return;

    // 3 loud bright front-desk bell strikes (high-gain layered harmonics)
    const now = ctx.currentTime;
    const strikes = [
      { t: 0.0, freqs: [1046.5, 1567.98, 2093.0] },
      { t: 0.28, freqs: [1174.66, 1760.0, 2349.32] },
      { t: 0.58, freqs: [1318.51, 1975.53, 2637.02] },
    ];

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.9, now);
    master.connect(ctx.destination);

    for (const strike of strikes) {
      for (const freq of strike.freqs) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + strike.t);

        gain.gain.setValueAtTime(0.001, now + strike.t);
        gain.gain.exponentialRampToValueAtTime(0.45, now + strike.t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + strike.t + 0.55);

        osc.connect(gain);
        gain.connect(master);
        osc.start(now + strike.t);
        osc.stop(now + strike.t + 0.58);
      }
    }
  }

  async function showSystemNotification(title, body, tag) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (swRegistration && swRegistration.showNotification) {
      await swRegistration.showNotification(title, {
        body,
        icon: '/assets/logo/android-chrome-192x192.png',
        badge: '/assets/logo/favicon-32x32.png',
        tag: tag || `dp-alert-${Date.now()}`,
        renotify: true,
        requireInteraction: true,
        vibrate: [350, 120, 350, 120, 500],
        data: { url: '/frontdesk/' },
      });
    } else {
      new Notification(title, { body, icon: '/assets/logo/android-chrome-192x192.png', tag });
    }
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  }

  async function enableSoundAndAlerts(vapidPublicKey) {
    ensureAudioUnlocked();
    soundEnabled = true;
    localStorage.setItem('dp_admin_sound', '1');
    updateAlertButtonUI();

    if ('Notification' in window && Notification.permission === 'default') {
      await Notification.requestPermission();
    }

    if (swRegistration && vapidPublicKey && 'PushManager' in window && Notification.permission === 'granted') {
      try {
        const existing = await swRegistration.pushManager.getSubscription();
        const sub =
          existing ||
          (await swRegistration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
          }));
        await api('/api/admin/push/subscribe', {
          method: 'POST',
          body: JSON.stringify(sub.toJSON()),
        });
      } catch (err) {
        console.warn('[Push Subscribe]', err.message);
      }
    }

    playLoudAlertTone();
    if (Notification.permission === 'granted') {
      await showSystemNotification('De Palms Alerts Active', 'System notifications and loud booking tone are enabled.', 'dp-test');
    }
  }

  function updateAlertButtonUI() {
    const btn = document.getElementById('btn-enable-alerts');
    if (!btn) return;
    const notifOk = 'Notification' in window && Notification.permission === 'granted';
    if (soundEnabled && notifOk) {
      btn.textContent = 'Alerts & Sound ON';
      btn.classList.add('is-enabled');
    } else if (soundEnabled) {
      btn.textContent = 'Sound ON (Enable OS Alerts)';
      btn.classList.remove('is-enabled');
    } else {
      btn.textContent = 'Enable Sound & Alerts';
      btn.classList.remove('is-enabled');
    }
  }

  /* ─── Service Worker Registration ───────────────────────── */
  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      swRegistration = await navigator.serviceWorker.register('/frontdesk/sw.js', { scope: '/frontdesk/' });
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === 'PLAY_ALERT_TONE' && soundEnabled) {
          playLoudAlertTone();
        }
      });
    } catch (err) {
      console.warn('[SW]', err.message);
    }
  }

  function setAuthView(mode) {
    const title = document.getElementById('auth-title');
    const sub = document.getElementById('auth-sub');
    const authForm = document.getElementById('auth-form');
    const forgotForm = document.getElementById('forgot-form');
    const resetForm = document.getElementById('reset-form');
    const forgotRow = document.getElementById('auth-forgot-row');
    const errEl = document.getElementById('auth-error');
    const okEl = document.getElementById('auth-success');

    errEl.hidden = true;
    if (mode !== 'login') {
      okEl.hidden = true;
    }

    authForm.hidden = mode !== 'login';
    forgotForm.hidden = mode !== 'forgot';
    resetForm.hidden = mode !== 'reset';

    if (mode === 'forgot') {
      title.textContent = 'Reset Password';
      sub.textContent = 'Enter your registered staff email to receive a 15-minute reset link.';
      const loginEmail = document.getElementById('auth-email').value.trim();
      if (loginEmail && !document.getElementById('forgot-email').value) {
        document.getElementById('forgot-email').value = loginEmail;
      }
      return;
    }

    if (mode === 'reset') {
      title.textContent = 'Set New Password';
      sub.textContent = 'Enter the reset code from your email and choose a new password.';
      return;
    }

    const nameField = document.getElementById('auth-name-field');
    const submitBtn = document.getElementById('auth-submit');
    if (isBootstrapMode) {
      title.textContent = 'Create First Admin Account';
      sub.textContent = 'No staff accounts exist yet. Create the initial Front Desk Admin login.';
      nameField.hidden = false;
      document.getElementById('auth-name').required = true;
      submitBtn.textContent = 'Create Admin & Enter';
      if (forgotRow) forgotRow.hidden = true;
    } else {
      title.textContent = 'Staff Sign In';
      sub.textContent = 'Sign in to manage reservations, payments, and room rates.';
      nameField.hidden = true;
      document.getElementById('auth-name').required = false;
      submitBtn.textContent = 'Sign In';
      if (forgotRow) forgotRow.hidden = false;
    }
  }

  /* ─── Auth Flow ─────────────────────────────────────────── */
  async function checkAuth() {
    const params = new URLSearchParams(window.location.search);
    const resetTokenParam = (params.get('reset') || '').trim();
    if (resetTokenParam) {
      window.history.replaceState({}, '', '/frontdesk/');
    }

    const data = await api('/api/admin/auth/me');
    if (data.authenticated && data.user) {
      currentUser = data.user;
      showApp();
      return;
    }

    isBootstrapMode = Boolean(data.needsBootstrap);
    document.getElementById('auth-screen').hidden = false;
    document.getElementById('app-shell').hidden = true;

    if (resetTokenParam && !isBootstrapMode) {
      document.getElementById('reset-token').value = resetTokenParam;
      setAuthView('reset');
    } else {
      setAuthView('login');
    }
  }

  function showApp() {
    document.getElementById('auth-screen').hidden = true;
    document.getElementById('app-shell').hidden = false;
    document.getElementById('staff-identity').textContent = `${currentUser.name} (${currentUser.role.toUpperCase()})`;

    const isAdmin = currentUser?.role === 'admin';
    ['nav-tab-pricing', 'nav-tab-staff', 'nav-tab-notifications'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.hidden = !isAdmin;
    });
    if (!isAdmin) {
      ['tab-pricing', 'tab-staff', 'tab-notifications'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.hidden = true;
      });
      document.getElementById('tab-reservations').hidden = false;
      document.querySelectorAll('.nav-tab').forEach((t) => t.classList.remove('is-active'));
      const resTab = document.getElementById('nav-tab-reservations');
      if (resTab) resTab.classList.add('is-active');
    }

    updateAlertButtonUI();
    loadAllData();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(pollNotificationsAndDashboard, 20000);
  }

  /* ─── Data Loading ──────────────────────────────────────── */
  async function loadAllData() {
    const isAdmin = currentUser?.role === 'admin';
    const tasks = [
      loadDashboard(),
      loadReservations(),
      loadBookableRooms(),
      loadNotifications(false),
    ];
    if (isAdmin) {
      tasks.push(loadRoomPrices(), loadStaff());
    }
    await Promise.all(tasks);
  }

  async function loadBookableRooms() {
    try {
      const data = await api('/api/rooms');
      bookableRoomsList = (data.rooms || []).filter((r) => r.isActive && r.maxBookableCapacity > 0);
    } catch {
      bookableRoomsList = [];
    }
  }

  async function loadDashboard() {
    const data = await api('/api/admin/dashboard');
    const m = data.metrics || {};
    document.getElementById('kpi-total').textContent = m.totalReservations ?? 0;
    document.getElementById('kpi-confirmed').textContent = m.confirmedReservations ?? 0;
    document.getElementById('kpi-pending').textContent = m.pendingPayments ?? 0;
    document.getElementById('kpi-arrivals').textContent = m.todayArrivals ?? 0;
    document.getElementById('kpi-departures').textContent = m.todayDepartures ?? 0;
    const unread = m.unreadNotifications || 0;
    document.getElementById('nav-unread-badge').textContent = unread > 0 ? `(${unread})` : '';
  }

  async function loadReservations() {
    const search = document.getElementById('filter-search').value.trim();
    const status = document.getElementById('filter-status').value;
    const source = document.getElementById('filter-source').value;

    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (status !== 'all') params.set('status', status);
    if (source !== 'all') params.set('source', source);

    const data = await api(`/api/admin/reservations?${params.toString()}`);
    reservationsList = data.reservations || [];
    renderReservationsTable();
  }

  function renderReservationsTable() {
    const tbody = document.getElementById('reservations-tbody');
    if (!reservationsList.length) {
      tbody.innerHTML = '<tr><td colspan="8" style="padding:24px;text-align:center;color:var(--muted);">No reservations match your filter.</td></tr>';
      return;
    }

    tbody.innerHTML = reservationsList
      .map((r) => {
        const roomDisplay = r.assignedRoomNumber
          ? `${r.roomSummary} (#${r.assignedRoomNumber})`
          : r.roomSummary;

        return `
          <tr data-res-id="${esc(r.id)}">
            <td class="mono"><strong>${esc(r.bookingReference)}</strong></td>
            <td><strong>${esc(r.guestName)}</strong></td>
            <td>${esc(roomDisplay)}</td>
            <td class="mono">${esc(r.checkInDate)}</td>
            <td class="mono">${esc(r.checkOutDate)}</td>
            <td class="mono">${esc(r.formattedAmountPaid)}</td>
            <td class="mono"><strong>${esc(r.formattedBalanceRemaining)}</strong></td>
            <td>${statusBadge(r.status)}</td>
          </tr>
        `;
      })
      .join('');
  }

  /* ─── Reservation Detail Drawer ─────────────────────────── */
  async function openReservationDetail(id) {
    const backdrop = document.getElementById('detail-backdrop');
    const body = document.getElementById('detail-body');
    const title = document.getElementById('detail-title');

    backdrop.hidden = false;
    body.innerHTML = '<p style="color:var(--muted);">Loading guest details…</p>';

    try {
      const data = await api(`/api/admin/reservations/${encodeURIComponent(id)}`);
      const r = data.reservation;
      title.textContent = `${r.bookingReference} — ${r.guestName}`;

      const roomListHtml = (r.rooms || [])
        .map((rm) => `<div>${esc(rm.quantity)}× ${esc(rm.name)} @ ${esc(rm.formattedNightlyRate)}/night = <strong>${esc(rm.formattedSubtotal)}</strong></div>`)
        .join('');

      const canEmail = r.guestEmail && r.guestEmail !== 'walkin@depalmshotel.com';
      const isAdmin = currentUser?.role === 'admin';

      body.innerHTML = `
        <div class="drawer-section">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div>${statusBadge(r.status)} ${statusBadge(r.paymentStatus)}</div>
            <span class="mono" style="font-size:0.74rem;color:var(--muted);">SOURCE: ${esc(r.source.toUpperCase())}</span>
          </div>
        </div>

        <div class="drawer-section">
          <h4>Guest Contact &amp; Stay Details</h4>
          <div class="detail-grid">
            <div class="detail-item">
              <span>Full Name</span>
              <strong>${esc(r.guestName)}</strong>
            </div>
            <div class="detail-item">
              <span>Phone Number</span>
              <a href="tel:${esc(r.guestPhone)}"><strong>${esc(r.guestPhone)}</strong></a>
            </div>
            <div class="detail-item">
              <span>Email Address</span>
              ${canEmail ? `<a href="mailto:${esc(r.guestEmail)}">${esc(r.guestEmail)}</a>` : '<span>Not provided</span>'}
            </div>
            <div class="detail-item">
              <span>Guests / Duration</span>
              <strong>${esc(r.numGuests)} Guest(s) · ${esc(r.nights)} Night(s)</strong>
            </div>
            <div class="detail-item">
              <span>Check-in</span>
              <strong class="mono">${esc(r.checkInDate)}</strong>
            </div>
            <div class="detail-item">
              <span>Check-out</span>
              <strong class="mono">${esc(r.checkOutDate)}</strong>
            </div>
          </div>
        </div>

        <div class="drawer-section">
          <h4>Special Requests</h4>
          ${r.specialRequests
            ? `<div class="special-box">${esc(r.specialRequests)}</div>`
            : `<div style="color:var(--muted);font-size:0.86rem;">No special requests recorded.</div>`}
        </div>

        <div class="drawer-section">
          <h4>Room &amp; Billing Breakdown</h4>
          <div style="margin-bottom:10px;">${roomListHtml}</div>
          <div class="detail-grid">
            <div class="detail-item">
              <span>Total Bill</span>
              <strong class="mono">${esc(r.formattedTotalAmount)}</strong>
            </div>
            <div class="detail-item">
              <span>Amount Paid</span>
              <strong class="mono">${esc(r.formattedAmountPaid)}</strong>
            </div>
            <div class="detail-item">
              <span>Remaining Balance</span>
              <strong class="mono" style="color:var(--green);">${esc(r.formattedBalanceRemaining)}</strong>
            </div>
            <div class="detail-item">
              <span>Assigned Room #</span>
              <strong>${esc(r.assignedRoomNumber || 'Not assigned')}</strong>
            </div>
          </div>
        </div>

        <div class="drawer-section">
          <h4>Front Desk Actions</h4>
          <div id="detail-msg" class="msg-banner" hidden></div>
          <form id="detail-update-form">
            <div class="grid-2">
              <div class="field">
                <label>Assigned Room #</label>
                <input class="input" id="d-room-num" type="text" value="${esc(r.assignedRoomNumber || '')}" placeholder="e.g. 204">
              </div>
              <div class="field">
                <label>Special Requests</label>
                <input class="input" id="d-special" type="text" value="${esc(r.specialRequests || '')}">
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="submit" class="btn btn--sm">Save Room / Notes</button>
              ${r.status !== 'cancelled' && r.status !== 'expired' ? `<button type="button" class="btn btn--outline btn--sm" id="d-edit-res-btn">Edit Reservation</button>` : ''}
              ${canEmail ? `<button type="button" class="btn btn--outline btn--sm" id="d-resend-email">Send / Resend Email</button>` : ''}
              ${r.status !== 'cancelled' && r.status !== 'expired' ? `<button type="button" class="btn btn--danger btn--sm" id="d-cancel-btn">Cancel Booking</button>` : ''}
            </div>
          </form>
        </div>

        ${isAdmin && r.balanceRemaining > 0 && r.status !== 'cancelled' && r.status !== 'expired' ? `
        <div class="drawer-section">
          <h4>Record Verified Payment (Admin)</h4>
          <form id="d-pay-form">
            <div class="grid-2">
              <div class="field">
                <label>Amount (₦)</label>
                <input class="input" id="d-pay-amt" type="number" min="1" max="${r.balanceRemaining}" value="${r.balanceRemaining}" required>
              </div>
              <div class="field">
                <label>Channel</label>
                <select class="select" id="d-pay-chan">
                  <option value="POS / Card">POS / Card</option>
                  <option value="Bank Transfer">Bank Transfer</option>
                  <option value="Cash">Cash</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label>Verification Reason *</label>
              <input class="input" id="d-pay-reason" type="text" required placeholder="e.g. Verified Zenith Bank transfer ref ...">
            </div>
            <button type="submit" class="btn btn--sm">Record Payment</button>
          </form>
        </div>` : ''}

        <div class="drawer-section">
          <h4>Email &amp; Audit History</h4>
          <div style="font-size:0.78rem;color:var(--muted);">
            ${(data.emails || []).map((e) => `<div>EMAIL [${esc(e.status.toUpperCase())}] → ${esc(e.recipient_email)} (${esc(e.created_at)})</div>`).join('') || '<div>No emails logged yet.</div>'}
            <hr style="border:none;border-top:1px solid var(--line);margin:8px 0;">
            ${(data.audits || []).map((a) => `<div>${esc(a.created_at)} · <strong>${esc(a.action)}</strong> — ${esc(a.reason || '')}</div>`).join('')}
          </div>
        </div>
      `;

      const showDetailMsg = (msg, isErr = false) => {
        const el = document.getElementById('detail-msg');
        el.hidden = false;
        el.textContent = msg;
        el.className = isErr ? 'msg-banner msg-banner--err' : 'msg-banner';
      };

      document.getElementById('detail-update-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api(`/api/admin/reservations/${encodeURIComponent(r.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              assignedRoomNumber: document.getElementById('d-room-num').value,
              specialRequests: document.getElementById('d-special').value,
            }),
          });
          await loadReservations();
          await openReservationDetail(r.id);
        } catch (err) {
          showDetailMsg(err.message, true);
        }
      });

      const editResBtn = document.getElementById('d-edit-res-btn');
      if (editResBtn) {
        editResBtn.addEventListener('click', () => {
          document.getElementById('detail-backdrop').hidden = true;
          openEditReservationDrawer(r);
        });
      }

      const resendBtn = document.getElementById('d-resend-email');
      if (resendBtn) {
        resendBtn.addEventListener('click', async () => {
          resendBtn.disabled = true;
          try {
            await api(`/api/admin/reservations/${encodeURIComponent(r.id)}/resend-email`, { method: 'POST' });
            showDetailMsg('Confirmation email sent via Resend.');
            await openReservationDetail(r.id);
          } catch (err) {
            resendBtn.disabled = false;
            showDetailMsg(err.message, true);
          }
        });
      }

      const cancelBtn = document.getElementById('d-cancel-btn');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', async () => {
          const reason = prompt(`Enter reason for cancelling ${r.bookingReference}:`);
          if (!reason) return;
          try {
            await api(`/api/admin/reservations/${encodeURIComponent(r.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ action: 'cancel', reason }),
            });
            await loadAllData();
            await openReservationDetail(r.id);
          } catch (err) {
            showDetailMsg(err.message, true);
          }
        });
      }

      const payForm = document.getElementById('d-pay-form');
      if (payForm) {
        payForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            await api(`/api/admin/reservations/${encodeURIComponent(r.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({
                manualPaymentAmount: Number(document.getElementById('d-pay-amt').value),
                paymentChannel: document.getElementById('d-pay-chan').value,
                reason: document.getElementById('d-pay-reason').value,
              }),
            });
            await loadAllData();
            await openReservationDetail(r.id);
          } catch (err) {
            showDetailMsg(err.message, true);
          }
        });
      }
    } catch (err) {
      body.innerHTML = `<div class="msg-banner msg-banner--err">${esc(err.message)}</div>`;
    }
  }

  /* ─── Manual Reservation Drawer ─────────────────────────── */
  function createManualRoomRowElement(removable = false, initialSlug = null, initialQty = 1) {
    const row = document.createElement('div');
    row.className = 'manual-room-row';
    const options = bookableRoomsList
      .map((r) => `<option value="${esc(r.slug)}" data-rate="${r.effectiveRate}"${initialSlug && r.slug === initialSlug ? ' selected' : ''}>${esc(r.name)} (${esc(r.formattedEffectiveRate)}/night)</option>`)
      .join('');
    row.innerHTML = `
      <select class="select" name="categorySlug" required>${options}</select>
      <input class="input" name="quantity" type="number" min="1" max="16" value="${Math.max(1, Number(initialQty || 1))}" required aria-label="Number of rooms">
      ${removable ? '<button type="button" class="btn btn--outline btn--sm" data-remove-room-row aria-label="Remove room row">×</button>' : '<span></span>'}
    `;
    return row;
  }

  function resetManualRoomRows() {
    const container = document.getElementById('manual-room-rows');
    container.innerHTML = '';
    container.appendChild(createManualRoomRowElement(false));
  }

  function openManualDrawer() {
    editingReservation = null;
    const form = document.getElementById('manual-form');
    form.reset();
    document.getElementById('manual-drawer-title').textContent = 'New Manual Reservation';
    document.getElementById('manual-submit').textContent = 'Save Reservation';
    document.getElementById('manual-paid-wrap').hidden = false;
    document.getElementById('m-send-email').checked = true;

    const today = todayLagosIso();
    const tomorrow = addDaysIso(today, 1);
    const inEl = document.getElementById('m-checkin');
    const outEl = document.getElementById('m-checkout');
    inEl.min = today;
    inEl.value = today;
    outEl.min = tomorrow;
    outEl.value = tomorrow;

    resetManualRoomRows();
    document.getElementById('manual-error').hidden = true;
    updateManualQuotePreview();
    document.getElementById('manual-backdrop').hidden = false;
  }

  function openEditReservationDrawer(r) {
    editingReservation = r;
    document.getElementById('manual-drawer-title').textContent = `Edit Reservation — ${r.bookingReference}`;
    document.getElementById('manual-submit').textContent = 'Save Reservation Changes';
    document.getElementById('manual-paid-wrap').hidden = true;
    document.getElementById('manual-error').hidden = true;

    const container = document.getElementById('manual-room-rows');
    container.innerHTML = '';
    const existingRooms = Array.isArray(r.rooms) && r.rooms.length ? r.rooms : [{ categorySlug: 'super-deluxe', quantity: 1 }];
    existingRooms.forEach((rm, idx) => {
      container.appendChild(createManualRoomRowElement(idx > 0, rm.categorySlug, rm.quantity));
    });

    const inEl = document.getElementById('m-checkin');
    const outEl = document.getElementById('m-checkout');
    inEl.removeAttribute('min');
    inEl.value = r.checkInDate || '';
    outEl.min = addDaysIso(inEl.value, 1);
    outEl.value = r.checkOutDate || '';

    document.getElementById('m-room-num').value = r.assignedRoomNumber || '';
    document.getElementById('m-name').value = r.guestName || '';
    document.getElementById('m-guests').value = String(r.numGuests || 1);
    document.getElementById('m-phone').value = r.guestPhone || '';
    document.getElementById('m-email').value = r.guestEmail === 'walkin@depalmshotel.com' ? '' : (r.guestEmail || '');
    document.getElementById('m-special').value = r.specialRequests || '';
    document.getElementById('m-send-email').checked = false;

    updateManualQuotePreview();
    document.getElementById('manual-backdrop').hidden = false;
  }

  function updateManualQuotePreview() {
    const box = document.getElementById('manual-quote-box');
    const checkIn = document.getElementById('m-checkin').value;
    const checkOut = document.getElementById('m-checkout').value;
    const rows = Array.from(document.querySelectorAll('#manual-room-rows .manual-room-row'));

    if (!checkIn || !checkOut || rows.length === 0) {
      box.textContent = 'Select room category and check-in / check-out dates to see total.';
      return;
    }

    const nights = Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000);
    if (nights <= 0) {
      box.textContent = 'Check-out date must be after check-in date.';
      return;
    }

    let nightlySum = 0;
    let totalRooms = 0;
    for (const r of rows) {
      const sel = r.querySelector('select[name="categorySlug"]');
      const qtyInput = r.querySelector('input[name="quantity"]');
      const opt = sel?.options[sel.selectedIndex];
      const rate = Number(opt?.dataset?.rate || 0);
      const qty = Math.max(1, Number(qtyInput?.value || 1));
      nightlySum += rate * qty;
      totalRooms += qty;
    }

    if (!nightlySum) {
      box.textContent = 'Select room category and dates to see total.';
      return;
    }

    const total = nightlySum * nights;
    const paid = editingReservation
      ? Number(editingReservation.amountPaid || 0)
      : Math.max(0, Number(document.getElementById('m-paid').value || 0));
    const bal = Math.max(0, total - paid);
    box.textContent = editingReservation
      ? `${nights} night(s) · ${totalRooms} room(s) = New Total ${formatNaira(total)} · Already Paid: ${formatNaira(paid)} · Balance Due: ${formatNaira(bal)}`
      : `${nights} night(s) · ${totalRooms} room(s) = Total ${formatNaira(total)} · Remaining Balance: ${formatNaira(bal)}`;
  }

  /* ─── Staff Management (Admin Only) ─────────────────────── */
  async function loadStaff() {
    if (currentUser?.role !== 'admin') return;
    const data = await api('/api/admin/staff');
    staffList = data.staff || [];
    renderStaffTable();
  }

  function renderStaffTable() {
    const tbody = document.getElementById('staff-tbody');
    if (!tbody) return;
    if (!staffList.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="padding:20px;text-align:center;color:var(--muted);">No staff accounts found.</td></tr>';
      return;
    }
    tbody.innerHTML = staffList
      .map((u) => {
        const isSelf = currentUser && u.id === currentUser.id;
        const active = Boolean(u.is_active);
        return `
          <tr>
            <td><strong>${esc(u.name)}</strong></td>
            <td class="mono">${esc(u.email)}</td>
            <td>${u.role === 'admin' ? '<span class="badge badge--confirmed">ADMIN</span>' : '<span class="badge badge--pending">FRONT DESK</span>'}</td>
            <td>${active ? '<span class="badge badge--confirmed">ACTIVE</span>' : '<span class="badge badge--muted">DISABLED</span>'}</td>
            <td class="mono">${esc(u.created_at || '')}</td>
            <td>
              <div class="staff-actions">
                <button type="button" class="btn btn--outline btn--sm" data-staff-reset="${esc(u.id)}">Reset Password</button>
                ${
                  isSelf
                    ? '<span class="staff-self-tag">Current account</span>'
                    : active
                      ? `<button type="button" class="btn btn--danger btn--sm" data-staff-toggle="${esc(u.id)}" data-next-active="0">Disable</button>`
                      : `<button type="button" class="btn btn--outline btn--sm" data-staff-toggle="${esc(u.id)}" data-next-active="1">Enable</button>`
                }
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  /* ─── Room Pricing Editor (Normal / Discount + Mini Deluxe) */
  async function loadRoomPrices() {
    const data = await api('/api/admin/room-prices');
    roomPricesList = data.rooms || [];
    renderPricingGrid();
  }

  function renderPricingGrid() {
    const grid = document.getElementById('pricing-grid');
    const isAdmin = currentUser?.role === 'admin';

    grid.innerHTML = roomPricesList
      .map((r) => {
        const isPromoChild = Boolean(r.parentCategoryId);
        const capInfo = isPromoChild
          ? `Shared Pool Promo (Cap: ${r.allocationCap ?? 4} of 16 Super Deluxe)`
          : `${r.totalInventory} Rooms`;

        return `
          <form class="price-card" data-price-form="${esc(r.id)}">
            <div class="price-card-head">
              <div>
                <h3>${esc(r.name)}</h3>
                <span class="price-card-meta">${esc(capInfo)}</span>
              </div>
              ${r.isActive ? '<span class="badge badge--confirmed">ACTIVE</span>' : '<span class="badge badge--muted">RETIRED</span>'}
            </div>
            <div class="grid-2">
              <div class="field">
                <label>Normal Rate (₦)</label>
                <input class="input" name="normalRate" type="number" min="1000" step="500" value="${r.normalRate}" ${isAdmin ? '' : 'disabled'} required>
              </div>
              <div class="field">
                <label>Discount Rate (₦)</label>
                <input class="input" name="discountRate" type="number" min="1000" step="500" value="${r.discountRate || ''}" placeholder="Optional" ${isAdmin ? '' : 'disabled'}>
              </div>
            </div>
            <div class="field">
              <label>Currently Active Price on Website &amp; AI</label>
              <select class="select" name="activeRateType" ${isAdmin ? '' : 'disabled'}>
                <option value="normal"${r.activeRateType === 'normal' ? ' selected' : ''}>Normal Rate (Hides Discount)</option>
                <option value="discount"${r.activeRateType === 'discount' ? ' selected' : ''}>Discount Rate (Strikes Through Normal)</option>
              </select>
            </div>
            ${isPromoChild ? `
              <div class="grid-2">
                <div class="field">
                  <label>Promo Status</label>
                  <select class="select" name="isActive" ${isAdmin ? '' : 'disabled'}>
                    <option value="0"${!r.isActive ? ' selected' : ''}>Retired (Hidden)</option>
                    <option value="1"${r.isActive ? ' selected' : ''}>Active (Bookable)</option>
                  </select>
                </div>
                <div class="field">
                  <label>Room Cap (of 16)</label>
                  <input class="input" name="allocationCap" type="number" min="0" max="16" value="${r.allocationCap ?? 4}" ${isAdmin ? '' : 'disabled'}>
                </div>
              </div>
            ` : ''}
            <div class="msg-banner" data-price-msg hidden></div>
            ${isAdmin ? '<button class="btn btn--sm" type="submit" style="width:100%;">Save Price</button>' : ''}
          </form>
        `;
      })
      .join('');

    grid.querySelectorAll('[data-price-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = form.getAttribute('data-price-form');
        const msgEl = form.querySelector('[data-price-msg]');
        const fd = new FormData(form);
        const body = {
          normalRate: Number(fd.get('normalRate')),
          discountRate: fd.get('discountRate') ? Number(fd.get('discountRate')) : null,
          activeRateType: fd.get('activeRateType'),
        };
        if (fd.has('isActive')) body.isActive = fd.get('isActive') === '1';
        if (fd.has('allocationCap')) body.allocationCap = Number(fd.get('allocationCap'));

        try {
          await api(`/api/admin/room-prices/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(body),
          });
          await loadRoomPrices();
        } catch (err) {
          msgEl.hidden = false;
          msgEl.className = 'msg-banner msg-banner--err';
          msgEl.textContent = err.message;
        }
      });
    });
  }

  /* ─── Notifications & Background Poll ───────────────────── */
  let cachedVapidKey = null;

  async function loadNotifications(triggerAlertOnNew = true) {
    const data = await api('/api/admin/notifications');
    cachedVapidKey = data.vapidPublicKey || cachedVapidKey;
    const list = data.notifications || [];
    const unread = data.unreadCount || 0;
    document.getElementById('nav-unread-badge').textContent = unread > 0 ? `(${unread})` : '';

    if (list.length > 0) {
      const newest = list[0];
      if (triggerAlertOnNew && lastSeenNotifId && newest.id !== lastSeenNotifId && !newest.is_read) {
        if (soundEnabled) playLoudAlertTone();
        showSystemNotification(newest.title, newest.message, newest.id);
        loadDashboard();
        loadReservations();
      }
      lastSeenNotifId = newest.id;
    }

    notificationsList = list;
    renderNotifications();
  }

  function renderNotifications() {
    const container = document.getElementById('notif-list');
    if (!notificationsList.length) {
      container.innerHTML = '<div style="padding:24px;text-align:center;color:var(--muted);">No notifications yet.</div>';
      return;
    }
    container.innerHTML = notificationsList
      .map(
        (n) => `
          <div class="notif-item${n.is_read ? '' : ' is-unread'}">
            <div>
              <div class="notif-title">${esc(n.title)}</div>
              <div class="notif-msg">${esc(n.message)}</div>
            </div>
            <div style="text-align:right;">
              <div class="notif-time">${esc(n.created_at)}</div>
              ${!n.is_read ? `<button type="button" class="btn btn--outline btn--sm" style="margin-top:6px;" data-mark-read="${esc(n.id)}">Mark Read</button>` : ''}
            </div>
          </div>
        `
      )
      .join('');
  }

  async function pollNotificationsAndDashboard() {
    if (!currentUser) return;
    try {
      await loadNotifications(true);
    } catch (err) {
      if (err.status === 401) location.reload();
    }
  }

  function csvCell(value, { forceText = false } = {}) {
    const raw = value == null ? '' : String(value);
    const trimmedStart = raw.replace(/^\s+/, '');
    const needsPrefix = forceText || /^[=+\-@\t\r]/.test(trimmedStart);
    const safe = needsPrefix && raw ? ` ${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  function exportReservationsToExcel() {
    if (!Array.isArray(reservationsList) || reservationsList.length === 0) {
      alert('No reservations to export.');
      return;
    }

    const headers = ['Res Ref', 'Name', 'Room Booked', 'Dates', 'Paid', 'Balance', 'Phone', 'Email'];
    const lines = [headers.map((h) => csvCell(h)).join(',')];

    for (const r of reservationsList) {
      const roomBooked = r.assignedRoomNumber
        ? `${r.roomSummary} (Rm ${r.assignedRoomNumber})`
        : (r.roomSummary || '');
      const datesCombined = `${r.checkInDate || ''} to ${r.checkOutDate || ''}`;
      const email = r.guestEmail === 'walkin@depalmshotel.com' ? '' : (r.guestEmail || '');

      lines.push([
        csvCell(r.bookingReference),
        csvCell(r.guestName),
        csvCell(roomBooked),
        csvCell(datesCombined),
        csvCell(Number(r.amountPaid || 0)),
        csvCell(Number(r.balanceRemaining || 0)),
        csvCell(r.guestPhone || '', { forceText: true }),
        csvCell(email),
      ].join(','));
    }

    const csv = '\uFEFF' + lines.join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `depalms-reservations-${todayLagosIso()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  /* ─── Event Wiring ──────────────────────────────────────── */
  function wireEvents() {
    // Auth submit
    document.getElementById('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('auth-error');
      const okEl = document.getElementById('auth-success');
      errEl.hidden = true;
      okEl.hidden = true;
      const email = document.getElementById('auth-email').value;
      const password = document.getElementById('auth-password').value;
      const name = document.getElementById('auth-name').value;

      try {
        const endpoint = isBootstrapMode ? '/api/admin/auth/bootstrap' : '/api/admin/auth/login';
        const res = await api(endpoint, {
          method: 'POST',
          body: JSON.stringify(isBootstrapMode ? { name, email, password } : { email, password }),
        });
        currentUser = res.user;
        showApp();
      } catch (err) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      }
    });

    document.getElementById('btn-show-forgot').addEventListener('click', () => setAuthView('forgot'));
    document.getElementById('btn-show-reset').addEventListener('click', () => setAuthView('reset'));
    document.getElementById('btn-back-login-1').addEventListener('click', () => setAuthView('login'));
    document.getElementById('btn-back-login-2').addEventListener('click', () => setAuthView('login'));

    document.getElementById('forgot-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('auth-error');
      const okEl = document.getElementById('auth-success');
      const submitBtn = document.getElementById('forgot-submit');
      errEl.hidden = true;
      okEl.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Sending…';

      try {
        const email = document.getElementById('forgot-email').value.trim();
        const res = await api('/api/admin/auth/forgot-password', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        okEl.hidden = false;
        okEl.textContent =
          res.message || 'If an active staff account matches that email, a password reset link and code has been sent.';
      } catch (err) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Send Reset Link';
      }
    });

    document.getElementById('reset-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('auth-error');
      const okEl = document.getElementById('auth-success');
      const submitBtn = document.getElementById('reset-submit');
      errEl.hidden = true;
      okEl.hidden = true;

      const token = document.getElementById('reset-token').value.trim();
      const newPassword = document.getElementById('reset-password').value;
      const confirmPassword = document.getElementById('reset-password-confirm').value;

      if (newPassword !== confirmPassword) {
        errEl.hidden = false;
        errEl.textContent = 'Passwords do not match. Please check and try again.';
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = 'Updating…';
      try {
        const res = await api('/api/admin/auth/reset-password', {
          method: 'POST',
          body: JSON.stringify({ token, newPassword }),
        });
        document.getElementById('reset-form').reset();
        setAuthView('login');
        okEl.hidden = false;
        okEl.textContent = res.message || 'Password updated. You can now sign in.';
      } catch (err) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Update Password';
      }
    });

    // Logout
    document.getElementById('btn-logout').addEventListener('click', async () => {
      await api('/api/admin/auth/logout', { method: 'POST' }).catch(() => {});
      location.reload();
    });

    // Sound & System Alerts
    document.getElementById('btn-enable-alerts').addEventListener('click', () => {
      enableSoundAndAlerts(cachedVapidKey);
    });

    // Tabs
    document.querySelectorAll('.nav-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        if (tab.hidden) return;
        const target = tab.getAttribute('data-tab');
        if (currentUser?.role !== 'admin' && target !== 'reservations') return;
        document.querySelectorAll('.nav-tab').forEach((t) => t.classList.remove('is-active'));
        tab.classList.add('is-active');
        document.getElementById('tab-reservations').hidden = target !== 'reservations';
        document.getElementById('tab-pricing').hidden = target !== 'pricing';
        document.getElementById('tab-staff').hidden = target !== 'staff';
        document.getElementById('tab-notifications').hidden = target !== 'notifications';
      });
    });

    // Filters
    let searchTimer = null;
    document.getElementById('filter-search').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadReservations, 250);
    });
    document.getElementById('filter-status').addEventListener('change', loadReservations);
    document.getElementById('filter-source').addEventListener('change', loadReservations);
    document.getElementById('btn-refresh-res').addEventListener('click', loadAllData);
    document.getElementById('btn-export-excel').addEventListener('click', exportReservationsToExcel);

    // Table row click -> Guest & Reservation Detail Drawer
    document.getElementById('reservations-tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-res-id]');
      if (tr) openReservationDetail(tr.getAttribute('data-res-id'));
    });

    // Detail drawer close
    document.getElementById('detail-close').addEventListener('click', () => {
      document.getElementById('detail-backdrop').hidden = true;
    });
    document.getElementById('detail-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'detail-backdrop') e.target.hidden = true;
    });

    // Manual reservation drawer
    document.getElementById('btn-new-manual').addEventListener('click', openManualDrawer);
    document.getElementById('manual-close').addEventListener('click', () => {
      editingReservation = null;
      document.getElementById('manual-backdrop').hidden = true;
    });
    document.getElementById('manual-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'manual-backdrop') {
        editingReservation = null;
        e.target.hidden = true;
      }
    });
    document.getElementById('btn-add-manual-room').addEventListener('click', () => {
      document.getElementById('manual-room-rows').appendChild(createManualRoomRowElement(true));
      updateManualQuotePreview();
    });
    document.getElementById('manual-room-rows').addEventListener('click', (e) => {
      const removeBtn = e.target.closest('[data-remove-room-row]');
      if (!removeBtn) return;
      removeBtn.closest('.manual-room-row')?.remove();
      updateManualQuotePreview();
    });
    document.getElementById('manual-room-rows').addEventListener('change', updateManualQuotePreview);
    document.getElementById('manual-room-rows').addEventListener('input', updateManualQuotePreview);
    document.getElementById('m-checkin').addEventListener('change', () => {
      const checkIn = document.getElementById('m-checkin').value;
      const outEl = document.getElementById('m-checkout');
      if (checkIn) {
        const minOut = addDaysIso(checkIn, 1);
        outEl.min = minOut;
        if (!outEl.value || outEl.value <= checkIn) {
          outEl.value = minOut;
        }
      }
      updateManualQuotePreview();
    });
    ['m-checkin', 'm-checkout', 'm-paid'].forEach((id) => {
      document.getElementById(id).addEventListener('change', updateManualQuotePreview);
      document.getElementById(id).addEventListener('input', updateManualQuotePreview);
    });

    document.getElementById('manual-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('manual-error');
      const submitBtn = document.getElementById('manual-submit');
      errEl.hidden = true;

      const checkIn = document.getElementById('m-checkin').value;
      const checkOut = document.getElementById('m-checkout').value;
      if (!editingReservation && checkIn < todayLagosIso()) {
        errEl.hidden = false;
        errEl.textContent = 'Check-in date cannot be in the past.';
        return;
      }
      if (!checkIn || !checkOut || checkOut <= checkIn) {
        errEl.hidden = false;
        errEl.textContent = 'Check-out date must be after check-in date.';
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving…';

      const items = Array.from(document.querySelectorAll('#manual-room-rows .manual-room-row')).map((row) => ({
        categorySlug: row.querySelector('select[name="categorySlug"]').value,
        quantity: Number(row.querySelector('input[name="quantity"]').value || 1),
      }));

      try {
        if (editingReservation) {
          const editTargetId = editingReservation.id;
          await api(`/api/admin/reservations/${encodeURIComponent(editTargetId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              items,
              assignedRoomNumber: document.getElementById('m-room-num').value || null,
              checkIn: document.getElementById('m-checkin').value,
              checkOut: document.getElementById('m-checkout').value,
              guestName: document.getElementById('m-name').value,
              numGuests: Number(document.getElementById('m-guests').value || 1),
              guestPhone: document.getElementById('m-phone').value,
              guestEmail: document.getElementById('m-email').value,
              specialRequests: document.getElementById('m-special').value,
              sendEmail: document.getElementById('m-send-email').checked,
            }),
          });
          editingReservation = null;
          document.getElementById('manual-form').reset();
          resetManualRoomRows();
          document.getElementById('manual-backdrop').hidden = true;
          await loadAllData();
          await openReservationDetail(editTargetId);
        } else {
          await api('/api/admin/reservations', {
            method: 'POST',
            body: JSON.stringify({
              items,
              assignedRoomNumber: document.getElementById('m-room-num').value || null,
              checkIn: document.getElementById('m-checkin').value,
              checkOut: document.getElementById('m-checkout').value,
              guestName: document.getElementById('m-name').value,
              numGuests: Number(document.getElementById('m-guests').value || 1),
              guestPhone: document.getElementById('m-phone').value,
              guestEmail: document.getElementById('m-email').value,
              specialRequests: document.getElementById('m-special').value,
              amountPaid: Number(document.getElementById('m-paid').value || 0),
              paymentChannel: document.getElementById('m-channel').value,
              sendEmail: document.getElementById('m-send-email').checked,
            }),
          });
          document.getElementById('manual-form').reset();
          resetManualRoomRows();
          document.getElementById('manual-backdrop').hidden = true;
          await loadAllData();
        }
      } catch (err) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = editingReservation ? 'Save Reservation Changes' : 'Save Reservation';
      }
    });

    // Staff form submit (Admin Only)
    const staffForm = document.getElementById('staff-form');
    if (staffForm) {
      staffForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const msgEl = document.getElementById('staff-msg');
        const submitBtn = document.getElementById('staff-submit');
        msgEl.hidden = true;
        submitBtn.disabled = true;
        submitBtn.textContent = 'Creating…';
        try {
          await api('/api/admin/staff', {
            method: 'POST',
            body: JSON.stringify({
              name: document.getElementById('s-name').value,
              email: document.getElementById('s-email').value,
              role: document.getElementById('s-role').value,
              password: document.getElementById('s-password').value,
            }),
          });
          staffForm.reset();
          msgEl.hidden = false;
          msgEl.className = 'msg-banner';
          msgEl.textContent = 'Staff user created successfully.';
          await loadStaff();
        } catch (err) {
          msgEl.hidden = false;
          msgEl.className = 'msg-banner msg-banner--err';
          msgEl.textContent = err.message;
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Create Staff Account';
        }
      });
    }

    // Staff row actions (Reset Password / Enable / Disable)
    const staffTbody = document.getElementById('staff-tbody');
    const staffResetBackdrop = document.getElementById('staff-reset-backdrop');
    const staffResetForm = document.getElementById('staff-reset-form');
    const staffResetErr = document.getElementById('staff-reset-err');

    function closeStaffResetModal() {
      resettingStaffUser = null;
      if (staffResetBackdrop) staffResetBackdrop.hidden = true;
      if (staffResetForm) staffResetForm.reset();
      if (staffResetErr) staffResetErr.hidden = true;
    }

    if (staffTbody) {
      staffTbody.addEventListener('click', async (e) => {
        const resetBtn = e.target.closest('[data-staff-reset]');
        if (resetBtn) {
          const targetId = resetBtn.getAttribute('data-staff-reset');
          const target = staffList.find((u) => u.id === targetId);
          if (!target) return;
          resettingStaffUser = target;
          document.getElementById('staff-reset-target').textContent = `Setting new password for ${target.name} (${target.email}). All active sessions for this user will be signed out.`;
          staffResetErr.hidden = true;
          staffResetForm.reset();
          staffResetBackdrop.hidden = false;
          document.getElementById('staff-reset-password').focus();
          return;
        }

        const toggleBtn = e.target.closest('[data-staff-toggle]');
        if (toggleBtn) {
          const targetId = toggleBtn.getAttribute('data-staff-toggle');
          const nextActive = toggleBtn.getAttribute('data-next-active') === '1';
          const target = staffList.find((u) => u.id === targetId);
          if (!target) return;
          const actionLabel = nextActive ? 'enable' : 'disable';
          if (!window.confirm(`Are you sure you want to ${actionLabel} ${target.name} (${target.email})?`)) {
            return;
          }
          const msgEl = document.getElementById('staff-msg');
          msgEl.hidden = true;
          toggleBtn.disabled = true;
          try {
            await api(`/api/admin/staff/${encodeURIComponent(targetId)}`, {
              method: 'PATCH',
              body: JSON.stringify({ isActive: nextActive }),
            });
            msgEl.hidden = false;
            msgEl.className = 'msg-banner';
            msgEl.textContent = `Staff account ${nextActive ? 'enabled' : 'disabled'} (${target.email}).`;
            await loadStaff();
          } catch (err) {
            msgEl.hidden = false;
            msgEl.className = 'msg-banner msg-banner--err';
            msgEl.textContent = err.message;
          } finally {
            toggleBtn.disabled = false;
          }
        }
      });
    }

    document.getElementById('staff-reset-close')?.addEventListener('click', closeStaffResetModal);
    document.getElementById('staff-reset-cancel')?.addEventListener('click', closeStaffResetModal);
    staffResetBackdrop?.addEventListener('click', (e) => {
      if (e.target === staffResetBackdrop) closeStaffResetModal();
    });

    if (staffResetForm) {
      staffResetForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!resettingStaffUser) return;
        const submitBtn = document.getElementById('staff-reset-submit');
        const msgEl = document.getElementById('staff-msg');
        staffResetErr.hidden = true;
        msgEl.hidden = true;
        submitBtn.disabled = true;
        submitBtn.textContent = 'Updating…';

        try {
          const target = resettingStaffUser;
          const newPassword = document.getElementById('staff-reset-password').value;
          await api(`/api/admin/staff/${encodeURIComponent(target.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ newPassword }),
          });
          closeStaffResetModal();
          msgEl.hidden = false;
          msgEl.className = 'msg-banner';
          msgEl.textContent = `Password updated for ${target.email}.`;
          await loadStaff();
        } catch (err) {
          staffResetErr.hidden = false;
          staffResetErr.textContent = err.message;
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Update Password';
        }
      });
    }

    // Notifications actions
    document.getElementById('notif-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-mark-read]');
      if (!btn) return;
      await api(`/api/admin/notifications/${encodeURIComponent(btn.getAttribute('data-mark-read'))}/read`, { method: 'POST' });
      await loadNotifications(false);
    });

    document.getElementById('btn-read-all').addEventListener('click', async () => {
      await api('/api/admin/notifications/read-all', { method: 'POST' });
      await loadNotifications(false);
    });

    // Password visibility toggle
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-toggle-password]');
      if (!btn) return;
      const input = document.getElementById(btn.getAttribute('data-toggle-password'));
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  }

  /* ─── Init ──────────────────────────────────────────────── */
  document.addEventListener('DOMContentLoaded', async () => {
    wireEvents();
    registerServiceWorker();
    try {
      await checkAuth();
    } catch (err) {
      const errEl = document.getElementById('auth-error');
      errEl.hidden = false;
      errEl.textContent = err.message;
    }
  });
})();
