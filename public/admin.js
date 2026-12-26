const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let csrfToken = '';

const api = async (url, options = {}) => {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }
  const r = await fetch(url, { ...options, headers });
  const d = await r.json().catch(() => ({ error: 'Unexpected server response.' }));
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
};

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

let seen = new Set(), sound = false, ctx = null;
let allBookings = [];
let filteredBookings = [];
let bookingPage = 1;
const PAGE_SIZE = 15;
let allUsers = [];
let allReviews = [];
let pendingConfirmBooking = null;

function notice(msg, error = false) {
  const el = $('#adminMsg');
  if (!el) return;
  el.hidden = false;
  el.textContent = msg;
  el.className = 'admin-notice' + (error ? ' error' : '');
  setTimeout(() => { if (el) el.hidden = true; }, 7000);
}

function loginNotice(msg) {
  const el = $('#loginMsg');
  if (!el) return;
  el.hidden = false;
  el.textContent = msg;
  el.className = 'admin-notice error';
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return String(iso);
  }
}

const fareDefaults = {
  chandigarh_delhi: 3199,
  chandigarh_noida: 3799,
  chandigarh_ghaziabad: 3699,
  chandigarh_gurugram: 3799,
  chandigarh_patiala: 2199,
  chandigarh_ludhiana: 2199,
  chandigarh_amritsar: 3199
};

function fareMessage(message, error = false) {
  const el = $('#fareMsg');
  if (!el) return;
  el.hidden = false;
  el.textContent = message;
  el.className = 'admin-notice' + (error ? ' error' : '');
}

async function loadFarePrices() {
  try {
    const d = await api('/api/admin/fare-prices');
    const prices = { ...fareDefaults, ...(d.prices || {}) };
    const form = $('#fareForm');
    Object.keys(fareDefaults).forEach(key => {
      if (form.elements[key]) form.elements[key].value = prices[key];
    });
    const msg = $('#fareMsg');
    if (msg) msg.hidden = true;
  } catch (e) {
    fareMessage('Could not load fares: ' + e.message, true);
  }
}

$('#fareForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const prices = {};
  Object.keys(fareDefaults).forEach(key => {
    prices[key] = Number(form.elements[key].value);
  });
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/admin/fare-prices', { method: 'POST', body: JSON.stringify({ prices }) });
    fareMessage('Route fares saved successfully.');
  } catch (e) {
    fareMessage('Could not save fares: ' + e.message, true);
  } finally {
    button.disabled = false;
  }
});

async function check() {
  try {
    const d = await api('/api/admin/me');
    csrfToken = d.csrfToken || '';
    showApp(d.loggedIn);
  } catch {
    showApp(false);
  }
}

function showApp(on) {
  $('#loginPanel').hidden = on;
  $('#dashboard').hidden = !on;
  if (on) refreshAll();
}

$('#loginForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const d = await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('#username').value, password: $('#password').value })
    });
    csrfToken = d.csrfToken || '';
    $('#loginMsg').hidden = true;
    showApp(true);
  } catch (err) {
    loginNotice(err.message);
  }
});

$('#logoutBtn')?.addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch {}
  csrfToken = '';
  showApp(false);
});

const tabTitles = {
  bookings: 'Bookings Management',
  notifications: 'Notification Outbox & History',
  users: 'Customer Profiles & IDs',
  reviews: 'Customer Reviews & Ratings',
  cars: 'Fleet & Car Promotions',
  payments: 'Payment Preferences',
  fares: 'Route Fares',
  settings: 'Settings & Notification Management'
};

function switchTab(tabName) {
  const target = 'tab-' + tabName;
  $$('.admin-tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === tabName));
  $$('.admin-section').forEach(x => {
    const selected = x.id === target;
    x.classList.toggle('active', selected);
    x.hidden = !selected;
    x.style.display = selected ? 'block' : 'none';
  });

  const titleEl = $('#workspaceTitle');
  if (titleEl && tabTitles[tabName]) {
    titleEl.childNodes[0].nodeValue = tabTitles[tabName] + ' ';
  }

  if (tabName === 'bookings') {
    const nb = $('#newBookingBadge');
    if (nb) nb.hidden = true;
    loadBookings();
  }
  if (tabName === 'notifications') loadNotifications();
  if (tabName === 'users') loadUsers();
  if (tabName === 'reviews') loadReviews();
  if (tabName === 'cars') loadCars();
  if (tabName === 'payments') loadPayments();
  if (tabName === 'fares') loadFarePrices();
  if (tabName === 'settings') {
    loadNotificationSettings();
    loadNotificationRecipients();
  }
}

$$('.admin-tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('#refreshBookingsTopBtn')?.addEventListener('click', () => {
  loadBookings();
  loadMetrics();
});

function playAlert() {
  if (!sound) return;
  try {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!ctx) ctx = new C();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = 880; g.gain.value = 0.12;
    o.start(); o.stop(ctx.currentTime + 0.22);
    setTimeout(() => {
      const o2 = ctx.createOscillator();
      o2.connect(g); o2.frequency.value = 660;
      o2.start(); o2.stop(ctx.currentTime + 0.25);
    }, 260);
  } catch {}
}

$('#soundToggle')?.addEventListener('change', e => {
  sound = e.target.checked;
  if (sound) playAlert();
});

// ----------------------------------------------------
// METRICS & BOOKINGS MANAGEMENT
// ----------------------------------------------------
async function loadMetrics() {
  try {
    const m = await api('/api/admin/metrics');
    if ($('#kpiTotal')) $('#kpiTotal').textContent = m.totalBookings ?? 0;
    if ($('#kpiNewToday')) $('#kpiNewToday').textContent = m.newToday ?? 0;
    if ($('#kpiPending')) $('#kpiPending').textContent = m.pending ?? 0;
    if ($('#kpiConfirmed')) $('#kpiConfirmed').textContent = m.confirmed ?? 0;
    if ($('#kpiCompleted')) $('#kpiCompleted').textContent = m.completed ?? 0;
    if ($('#kpiCancelled')) $('#kpiCancelled').textContent = m.cancelledOrRejected ?? 0;
    if ($('#kpiRevenue')) $('#kpiRevenue').textContent = '₹' + Number(m.todayConfirmedRevenue || 0).toLocaleString('en-IN');
  } catch {}
}

function waDigits(phone) {
  const raw = String(phone || '').trim();
  const d = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && d.length >= 8) return d;
  if (d.length === 10) return '91' + d;
  if (d.length >= 11) return d;
  return '';
}

function renderBookingsPage() {
  const container = $('#bookingTable');
  const totalFiltered = filteredBookings.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / PAGE_SIZE));
  if (bookingPage > totalPages) bookingPage = totalPages;
  if (bookingPage < 1) bookingPage = 1;

  const start = (bookingPage - 1) * PAGE_SIZE;
  const pageItems = filteredBookings.slice(start, start + PAGE_SIZE);

  if ($('#bookingCountBadge')) {
    $('#bookingCountBadge').textContent = `Showing ${pageItems.length} of ${totalFiltered} (${allBookings.length} total)`;
  }
  if ($('#pageIndicator')) {
    $('#pageIndicator').textContent = `Page ${bookingPage} / ${totalPages}`;
  }
  if ($('#prevPageBtn')) $('#prevPageBtn').disabled = bookingPage <= 1;
  if ($('#nextPageBtn')) $('#nextPageBtn').disabled = bookingPage >= totalPages;

  if (!pageItems.length) {
    container.innerHTML = '<p style="padding:20px;color:#525852">No matching bookings found.</p>';
    return;
  }

  container.innerHTML = `<table>
    <thead>
      <tr>
        <th>REF &amp; CREATED</th>
        <th>CUSTOMER</th>
        <th>ROUTE &amp; SCHEDULE</th>
        <th>VEHICLE &amp; FARE</th>
        <th>STATUS / ALERTS</th>
        <th>ACTIONS</th>
      </tr>
    </thead>
    <tbody>
      ${pageItems.map(b => {
        const wa = waDigits(b.phone);
        const waText = encodeURIComponent(`Hello ${b.name}, regarding your NorthRide Cabs booking ${b.reference} (${b.pickup} to ${b.dropoff} on ${b.pickup_date}).`);
        const fareVal = b.confirmed_fare != null ? b.confirmed_fare : b.estimated_fare;
        const fareLabel = fareVal != null ? `₹${Number(fareVal).toLocaleString('en-IN')}` : 'On request';
        const fareTag = b.confirmed_fare != null ? 'Confirmed' : 'Est.';
        const vehLabel = b.selected_car_name ? `${b.selected_car_name}` : b.car_category;
        const alertBadge = b.notif_failed > 0
          ? `<span class="notif-dot fail">${b.notif_failed} alert failed</span>`
          : b.notif_pending > 0
          ? `<span class="notif-dot pend">${b.notif_pending} pending</span>`
          : b.notif_ok > 0
          ? `<span class="notif-dot ok">${b.notif_ok} sent</span>`
          : `<span class="notif-dot muted">No alerts</span>`;

        return `
        <tr>
          <td>
            <b style="font-family:monospace;color:#174B3A">${esc(b.reference)}</b><br>
            <small style="color:#525852">${esc(fmtDateTime(b.created_at))}</small>
          </td>
          <td>
            <b>${esc(b.name)}</b><br>
            <a href="tel:${esc(b.phone)}" style="color:#174B3A;font-weight:700">${esc(b.phone)}</a>
            ${b.whatsapp_opt_in ? '<br><small style="color:#174B3A;font-weight:600">&#10003; WA Opt-in</small>' : ''}
          </td>
          <td>
            <span class="trip-mini-tag">${esc(b.trip_type)}</span><br>
            <b>${esc(b.pickup)}</b> &rarr; <b>${esc(b.dropoff)}</b><br>
            <small>${esc(b.pickup_date)}${b.return_date ? ` &harr; ${esc(b.return_date)}` : ''} &bull; ${esc(b.pickup_time)}</small>
          </td>
          <td>
            <b>${esc(vehLabel)}</b> <small>(${esc(b.passenger_count || 1)} pax)</small><br>
            <small style="color:#242824;font-weight:700">${fareTag}: ${esc(fareLabel)}</small><br>
            <small style="color:#525852">${esc(b.payment_method)}</small>
          </td>
          <td>
            <span class="status ${esc(b.status)}">${esc(b.status)}</span><br>
            ${alertBadge}
          </td>
          <td>
            <div class="row-quick-actions">
              ${b.status === 'Pending' ? `<button class="small-btn btn-accept" data-confirm-modal="${b.id}">Confirm Ride</button>` : ''}
              ${b.status === 'Pending' ? `<button class="small-btn danger" data-quick-reject="${b.id}">Reject</button>` : ''}
              ${b.status === 'Confirmed' ? `<button class="small-btn" data-quick-complete="${b.id}">Complete</button>` : ''}
              ${['Pending', 'Confirmed'].includes(b.status) ? `<button class="small-btn secondary" data-quick-cancel="${b.id}">Cancel</button>` : ''}
              <button class="small-btn secondary" data-view-booking="${b.id}">Details</button>
              <a class="small-btn secondary" href="tel:${esc(b.phone)}" style="text-decoration:none">Call</a>
              ${wa ? `<a class="small-btn btn-wa-sm" href="https://wa.me/${wa}?text=${waText}" target="_blank" rel="noopener" style="text-decoration:none">WhatsApp</a>` : ''}
            </div>
          </td>
        </tr>`;
      }).join('')}
    </tbody>
  </table>`;

  const updateBookingStatus = async (id, status, reason = '', confirmedFare = null) => {
    try {
      const payload = { status, reason };
      if (confirmedFare !== null && confirmedFare !== '') payload.confirmed_fare = Number(confirmedFare);
      const r = await api(`/api/admin/bookings/${id}/status`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const queuedMsg = r.notificationsQueued ? ` (${r.notificationsQueued} customer notification(s) queued)` : '';
      notice(`Booking updated to ${status}.${queuedMsg}`);
      loadBookings();
      loadMetrics();
    } catch (e) {
      notice(e.message, true);
    }
  };

  container.querySelectorAll('[data-confirm-modal]').forEach(btn => {
    btn.onclick = () => {
      const b = allBookings.find(x => String(x.id) === String(btn.dataset.confirmModal));
      if (!b) return;
      pendingConfirmBooking = b;
      $('#confirmModalTitle').textContent = `Confirm ${b.reference}`;
      $('#confirmModalSummary').innerHTML = `Customer: <b>${esc(b.name)}</b> (${esc(b.phone)})<br>Route: <b>${esc(b.pickup)} &rarr; ${esc(b.dropoff)}</b> on ${esc(b.pickup_date)} at ${esc(b.pickup_time)}<br>WhatsApp Confirmation: <b>${b.whatsapp_opt_in ? 'Will send automatically (opted in)' : 'Not opted in (email/call only)'}</b>`;
      $('#confirmFareInput').value = b.confirmed_fare != null ? b.confirmed_fare : (b.estimated_fare != null ? b.estimated_fare : '');
      $('#confirmNoteInput').value = '';
      $('#confirmRideModal').hidden = false;
    };
  });

  container.querySelectorAll('[data-quick-reject]').forEach(btn => {
    btn.onclick = () => {
      const reason = prompt('Reason for rejecting this booking (optional):', 'No vehicle available for selected slot');
      if (reason === null) return;
      updateBookingStatus(btn.dataset.quickReject, 'Rejected', reason);
    };
  });
  container.querySelectorAll('[data-quick-cancel]').forEach(btn => {
    btn.onclick = () => {
      const reason = prompt('Reason for cancelling this booking (optional):', 'Cancelled by customer/admin');
      if (reason === null) return;
      updateBookingStatus(btn.dataset.quickCancel, 'Cancelled', reason);
    };
  });
  container.querySelectorAll('[data-quick-complete]').forEach(btn => {
    btn.onclick = () => {
      if (!confirm('Mark this ride as Completed?')) return;
      updateBookingStatus(btn.dataset.quickComplete, 'Completed', 'Ride completed');
    };
  });
  container.querySelectorAll('[data-view-booking]').forEach(btn => {
    btn.onclick = () => openBookingDetails(btn.dataset.viewBooking);
  });
}

$('#closeConfirmModal')?.addEventListener('click', () => { $('#confirmRideModal').hidden = true; });
$('#cancelConfirmModalBtn')?.addEventListener('click', () => { $('#confirmRideModal').hidden = true; });
$('#executeConfirmRideBtn')?.addEventListener('click', async () => {
  if (!pendingConfirmBooking) return;
  const b = pendingConfirmBooking;
  const fareRaw = $('#confirmFareInput').value.trim();
  const note = $('#confirmNoteInput').value.trim();
  $('#confirmRideModal').hidden = true;
  pendingConfirmBooking = null;
  try {
    const payload = { status: 'Confirmed', reason: note || 'Ride confirmed by admin' };
    if (fareRaw !== '') payload.confirmed_fare = Number(fareRaw);
    const r = await api(`/api/admin/bookings/${b.id}/status`, { method: 'POST', body: JSON.stringify(payload) });
    notice(`Booking ${b.reference} CONFIRMED. ${r.notificationsQueued || 0} customer notification(s) queued.`);
    loadBookings();
    loadMetrics();
  } catch (e) {
    notice(e.message, true);
  }
});

async function openBookingDetails(id) {
  const modal = $('#bookingModal');
  const body = $('#bookingModalBody');
  const refEl = $('#modalBookingRef');
  if (!modal || !body) return;
  modal.hidden = false;
  body.innerHTML = 'Loading booking details…';

  try {
    const d = await api(`/api/admin/bookings/${id}/details`);
    const b = d.booking;
    if (refEl) refEl.textContent = `${b.reference} — ${b.status}`;
    const wa = waDigits(b.phone);
    const fb = d.fareBreakdown;

    body.innerHTML = `
      <div class="modal-grid">
        <div>
          <h4>Trip &amp; Customer Info</h4>
          <p><b>Customer:</b> ${esc(b.name)} (${esc(b.user_id)})<br>
             <b>Mobile:</b> <a href="tel:${esc(b.phone)}" style="color:#174B3A">${esc(b.phone)}</a>
             ${wa ? ` &bull; <a href="https://wa.me/${wa}" target="_blank" rel="noopener" style="color:#174B3A">WhatsApp</a>` : ''}<br>
             <b>Email:</b> ${esc(b.customer_email || 'Not provided')}<br>
             <b>Preferred Contact:</b> ${esc(b.preferred_contact || 'WhatsApp')} &bull; WA Opt-in: ${b.whatsapp_opt_in ? 'Yes' : 'No'}<br>
             <b>Route:</b> ${esc(b.pickup)} &rarr; ${esc(b.dropoff)}<br>
             <b>Schedule:</b> ${esc(b.pickup_date)}${b.return_date ? ` (Return: ${esc(b.return_date)})` : ''} at ${esc(b.pickup_time)}<br>
             <b>Vehicle / Pax:</b> ${esc(b.selected_car_name || b.car_category)} (${esc(b.car_category)}) &bull; ${esc(b.passenger_count || 1)} pax<br>
             <b>Payment Pref:</b> ${esc(b.payment_method)}<br>
             <b>Instructions:</b> ${esc(b.notes || 'None')}<br>
             <b>Confirmed By:</b> ${esc(b.accepted_by || '—')} ${b.accepted_at ? `(${esc(fmtDateTime(b.accepted_at))})` : ''}</p>
        </div>
        <div>
          <h4>Fare Snapshot</h4>
          <p><b>Estimated:</b> ${esc(fb?.displayFare || (b.estimated_fare != null ? '₹' + Number(b.estimated_fare).toLocaleString('en-IN') : 'On request'))}<br>
             <b>Confirmed Fare:</b> ${b.confirmed_fare != null ? '₹' + Number(b.confirmed_fare).toLocaleString('en-IN') : '—'}<br>
             <b>Distance:</b> ${b.estimated_distance_km ? `~${esc(b.estimated_distance_km)} km` : 'TBD'}</p>
          <h4 style="margin-top:14px">Internal Admin Notes</h4>
          <textarea id="modalInternalNotes" rows="3" style="width:100%;padding:8px;border:1px solid #E5E5DF;border-radius:8px">${esc(b.internal_notes || '')}</textarea>
          <div class="admin-actions" style="margin-top:8px">
            <button type="button" id="saveInternalNotesBtn" class="small-btn">Save Notes</button>
            <button type="button" id="deleteBookingFromModalBtn" class="small-btn danger">Delete Record</button>
          </div>
        </div>
      </div>

      <hr style="border:0;border-top:1px solid #E5E5DF;margin:16px 0">
      <h4>Status History</h4>
      <div class="history-list">
        ${(d.statusHistory || []).map(h => `
          <div class="history-item">
            <b>${esc(h.from_status || 'New')} &rarr; ${esc(h.to_status)}</b>
            <span>by ${esc(h.changed_by)} &bull; ${esc(fmtDateTime(h.created_at))}</span>
            ${h.reason ? `<small>${esc(h.reason)}</small>` : ''}
          </div>
        `).join('') || '<p style="color:#525852">No history recorded yet.</p>'}
      </div>

      <hr style="border:0;border-top:1px solid #E5E5DF;margin:16px 0">
      <h4>Notification Delivery History</h4>
      <div class="history-list">
        ${(d.notifications || []).map(n => `
          <div class="history-item">
            <b>${esc(n.channel.toUpperCase())}</b> &bull; <span class="notif-status-pill ${esc(n.status.toLowerCase().replace(/\s+/g, '-'))}">${esc(n.status)}</span>
            <span>${esc(n.event_type)} &bull; ${esc(n.recipient_masked)} &bull; Attempts: ${n.attempt_count}</span>
            ${n.last_error_message ? `<small style="color:#991B1B">${esc(n.last_error_code || '')}: ${esc(n.last_error_message)}</small>` : ''}
            ${!['Delivered', 'Read'].includes(n.status) ? `<button type="button" class="small-btn secondary" style="padding:3px 8px;font-size:11px;margin-top:4px;width:fit-content" data-modal-retry="${n.id}">Retry</button>` : ''}
          </div>
        `).join('') || '<p style="color:#525852">No notification jobs for this booking.</p>'}
      </div>
    `;

    $('#saveInternalNotesBtn')?.addEventListener('click', async () => {
      try {
        await api(`/api/admin/bookings/${id}/notes`, { method: 'POST', body: JSON.stringify({ internal_notes: $('#modalInternalNotes').value }) });
        notice('Internal notes saved.');
      } catch (e) { notice(e.message, true); }
    });
    $('#deleteBookingFromModalBtn')?.addEventListener('click', async () => {
      if (!confirm(`Permanently delete booking ${b.reference}?`)) return;
      try {
        await api(`/api/admin/bookings/${id}`, { method: 'DELETE' });
        modal.hidden = true;
        notice('Booking deleted.');
        loadBookings();
        loadMetrics();
      } catch (e) { notice(e.message, true); }
    });
    body.querySelectorAll('[data-modal-retry]').forEach(btn => {
      btn.onclick = async () => {
        try {
          await api(`/api/admin/notifications/${btn.dataset.modalRetry}/retry`, { method: 'POST' });
          notice('Notification retry triggered.');
          openBookingDetails(id);
        } catch (e) { notice(e.message, true); }
      };
    });
  } catch (e) {
    body.innerHTML = `<p style="color:#991B1B">${esc(e.message)}</p>`;
  }
}

$('#closeBookingModal')?.addEventListener('click', () => { $('#bookingModal').hidden = true; });
$('#bookingModal')?.addEventListener('click', (e) => { if (e.target === $('#bookingModal')) $('#bookingModal').hidden = true; });

function filterBookings(resetPage = true) {
  const query = ($('#bookingSearch')?.value || '').toLowerCase().trim();
  const statusFilter = $('#bookingStatusFilter')?.value || '';
  const dateFilter = $('#bookingDateFilter')?.value || '';
  const vehicleFilter = $('#bookingVehicleFilter')?.value || '';
  const sortMode = $('#bookingSort')?.value || 'newest';

  filteredBookings = allBookings.filter(b => {
    if (statusFilter && b.status !== statusFilter) return false;
    if (dateFilter && b.pickup_date !== dateFilter) return false;
    if (vehicleFilter && b.car_category !== vehicleFilter) return false;
    if (!query) return true;
    return [b.reference, b.user_id, b.name, b.phone, b.customer_email, b.pickup, b.dropoff, b.selected_car_name]
      .some(v => String(v || '').toLowerCase().includes(query));
  });

  if (sortMode === 'oldest') filteredBookings.sort((a, b) => a.id - b.id);
  else if (sortMode === 'journey') filteredBookings.sort((a, b) => String(a.pickup_date).localeCompare(String(b.pickup_date)));
  else if (sortMode === 'fare_desc') filteredBookings.sort((a, b) => Number(b.confirmed_fare ?? b.estimated_fare ?? 0) - Number(a.confirmed_fare ?? a.estimated_fare ?? 0));
  else filteredBookings.sort((a, b) => b.id - a.id);

  if (resetPage) bookingPage = 1;
  renderBookingsPage();
}

$('#bookingSearch')?.addEventListener('input', () => filterBookings(true));
$('#bookingStatusFilter')?.addEventListener('change', () => filterBookings(true));
$('#bookingDateFilter')?.addEventListener('change', () => filterBookings(true));
$('#bookingVehicleFilter')?.addEventListener('change', () => filterBookings(true));
$('#bookingSort')?.addEventListener('change', () => filterBookings(true));
$('#prevPageBtn')?.addEventListener('click', () => { bookingPage--; renderBookingsPage(); });
$('#nextPageBtn')?.addEventListener('click', () => { bookingPage++; renderBookingsPage(); });

$('#cleanDuplicatesBtn')?.addEventListener('click', async () => {
  if (!confirm('Scan and delete duplicate/spam bookings submitted within seconds of each other?')) return;
  try {
    const res = await api('/api/admin/bookings/cleanup-duplicates', { method: 'POST' });
    notice(res.message || 'Duplicate bookings cleaned up.');
    loadBookings();
    loadMetrics();
  } catch (e) { notice(e.message, true); }
});

async function loadBookings() {
  try {
    const bs = await api('/api/admin/bookings');
    allBookings = bs;
    const current = new Set(bs.map(b => b.id));
    if (seen.size) {
      const added = bs.filter(b => !seen.has(b.id));
      if (added.length) {
        playAlert();
        const nb = $('#newBookingBadge');
        if (nb) nb.hidden = false;
        notice(`${added.length} new booking${added.length > 1 ? 's' : ''} received.`);
      }
    }
    seen = current;
    filterBookings(false);
    loadMetrics();
  } catch (e) { notice(e.message, true); }
}

// ----------------------------------------------------
// NOTIFICATIONS OUTBOX
// ----------------------------------------------------
async function loadNotifications() {
  const container = $('#notifTable');
  if (!container) return;
  const qs = new URLSearchParams();
  if ($('#notifChannelFilter')?.value) qs.set('channel', $('#notifChannelFilter').value);
  if ($('#notifStatusFilter')?.value) qs.set('status', $('#notifStatusFilter').value);
  if ($('#notifSearch')?.value?.trim()) qs.set('search', $('#notifSearch').value.trim());

  try {
    const d = await api(`/api/admin/notifications?${qs.toString()}`);
    const st = d.stats || {};
    if ($('#nKpiTotal')) $('#nKpiTotal').textContent = st.total || 0;
    if ($('#nKpiDelivered')) $('#nKpiDelivered').textContent = st.delivered || 0;
    if ($('#nKpiAccepted')) $('#nKpiAccepted').textContent = st.accepted || 0;
    if ($('#nKpiPending')) $('#nKpiPending').textContent = (st.pending || 0) + (st.retryScheduled || 0);
    if ($('#nKpiFailed')) $('#nKpiFailed').textContent = st.failed || 0;

    const jobs = d.jobs || [];
    if (!jobs.length) {
      container.innerHTML = '<p style="padding:20px;color:#525852">No notification jobs found.</p>';
      return;
    }

    container.innerHTML = `<table>
      <thead><tr><th>BOOKING / EVENT</th><th>CHANNEL</th><th>RECIPIENT</th><th>STATUS</th><th>ATTEMPTS</th><th>ERROR / ID</th><th>ACTION</th></tr></thead>
      <tbody>
        ${jobs.map(j => `
          <tr>
            <td><b style="font-family:monospace">${esc(j.booking_reference || 'Test')}</b><br><small style="color:#525852">${esc(j.event_type)}</small></td>
            <td><span class="channel-badge ${esc(j.channel)}">${esc(j.channel.toUpperCase())}</span></td>
            <td><span style="font-family:monospace;font-size:12px">${esc(j.recipient_masked)}</span></td>
            <td><span class="notif-status-pill ${esc(j.status.toLowerCase().replace(/\s+/g, '-'))}">${esc(j.status)}</span></td>
            <td><b>${j.attempt_count}/${j.max_attempts}</b><br><small>${esc(fmtDateTime(j.last_attempt_at || j.created_at))}</small></td>
            <td style="max-width:250px;overflow-wrap:break-word">
              ${j.last_error_message ? `<small style="color:#991B1B"><b>${esc(j.last_error_code || 'ERROR')}:</b> ${esc(j.last_error_message)}</small>` : (j.provider_message_id ? `<small style="font-family:monospace">ID: ${esc(String(j.provider_message_id).slice(0, 20))}</small>` : '—')}
            </td>
            <td>${['Delivered', 'Read'].includes(j.status) ? '<small style="color:#174B3A;font-weight:700">✓ Done</small>' : `<button class="small-btn secondary" data-retry-notif="${j.id}">Retry</button>`}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>`;

    container.querySelectorAll('[data-retry-notif]').forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const r = await api(`/api/admin/notifications/${btn.dataset.retryNotif}/retry`, { method: 'POST' });
          notice(`Retry complete — Status: ${r.outcome?.status || 'Updated'}`);
          loadNotifications();
        } catch (e) { notice(e.message, true); } finally { btn.disabled = false; }
      };
    });
  } catch (e) {
    container.innerHTML = `<p style="padding:20px;color:#991B1B">${esc(e.message)}</p>`;
  }
}

$('#refreshNotificationsBtn')?.addEventListener('click', loadNotifications);
$('#notifChannelFilter')?.addEventListener('change', loadNotifications);
$('#notifStatusFilter')?.addEventListener('change', loadNotifications);
$('#notifSearch')?.addEventListener('input', loadNotifications);
$('#processQueueBtn')?.addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/notifications/process', { method: 'POST' });
    notice(`Processed ${r.processedCount || 0} queued notification job(s).`);
    loadNotifications();
  } catch (e) { notice(e.message, true); }
});

// ----------------------------------------------------
// MULTI-RECIPIENT NOTIFICATION MANAGEMENT & SETTINGS
// ----------------------------------------------------
function renderRecipientTable(containerId, list, channel) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!list.length) {
    el.innerHTML = `<p style="padding:12px;color:#525852;font-size:13px">No ${channel} recipients configured yet. Add one above.</p>`;
    return;
  }

  el.innerHTML = `<table>
    <thead><tr><th>${channel === 'email' ? 'EMAIL ADDRESS' : 'WHATSAPP NUMBER'}</th><th>LABEL</th><th>STATUS</th><th>LAST DELIVERY</th><th>ACTIONS</th></tr></thead>
    <tbody>
      ${list.map(r => `
        <tr>
          <td>
            <b style="font-family:monospace">${esc(r.address)}</b>
            ${r.is_primary ? ' <span class="prov-badge ok">PRIMARY</span>' : ''}
          </td>
          <td>${esc(r.label || '—')}</td>
          <td><span class="status ${r.enabled ? 'Confirmed' : 'Cancelled'}">${r.enabled ? 'Enabled' : 'Disabled'}</span></td>
          <td>
            <small>${esc(r.last_status || 'Never sent')}</small>
            ${r.last_error ? `<br><small style="color:#991B1B">${esc(r.last_error)}</small>` : ''}
          </td>
          <td>
            <div class="row-quick-actions">
              <button type="button" class="small-btn secondary" data-rec-toggle="${r.id}">${r.enabled ? 'Disable' : 'Enable'}</button>
              ${!r.is_primary ? `<button type="button" class="small-btn secondary" data-rec-primary="${r.id}">Set Primary</button>` : ''}
              <button type="button" class="small-btn" data-rec-test="${r.id}">Test</button>
              <button type="button" class="small-btn secondary" data-rec-edit="${r.id}" data-rec-ch="${channel}">Edit</button>
              <button type="button" class="small-btn danger" data-rec-del="${r.id}">Remove</button>
            </div>
          </td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;

  el.querySelectorAll('[data-rec-toggle]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await api(`/api/admin/notification-recipients/${btn.dataset.recToggle}/toggle`, { method: 'POST', body: '{}' });
        notice('Recipient status updated.');
        loadNotificationRecipients();
      } catch (e) { notice(e.message, true); }
    };
  });
  el.querySelectorAll('[data-rec-primary]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await api(`/api/admin/notification-recipients/${btn.dataset.recPrimary}/toggle`, { method: 'POST', body: JSON.stringify({ setPrimary: true }) });
        notice('Primary recipient updated.');
        loadNotificationRecipients();
      } catch (e) { notice(e.message, true); }
    };
  });
  el.querySelectorAll('[data-rec-test]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      showTestResult(`Sending test ${channel} notification…`);
      try {
        const res = await api(`/api/admin/notification-recipients/${btn.dataset.recTest}/test`, { method: 'POST', body: '{}' });
        showTestResult(`Accepted by provider (Message ID: ${res.providerMessageId || 'n/a'}). Check delivery logs.`);
        loadNotificationRecipients();
      } catch (e) {
        showTestResult(`Test failed: ${e.message}`, true);
        loadNotificationRecipients();
      } finally { btn.disabled = false; }
    };
  });
  el.querySelectorAll('[data-rec-edit]').forEach(btn => {
    btn.onclick = () => {
      const r = list.find(x => String(x.id) === String(btn.dataset.recEdit));
      if (!r) return;
      const form = channel === 'email' ? $('#emailRecipientForm') : $('#waRecipientForm');
      form.elements.id.value = r.id;
      form.elements.address.value = r.address;
      form.elements.label.value = r.label || '';
      form.elements.is_primary.checked = Boolean(r.is_primary);
      form.elements.address.focus();
    };
  });
  el.querySelectorAll('[data-rec-del]').forEach(btn => {
    btn.onclick = async () => {
      if (!confirm('Remove this notification recipient?')) return;
      try {
        await api(`/api/admin/notification-recipients/${btn.dataset.recDel}`, { method: 'DELETE' });
        notice('Recipient removed.');
        loadNotificationRecipients();
      } catch (e) { notice(e.message, true); }
    };
  });
}

async function loadNotificationRecipients() {
  try {
    const d = await api('/api/admin/notification-recipients');
    renderRecipientTable('emailRecipientsList', d.emailRecipients || [], 'email');
    renderRecipientTable('waRecipientsList', d.whatsappRecipients || [], 'whatsapp');
  } catch (e) {
    notice('Could not load recipients: ' + e.message, true);
  }
}

$('#emailRecipientForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/admin/notification-recipients', {
      method: 'POST',
      body: JSON.stringify({
        id: f.elements.id.value ? Number(f.elements.id.value) : 0,
        channel: 'email',
        address: f.elements.address.value.trim(),
        label: f.elements.label.value.trim(),
        is_primary: f.elements.is_primary.checked,
        enabled: true
      })
    });
    f.reset();
    f.elements.id.value = '';
    notice('Email recipient saved.');
    loadNotificationRecipients();
  } catch (err) { notice(err.message, true); }
});

$('#waRecipientForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/admin/notification-recipients', {
      method: 'POST',
      body: JSON.stringify({
        id: f.elements.id.value ? Number(f.elements.id.value) : 0,
        channel: 'whatsapp',
        address: f.elements.address.value.trim(),
        label: f.elements.label.value.trim(),
        is_primary: f.elements.is_primary.checked,
        enabled: true
      })
    });
    f.reset();
    f.elements.id.value = '';
    notice('WhatsApp recipient saved.');
    loadNotificationRecipients();
  } catch (err) { notice(err.message, true); }
});

async function loadNotificationSettings() {
  try {
    const d = await api('/api/admin/notification-settings');
    const s = d.settings || {};
    const f = $('#notifSettingsForm');
    if (f) {
      ['newBookingEmail', 'newBookingWhatsApp', 'confirmedRideEmail', 'confirmedRideWhatsApp', 'rejectedBookingEmail', 'rejectedBookingWhatsApp', 'cancelledBookingEmail', 'failedNotificationAlert']
        .forEach(k => { if (f.elements[k]) f.elements[k].checked = Boolean(s[k]); });
    }

    const grid = $('#providerStatusGrid');
    if (grid && d.providers) {
      const renderCard = (title, p) => {
        const badge = p.configured
          ? '<span class="prov-badge ok">CONFIGURED</span>'
          : '<span class="prov-badge miss">AWAITING ENV KEYS</span>';
        const missing = Array.isArray(p.missing) && p.missing.length
          ? `<div class="prov-miss">Missing: <code>${esc(p.missing.join(', '))}</code></div>`
          : '';
        const lastOk = p.lastSuccess
          ? `<small>Last accepted/delivered: ${esc(fmtDateTime(p.lastSuccess.delivered_at || p.lastSuccess.updated_at))} (${esc(p.lastSuccess.status)})</small>`
          : '<small>Last accepted/delivered: None yet</small>';
        const lastErr = p.lastError
          ? `<small style="color:#991B1B;display:block">Last error: ${esc(p.lastError.last_error_code || '')} — ${esc(p.lastError.last_error_message)}</small>`
          : '';
        return `<div class="provider-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><b>${esc(title)}</b>${badge}</div>${missing}${lastOk}${lastErr}</div>`;
      };
      grid.innerHTML =
        renderCard('Email (Resend API)', d.providers.email || {}) +
        renderCard('WhatsApp (Meta Cloud API)', d.providers.whatsapp || {});
    }
  } catch (e) { notice('Could not load notification settings: ' + e.message, true); }
}

$('#notifSettingsForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/admin/notification-settings', {
      method: 'POST',
      body: JSON.stringify({
        newBookingEmail: f.elements.newBookingEmail.checked,
        newBookingWhatsApp: f.elements.newBookingWhatsApp.checked,
        confirmedRideEmail: f.elements.confirmedRideEmail.checked,
        confirmedRideWhatsApp: f.elements.confirmedRideWhatsApp.checked,
        rejectedBookingEmail: f.elements.rejectedBookingEmail.checked,
        rejectedBookingWhatsApp: f.elements.rejectedBookingWhatsApp.checked,
        cancelledBookingEmail: f.elements.cancelledBookingEmail.checked,
        failedNotificationAlert: f.elements.failedNotificationAlert.checked
      })
    });
    notice('Notification preferences saved.');
    loadNotificationSettings();
  } catch (err) { notice(err.message, true); }
});

function showTestResult(text, isError = false) {
  const el = $('#testNotifResult');
  if (!el) return;
  el.hidden = false;
  el.textContent = text;
  el.className = 'admin-notice' + (isError ? ' error' : '');
}

$('#testConnectionBtn')?.addEventListener('click', async () => {
  showTestResult('Testing provider connections…');
  try {
    const r = await api('/api/admin/notifications/test-connection', { method: 'POST' });
    const summary = `Email: ${r.email.ok ? 'OK' : 'NOT READY'} (${r.email.message}) | WhatsApp: ${r.whatsapp.ok ? 'OK' : 'NOT READY'} (${r.whatsapp.message})`;
    showTestResult(summary, !r.email.ok && !r.whatsapp.ok);
  } catch (e) { showTestResult(e.message, true); }
});

// ----------------------------------------------------
// CUSTOMER IDS, REVIEWS, FLEET, PAYMENTS, SETTINGS
// ----------------------------------------------------
function renderUsers(list) {
  const container = $('#userTable');
  if ($('#userCountBadge')) $('#userCountBadge').textContent = `${list.length} of ${allUsers.length} customer(s)`;
  if (!list.length) { container.innerHTML = '<p style="padding:20px;color:#525852">No matching customer profiles.</p>'; return; }
  container.innerHTML = `<table><thead><tr><th>CUSTOMER ID</th><th>NAME</th><th>MOBILE</th><th>TOTAL RIDES</th><th>FIRST BOOKED</th><th>ACTION</th></tr></thead><tbody>
    ${list.map(u => `<tr>
      <td><b style="font-family:monospace;background:#E8EEE8;padding:3px 8px;border-radius:4px">${esc(u.id)}</b></td>
      <td><b>${esc(u.name)}</b></td>
      <td><a href="tel:${esc(u.phone)}" style="color:#174B3A;font-weight:700">${esc(u.phone)}</a></td>
      <td>${u.rides} ride${u.rides === 1 ? '' : 's'}</td>
      <td><small>${esc(new Date(u.created_at).toLocaleDateString('en-IN'))}</small></td>
      <td><button class="small-btn secondary" data-filter-customer="${esc(u.id)}">View Rides &rarr;</button></td>
    </tr>`).join('')}
  </tbody></table>`;
  container.querySelectorAll('[data-filter-customer]').forEach(btn => {
    btn.onclick = () => {
      switchTab('bookings');
      if ($('#bookingSearch')) { $('#bookingSearch').value = btn.dataset.filterCustomer; filterBookings(true); }
    };
  });
}

$('#userSearch')?.addEventListener('input', () => {
  const q = ($('#userSearch')?.value || '').toLowerCase().trim();
  renderUsers(allUsers.filter(u => !q || [u.id, u.name, u.phone].some(v => String(v || '').toLowerCase().includes(q))));
});
$('#refreshUsersBtn')?.addEventListener('click', loadUsers);
async function loadUsers() {
  try { allUsers = await api('/api/admin/users'); renderUsers(allUsers); } catch (e) { notice(e.message, true); }
}

function renderReviews(list) {
  const container = $('#reviewTable');
  if (allReviews.length && $('#reviewStatBadge')) {
    const active = allReviews.filter(r => r.approved);
    const avg = active.length ? (active.reduce((s, r) => s + r.rating, 0) / active.length).toFixed(1) : '5.0';
    $('#reviewStatBadge').textContent = `★ ${avg} / 5 (${active.length} active of ${allReviews.length})`;
  }
  if (!list.length) { container.innerHTML = '<p style="padding:20px;color:#525852">No reviews yet.</p>'; return; }
  container.innerHTML = `<table><thead><tr><th>CUSTOMER</th><th>RATING</th><th>MESSAGE</th><th>DATE</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>
    ${list.map(r => `<tr>
      <td><b>${esc(r.name)}</b></td>
      <td><span style="color:#C5A46D;font-size:15px">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span></td>
      <td style="max-width:320px;overflow-wrap:break-word">${esc(r.message)}</td>
      <td><small>${esc(new Date(r.created_at).toLocaleDateString('en-IN'))}</small></td>
      <td><span class="status ${r.approved ? 'Confirmed' : 'Rejected'}">${r.approved ? 'Approved' : 'Hidden'}</span></td>
      <td><div class="row-quick-actions">
        <button class="small-btn ${r.approved ? 'secondary' : ''}" data-toggle-review="${r.id}">${r.approved ? 'Hide' : 'Approve'}</button>
        <button class="small-btn danger" data-delete-review="${r.id}">Delete</button>
      </div></td>
    </tr>`).join('')}
  </tbody></table>`;
  container.querySelectorAll('[data-toggle-review]').forEach(btn => {
    btn.onclick = async () => {
      try { await api(`/api/admin/reviews/${btn.dataset.toggleReview}/status`, { method: 'POST' }); loadReviews(); } catch (e) { notice(e.message, true); }
    };
  });
  container.querySelectorAll('[data-delete-review]').forEach(btn => {
    btn.onclick = async () => {
      if (!confirm('Delete this review permanently?')) return;
      try { await api(`/api/admin/reviews/${btn.dataset.deleteReview}`, { method: 'DELETE' }); loadReviews(); } catch (e) { notice(e.message, true); }
    };
  });
}

$('#refreshReviewsBtn')?.addEventListener('click', loadReviews);
async function loadReviews() {
  try { allReviews = await api('/api/admin/reviews'); renderReviews(allReviews); } catch (e) { notice(e.message, true); }
}

async function loadCars() {
  try {
    const d = await api('/api/admin/cars');
    const cars = d.cars || [];
    $('#carList').innerHTML = cars.map(c => `
      <div class="item-row">
        <img src="${esc(c.image_url)}" alt="${esc(c.name)}" onerror="this.style.display='none'">
        <div class="item-copy">
          <b>${esc(c.name)} ${c.active ? '' : '<small style="color:#991B1B">(Hidden)</small>'}</b>
          <small>${esc(c.category)} &bull; ${Number(c.seating_capacity) || 4} seats &bull; ${esc(c.luggage_capacity || '')} &bull; ${esc(c.ac_details || 'AC')}${c.starting_fare ? ` &bull; From ₹${Number(c.starting_fare).toLocaleString('en-IN')}` : ''}</small>
        </div>
        <button class="small-btn secondary" data-edit-car="${c.id}">Edit</button>
        <button class="small-btn danger" data-delete-car="${c.id}">Delete</button>
      </div>
    `).join('');
    $$('[data-edit-car]').forEach(b => {
      b.onclick = () => {
        const c = cars.find(x => x.id === Number(b.dataset.editCar));
        const f = $('#carForm');
        f.elements.id.value = c.id; f.elements.name.value = c.name; f.elements.category.value = c.category;
        f.elements.seating_capacity.value = c.seating_capacity || 4; f.elements.luggage_capacity.value = c.luggage_capacity || '2 Large Bags';
        f.elements.ac_details.value = c.ac_details || 'Full AC'; f.elements.starting_fare.value = c.starting_fare || '';
        f.elements.display_order.value = c.display_order || 0; f.elements.image_url.value = c.image_url;
        f.elements.description.value = c.description; f.elements.active.checked = Boolean(c.active);
        f.scrollIntoView({ behavior: 'smooth' });
      };
    });
    $$('[data-delete-car]').forEach(b => {
      b.onclick = async () => {
        if (confirm('Delete this vehicle?')) { await api(`/api/admin/cars/${b.dataset.deleteCar}`, { method: 'DELETE' }); loadCars(); notice('Vehicle removed.'); }
      };
    });
  } catch (e) { notice(e.message, true); }
}

$('#carForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  const fileInput = f.elements.image_file;
  try {
    if (fileInput && fileInput.files && fileInput.files[0]) {
      const fd = new FormData(); fd.append('image_file', fileInput.files[0]);
      const headers = csrfToken ? { 'X-CSRF-Token': csrfToken } : {};
      const up = await fetch('/api/admin/upload-image', { method: 'POST', headers, body: fd });
      const upJson = await up.json();
      if (!up.ok) throw new Error(upJson.error || 'Upload failed');
      f.elements.image_url.value = upJson.image_url;
    }
    const d = Object.fromEntries(new FormData(f)); d.active = f.elements.active.checked;
    await api('/api/admin/cars', { method: 'POST', body: JSON.stringify(d) });
    f.reset(); f.elements.id.value = ''; notice('Vehicle saved.'); loadCars();
  } catch (err) { notice(err.message, true); }
});

async function loadPayments() {
  try {
    const d = await api('/api/public-data');
    $('#paymentList').innerHTML = d.payments.map(p => `
      <div class="item-row">
        <div class="item-copy"><b>${esc(p.name)}</b><small>${esc(p.details || 'No instructions')}</small></div>
        <button class="small-btn secondary" data-edit-payment="${p.id}">Edit</button>
        <button class="small-btn danger" data-delete-payment="${p.id}">Delete</button>
      </div>`).join('');
    $$('[data-edit-payment]').forEach(b => {
      b.onclick = () => {
        const p = d.payments.find(x => x.id === Number(b.dataset.editPayment));
        const f = $('#paymentForm');
        f.elements.id.value = p.id; f.elements.name.value = p.name; f.elements.details.value = p.details;
      };
    });
    $$('[data-delete-payment]').forEach(b => {
      b.onclick = async () => {
        if (confirm('Delete payment option?')) { await api(`/api/admin/payments/${b.dataset.deletePayment}`, { method: 'DELETE' }); loadPayments(); }
      };
    });
  } catch (e) { notice(e.message, true); }
}

$('#paymentForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  const d = Object.fromEntries(new FormData(f)); d.active = f.elements.active.checked;
  try { await api('/api/admin/payments', { method: 'POST', body: JSON.stringify(d) }); f.reset(); f.elements.id.value = ''; loadPayments(); notice('Payment option saved.'); } catch (err) { notice(err.message, true); }
});

$('#settingsForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  try { await api('/api/admin/settings', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(e.currentTarget))) }); notice('Announcement saved.'); } catch (err) { notice(err.message, true); }
});

$('#passwordForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  try { await api('/api/admin/password', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(e.currentTarget))) }); e.currentTarget.reset(); notice('Password updated.'); } catch (err) { notice(err.message, true); }
});

async function refreshAll() {
  await Promise.all([loadBookings(), loadMetrics(), loadNotifications(), loadUsers(), loadReviews(), loadCars(), loadPayments(), loadFarePrices(), loadNotificationSettings(), loadNotificationRecipients()]);
}

setInterval(() => { if (!$('#dashboard').hidden) loadBookings(); }, 15000);
check();
