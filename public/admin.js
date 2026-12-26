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
let allUsers = [];
let allReviews = [];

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
      body: JSON.stringify({
        username: $('#username').value,
        password: $('#password').value
      })
    });
    csrfToken = d.csrfToken || '';
    $('#loginMsg').hidden = true;
    showApp(true);
  } catch (err) {
    loginNotice(err.message);
  }
});

$('#logoutBtn')?.addEventListener('click', async () => {
  try {
    await api('/api/admin/logout', { method: 'POST' });
  } catch {}
  csrfToken = '';
  showApp(false);
});

// TAB SWITCHING
function switchTab(tabName) {
  const target = 'tab-' + tabName;
  $$('.admin-tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === tabName));
  $$('.admin-section').forEach(x => {
    const selected = x.id === target;
    x.classList.toggle('active', selected);
    x.hidden = !selected;
    x.style.display = selected ? 'block' : 'none';
  });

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
  if (tabName === 'settings') loadNotificationSettings();
}

$$('.admin-tabs button').forEach(b => {
  b.addEventListener('click', () => switchTab(b.dataset.tab));
});

function playAlert() {
  if (!sound) return;
  try {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!ctx) ctx = new C();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g);
    g.connect(ctx.destination);
    o.frequency.value = 880;
    g.gain.value = 0.12;
    o.start();
    o.stop(ctx.currentTime + 0.22);
    setTimeout(() => {
      const o2 = ctx.createOscillator();
      o2.connect(g);
      o2.frequency.value = 660;
      o2.start();
      o2.stop(ctx.currentTime + 0.25);
    }, 260);
  } catch {}
}

$('#soundToggle')?.addEventListener('change', e => {
  sound = e.target.checked;
  if (sound) playAlert();
});

// ----------------------------------------------------
// BOOKINGS MANAGEMENT
// ----------------------------------------------------
function updateBookingKpis() {
  const counts = { total: allBookings.length, pending: 0, confirmed: 0, cancelled: 0, completed: 0 };
  allBookings.forEach(b => {
    if (b.status === 'Pending') counts.pending++;
    else if (b.status === 'Confirmed') counts.confirmed++;
    else if (b.status === 'Cancelled' || b.status === 'Rejected') counts.cancelled++;
    else if (b.status === 'Completed') counts.completed++;
  });
  if ($('#kpiTotal')) $('#kpiTotal').textContent = counts.total;
  if ($('#kpiPending')) $('#kpiPending').textContent = counts.pending;
  if ($('#kpiConfirmed')) $('#kpiConfirmed').textContent = counts.confirmed;
  if ($('#kpiCancelled')) $('#kpiCancelled').textContent = counts.cancelled;
  if ($('#kpiCompleted')) $('#kpiCompleted').textContent = counts.completed;
}

function waDigits(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '91' + d;
  if (d.length >= 11) return d;
  return '';
}

function renderBookings(list) {
  const container = $('#bookingTable');
  const countBadge = $('#bookingCountBadge');
  if (countBadge) countBadge.textContent = `${list.length} of ${allBookings.length} booking(s)`;

  if (!list.length) {
    container.innerHTML = '<p style="padding:20px;color:#68717B">No matching bookings found.</p>';
    return;
  }

  container.innerHTML = `<table>
    <thead>
      <tr>
        <th>REFERENCE &amp; DATE</th>
        <th>CUSTOMER</th>
        <th>JOURNEY &amp; FARE</th>
        <th>VEHICLE &amp; ALERTS</th>
        <th>STATUS</th>
        <th>ACTIONS</th>
      </tr>
    </thead>
    <tbody>
      ${list.map(b => {
        const wa = waDigits(b.phone);
        const waText = encodeURIComponent(`Hello ${b.name}, regarding your NorthRide Cabs booking ${b.reference} (${b.pickup} to ${b.dropoff} on ${b.pickup_date}).`);
        const fareLabel = b.estimated_fare != null ? `₹${Number(b.estimated_fare).toLocaleString('en-IN')}` : 'On request';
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
            <b style="color:#0F172A;font-family:monospace">${esc(b.reference)}</b><br>
            <span style="font-weight:600">${esc(b.pickup_date)} ${esc(b.pickup_time)}</span><br>
            <small style="color:#64748B">Booked: ${esc(fmtDateTime(b.created_at))}</small>
          </td>
          <td>
            <b>${esc(b.name)}</b><br>
            <a href="tel:${esc(b.phone)}" style="color:#1D4ED8;font-weight:600">${esc(b.phone)}</a>
            ${b.customer_email ? `<br><small style="color:#475569">${esc(b.customer_email)}</small>` : ''}
            <br><small style="display:inline-block;margin-top:3px;padding:1px 6px;background:#F1F5F9;border:1px solid #CBD5E1;color:#334155;border-radius:4px;font-family:monospace">${esc(b.user_id)}</small>
          </td>
          <td>
            <span style="display:inline-block;padding:2px 6px;background:#EFF6FF;color:#1D4ED8;border-radius:4px;font-size:11px;font-weight:700">${esc(b.trip_type)}</span><br>
            <b>${esc(b.pickup)}</b> &rarr; <b>${esc(b.dropoff)}</b><br>
            <small style="color:#0F172A;font-weight:600">Est: ${esc(fareLabel)} &bull; ${esc(b.passenger_count || 1)} pax</small>
            ${b.notes ? `<br><small style="color:#64748B">${esc(b.notes)}</small>` : ''}
          </td>
          <td>
            <b>${esc(b.car_category)}</b><br>
            <span style="font-size:12px;color:#64748B">${esc(b.payment_method)}</span><br>
            ${alertBadge}
          </td>
          <td>
            <span class="status ${esc(b.status)}">${esc(b.status)}</span>
          </td>
          <td>
            <div class="row-quick-actions">
              ${b.status === 'Pending' ? `<button class="small-btn btn-accept" data-quick-accept="${b.id}">Accept</button>` : ''}
              ${b.status === 'Pending' ? `<button class="small-btn danger" data-quick-reject="${b.id}">Reject</button>` : ''}
              <button class="small-btn secondary" data-view-booking="${b.id}">Details</button>
              <a class="small-btn secondary" href="tel:${esc(b.phone)}" style="text-decoration:none">Call</a>
              ${wa ? `<a class="small-btn btn-wa-sm" href="https://wa.me/${wa}?text=${waText}" target="_blank" rel="noopener" style="text-decoration:none">WhatsApp</a>` : ''}
            </div>
            <div style="display:flex;gap:4px;margin-top:6px;align-items:center;flex-wrap:wrap">
              <select aria-label="Update status" data-status-id="${b.id}" style="padding:5px;border-radius:6px;border:1px solid #CBD5E1;background:#FFFFFF;font-size:11px">
                <option value="Pending" ${b.status === 'Pending' ? 'selected' : ''}>Pending</option>
                <option value="Confirmed" ${b.status === 'Confirmed' ? 'selected' : ''}>Confirmed</option>
                <option value="Rejected" ${b.status === 'Rejected' ? 'selected' : ''}>Rejected</option>
                <option value="Cancelled" ${b.status === 'Cancelled' ? 'selected' : ''}>Cancelled</option>
                <option value="Completed" ${b.status === 'Completed' ? 'selected' : ''}>Completed</option>
                <option value="No-show" ${b.status === 'No-show' ? 'selected' : ''}>No-show</option>
              </select>
              <button class="small-btn" style="padding:5px 9px;font-size:11px" data-save-status="${b.id}">Save</button>
              <button class="small-btn danger" style="padding:5px 9px;font-size:11px" data-delete-booking="${b.id}" title="Delete record">Del</button>
            </div>
          </td>
        </tr>`;
      }).join('')}
    </tbody>
  </table>`;

  const updateBookingStatus = async (id, status, reason = '') => {
    try {
      const r = await api(`/api/admin/bookings/${id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status, reason })
      });
      const queuedMsg = r.notificationsQueued ? ` (${r.notificationsQueued} customer notification(s) queued)` : '';
      notice(`Booking updated to ${status}.${queuedMsg}`);
      loadBookings();
    } catch (e) {
      notice(e.message, true);
    }
  };

  container.querySelectorAll('[data-quick-accept]').forEach(btn => {
    btn.onclick = () => updateBookingStatus(btn.dataset.quickAccept, 'Confirmed', 'Accepted by admin');
  });
  container.querySelectorAll('[data-quick-reject]').forEach(btn => {
    btn.onclick = () => {
      const reason = prompt('Optional reason for rejecting this booking (sent to customer if email/WhatsApp opted in):', 'No vehicle available for selected slot');
      if (reason === null) return;
      updateBookingStatus(btn.dataset.quickReject, 'Rejected', reason);
    };
  });
  container.querySelectorAll('[data-save-status]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.saveStatus;
      const status = $(`[data-status-id="${id}"]`).value;
      updateBookingStatus(id, status, '');
    };
  });
  container.querySelectorAll('[data-view-booking]').forEach(btn => {
    btn.onclick = () => openBookingDetails(btn.dataset.viewBooking);
  });
  container.querySelectorAll('[data-delete-booking]').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.deleteBooking;
      if (!confirm(`Delete booking #${id}?`)) return;
      try {
        await api(`/api/admin/bookings/${id}`, { method: 'DELETE' });
        notice('Booking record deleted.');
        loadBookings();
      } catch (e) {
        notice(e.message, true);
      }
    };
  });
}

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
             <b>Mobile:</b> <a href="tel:${esc(b.phone)}">${esc(b.phone)}</a>
             ${wa ? ` &bull; <a href="https://wa.me/${wa}" target="_blank" rel="noopener">WhatsApp</a>` : ''}<br>
             <b>Email:</b> ${esc(b.customer_email || 'Not provided')}<br>
             <b>WhatsApp Opt-in:</b> ${b.whatsapp_opt_in ? 'Yes' : 'No'}<br>
             <b>Route:</b> ${esc(b.pickup)} &rarr; ${esc(b.dropoff)}<br>
             <b>Schedule:</b> ${esc(b.pickup_date)} at ${esc(b.pickup_time)}<br>
             <b>Trip / Vehicle:</b> ${esc(b.trip_type)} &bull; ${esc(b.car_category)} &bull; ${esc(b.passenger_count || 1)} pax<br>
             <b>Payment Pref:</b> ${esc(b.payment_method)}<br>
             <b>Customer Notes:</b> ${esc(b.notes || 'None')}<br>
             <b>Accepted By:</b> ${esc(b.accepted_by || '—')} ${b.accepted_at ? `(${esc(fmtDateTime(b.accepted_at))})` : ''}</p>
        </div>
        <div>
          <h4>Indicative Fare Snapshot</h4>
          <p><b>Estimated Fare:</b> ${esc(fb?.displayFare || (b.estimated_fare != null ? '₹' + Number(b.estimated_fare).toLocaleString('en-IN') : 'On request'))}<br>
             <b>Distance:</b> ${b.estimated_distance_km ? `~${esc(b.estimated_distance_km)} km` : 'TBD'}<br>
             <small style="color:#64748B">${esc(fb?.breakdown?.note || 'Final fare confirmed before dispatch.')}</small></p>
          <h4 style="margin-top:14px">Internal Admin Notes</h4>
          <textarea id="modalInternalNotes" rows="3" style="width:100%;padding:8px;border:1px solid #CBD5E1;border-radius:8px" placeholder="Driver assigned, advance received, follow-up notes...">${esc(b.internal_notes || '')}</textarea>
          <button type="button" id="saveInternalNotesBtn" class="small-btn" style="margin-top:6px">Save Internal Notes</button>
        </div>
      </div>

      <hr style="border:0;border-top:1px solid #E2E8F0;margin:16px 0">
      <h4>Status History</h4>
      <div class="history-list">
        ${(d.statusHistory || []).map(h => `
          <div class="history-item">
            <b>${esc(h.from_status || 'New')} &rarr; ${esc(h.to_status)}</b>
            <span>by ${esc(h.changed_by)} &bull; ${esc(fmtDateTime(h.created_at))}</span>
            ${h.reason ? `<small>${esc(h.reason)}</small>` : ''}
          </div>
        `).join('') || '<p style="color:#64748B">No history recorded yet.</p>'}
      </div>

      <hr style="border:0;border-top:1px solid #E2E8F0;margin:16px 0">
      <h4>Notification Delivery History</h4>
      <div class="history-list">
        ${(d.notifications || []).map(n => `
          <div class="history-item">
            <b>${esc(n.channel.toUpperCase())}</b> &bull; <span class="notif-status-pill ${esc(n.status.toLowerCase().replace(/\s+/g, '-'))}">${esc(n.status)}</span>
            <span>${esc(n.event_type)} &bull; ${esc(n.recipient_masked)} &bull; Attempts: ${n.attempt_count}</span>
            ${n.last_error_message ? `<small style="color:#B91C1C">${esc(n.last_error_code || '')}: ${esc(n.last_error_message)}</small>` : ''}
            ${n.status !== 'Delivered' && n.status !== 'Read' ? `<button type="button" class="small-btn secondary" style="padding:3px 8px;font-size:11px;margin-top:4px" data-modal-retry="${n.id}">Retry</button>` : ''}
          </div>
        `).join('') || '<p style="color:#64748B">No notification jobs for this booking.</p>'}
      </div>
    `;

    $('#saveInternalNotesBtn')?.addEventListener('click', async () => {
      try {
        await api(`/api/admin/bookings/${id}/notes`, {
          method: 'POST',
          body: JSON.stringify({ internal_notes: $('#modalInternalNotes').value })
        });
        notice('Internal notes saved.');
      } catch (e) {
        notice(e.message, true);
      }
    });

    body.querySelectorAll('[data-modal-retry]').forEach(btn => {
      btn.onclick = async () => {
        try {
          await api(`/api/admin/notifications/${btn.dataset.modalRetry}/retry`, { method: 'POST' });
          notice('Notification retry triggered.');
          openBookingDetails(id);
        } catch (e) {
          notice(e.message, true);
        }
      };
    });
  } catch (e) {
    body.innerHTML = `<p style="color:#B91C1C">${esc(e.message)}</p>`;
  }
}

$('#closeBookingModal')?.addEventListener('click', () => { $('#bookingModal').hidden = true; });
$('#bookingModal')?.addEventListener('click', (e) => {
  if (e.target === $('#bookingModal')) $('#bookingModal').hidden = true;
});

function filterBookings() {
  const query = ($('#bookingSearch')?.value || '').toLowerCase().trim();
  const statusFilter = $('#bookingStatusFilter')?.value || '';
  const dateFilter = $('#bookingDateFilter')?.value || '';

  const filtered = allBookings.filter(b => {
    if (statusFilter && b.status !== statusFilter) return false;
    if (dateFilter && b.pickup_date !== dateFilter) return false;
    if (!query) return true;
    return [b.reference, b.user_id, b.name, b.phone, b.customer_email, b.pickup, b.dropoff]
      .some(v => String(v || '').toLowerCase().includes(query));
  });

  renderBookings(filtered);
}

$('#bookingSearch')?.addEventListener('input', filterBookings);
$('#bookingStatusFilter')?.addEventListener('change', filterBookings);
$('#bookingDateFilter')?.addEventListener('change', filterBookings);
$('#refreshBookingsBtn')?.addEventListener('click', () => loadBookings());
$('#cleanDuplicatesBtn')?.addEventListener('click', async () => {
  if (!confirm('Scan and delete duplicate/spam bookings submitted within seconds of each other?')) return;
  try {
    const res = await api('/api/admin/bookings/cleanup-duplicates', { method: 'POST' });
    notice(res.message || 'Duplicate bookings cleaned up.');
    loadBookings();
  } catch (e) {
    notice(e.message, true);
  }
});

async function loadBookings() {
  try {
    const bs = await api('/api/admin/bookings');
    allBookings = bs;
    updateBookingKpis();

    const current = new Set(bs.map(b => b.id));
    if (seen.size) {
      const added = bs.filter(b => !seen.has(b.id));
      if (added.length) {
        playAlert();
        const nb = $('#newBookingBadge');
        if (nb) nb.hidden = false;
        notice(`${added.length} new booking${added.length > 1 ? 's' : ''} received.`);
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('NorthRide Cabs', { body: `${added.length} new ride request received.` });
        }
      }
    }
    seen = current;
    filterBookings();
  } catch (e) {
    notice(e.message, true);
  }
}

// ----------------------------------------------------
// NOTIFICATIONS OUTBOX & HISTORY
// ----------------------------------------------------
async function loadNotifications() {
  const container = $('#notifTable');
  if (!container) return;
  const channel = $('#notifChannelFilter')?.value || '';
  const status = $('#notifStatusFilter')?.value || '';
  const search = ($('#notifSearch')?.value || '').trim();
  const qs = new URLSearchParams();
  if (channel) qs.set('channel', channel);
  if (status) qs.set('status', status);
  if (search) qs.set('search', search);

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
      container.innerHTML = '<p style="padding:20px;color:#64748B">No notification jobs found.</p>';
      return;
    }

    container.innerHTML = `<table>
      <thead>
        <tr>
          <th>BOOKING / EVENT</th>
          <th>CHANNEL</th>
          <th>RECIPIENT</th>
          <th>STATUS</th>
          <th>ATTEMPTS &amp; TIME</th>
          <th>ERROR / DETAILS</th>
          <th>ACTION</th>
        </tr>
      </thead>
      <tbody>
        ${jobs.map(j => `
          <tr>
            <td>
              <b style="font-family:monospace">${esc(j.booking_reference || 'Test')}</b><br>
              <small style="color:#64748B">${esc(j.event_type)}${j.customer_name ? ` • ${esc(j.customer_name)}` : ''}</small>
            </td>
            <td><span class="channel-badge ${esc(j.channel)}">${esc(j.channel.toUpperCase())}</span></td>
            <td><span style="font-family:monospace;font-size:12px">${esc(j.recipient_masked)}</span></td>
            <td><span class="notif-status-pill ${esc(j.status.toLowerCase().replace(/\s+/g, '-'))}">${esc(j.status)}</span></td>
            <td>
              <b>${j.attempt_count}/${j.max_attempts}</b><br>
              <small style="color:#64748B">${esc(fmtDateTime(j.last_attempt_at || j.created_at))}</small>
            </td>
            <td style="max-width:260px;overflow-wrap:break-word">
              ${j.last_error_message
                ? `<small style="color:#B91C1C"><b>${esc(j.last_error_code || 'ERROR')}:</b> ${esc(j.last_error_message)}</small>`
                : j.provider_message_id
                ? `<small style="color:#475569;font-family:monospace">ID: ${esc(String(j.provider_message_id).slice(0, 22))}</small>`
                : '<small style="color:#94A3B8">—</small>'}
            </td>
            <td>
              ${['Delivered', 'Read'].includes(j.status)
                ? '<small style="color:#15803D;font-weight:700">✓ Done</small>'
                : `<button class="small-btn secondary" data-retry-notif="${j.id}">Retry</button>`}
            </td>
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
        } catch (e) {
          notice(e.message, true);
        } finally {
          btn.disabled = false;
        }
      };
    });
  } catch (e) {
    container.innerHTML = `<p style="padding:20px;color:#B91C1C">${esc(e.message)}</p>`;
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
  } catch (e) {
    notice(e.message, true);
  }
});

// ----------------------------------------------------
// NOTIFICATION SETTINGS & TEST CONTROLS
// ----------------------------------------------------
async function loadNotificationSettings() {
  try {
    const d = await api('/api/admin/notification-settings');
    const s = d.settings || {};
    const f = $('#notifSettingsForm');
    if (f) {
      f.elements.adminEmail.value = s.adminEmail || '';
      f.elements.adminWhatsApp.value = s.adminWhatsApp || '';
      f.elements.ownerEmailEnabled.checked = s.ownerEmailEnabled !== false;
      f.elements.ownerWhatsAppEnabled.checked = s.ownerWhatsAppEnabled !== false;
      f.elements.customerEmailEnabled.checked = s.customerEmailEnabled !== false;
      f.elements.customerWhatsAppEnabled.checked = s.customerWhatsAppEnabled !== false;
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
          ? `<small style="color:#B91C1C;display:block">Last error: ${esc(p.lastError.last_error_code || '')} — ${esc(p.lastError.last_error_message)}</small>`
          : '';
        return `<div class="provider-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <b>${esc(title)}</b>${badge}
          </div>
          ${missing}
          ${lastOk}
          ${lastErr}
        </div>`;
      };
      grid.innerHTML =
        renderCard('Email (Resend API)', d.providers.email || {}) +
        renderCard('WhatsApp (Meta Cloud API)', d.providers.whatsapp || {});
    }
  } catch (e) {
    notice('Could not load notification settings: ' + e.message, true);
  }
}

$('#notifSettingsForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/admin/notification-settings', {
      method: 'POST',
      body: JSON.stringify({
        adminEmail: f.elements.adminEmail.value.trim(),
        adminWhatsApp: f.elements.adminWhatsApp.value.trim(),
        ownerEmailEnabled: f.elements.ownerEmailEnabled.checked,
        ownerWhatsAppEnabled: f.elements.ownerWhatsAppEnabled.checked,
        customerEmailEnabled: f.elements.customerEmailEnabled.checked,
        customerWhatsAppEnabled: f.elements.customerWhatsAppEnabled.checked
      })
    });
    notice('Notification settings saved.');
    loadNotificationSettings();
  } catch (err) {
    notice(err.message, true);
  }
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
  } catch (e) {
    showTestResult(e.message, true);
  }
});

$('#sendTestEmailBtn')?.addEventListener('click', async () => {
  showTestResult('Sending test email via Resend…');
  try {
    const r = await api('/api/admin/notifications/test-email', { method: 'POST', body: '{}' });
    showTestResult(`Email accepted by provider (Message ID: ${r.providerMessageId || 'n/a'}). Check inbox & Notifications tab.`);
  } catch (e) {
    showTestResult('Test email failed: ' + e.message, true);
  }
});

$('#sendTestWhatsAppBtn')?.addEventListener('click', async () => {
  showTestResult('Sending test WhatsApp template via Meta Cloud API…');
  try {
    const r = await api('/api/admin/notifications/test-whatsapp', { method: 'POST', body: '{}' });
    showTestResult(`WhatsApp accepted by provider (Message ID: ${r.providerMessageId || 'n/a'}). Actual delivery tracked via webhook.`);
  } catch (e) {
    showTestResult('Test WhatsApp failed: ' + e.message, true);
  }
});

// ----------------------------------------------------
// CUSTOMER PROFILES & IDS
// ----------------------------------------------------
function renderUsers(list) {
  const container = $('#userTable');
  const countBadge = $('#userCountBadge');
  if (countBadge) countBadge.textContent = `${list.length} of ${allUsers.length} customer(s)`;
  if (!list.length) {
    container.innerHTML = '<p style="padding:20px;color:#68717B">No matching customer profiles.</p>';
    return;
  }

  container.innerHTML = `<table>
    <thead><tr><th>CUSTOMER ID</th><th>NAME</th><th>MOBILE</th><th>TOTAL RIDES</th><th>FIRST BOOKED</th><th>ACTION</th></tr></thead>
    <tbody>
      ${list.map(u => `
        <tr>
          <td><b style="font-family:monospace;font-size:14px;background:#F1F5F9;border:1px solid #CBD5E1;padding:3px 8px;border-radius:4px">${esc(u.id)}</b></td>
          <td><b>${esc(u.name)}</b></td>
          <td><a href="tel:${esc(u.phone)}" style="color:#1D4ED8;font-weight:600">${esc(u.phone)}</a></td>
          <td><span style="display:inline-block;padding:2px 8px;background:${u.rides > 1 ? '#FEF3C7' : '#F1F5F9'};border-radius:12px;font-weight:700">${u.rides} ride${u.rides === 1 ? '' : 's'}</span></td>
          <td><small style="color:#64748B">${esc(new Date(u.created_at).toLocaleDateString('en-IN'))}</small></td>
          <td><button class="small-btn secondary" data-filter-customer="${esc(u.id)}">View Rides &rarr;</button></td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;

  container.querySelectorAll('[data-filter-customer]').forEach(btn => {
    btn.onclick = () => {
      switchTab('bookings');
      const searchBox = $('#bookingSearch');
      if (searchBox) {
        searchBox.value = btn.dataset.filterCustomer;
        filterBookings();
      }
    };
  });
}

function filterUsers() {
  const q = ($('#userSearch')?.value || '').toLowerCase().trim();
  const filtered = allUsers.filter(u => !q || [u.id, u.name, u.phone].some(v => String(v || '').toLowerCase().includes(q)));
  renderUsers(filtered);
}

$('#userSearch')?.addEventListener('input', filterUsers);
$('#refreshUsersBtn')?.addEventListener('click', () => loadUsers());

async function loadUsers() {
  try {
    allUsers = await api('/api/admin/users');
    filterUsers();
  } catch (e) {
    notice(e.message, true);
  }
}

// ----------------------------------------------------
// REVIEWS & RATINGS MANAGEMENT
// ----------------------------------------------------
function renderReviews(list) {
  const container = $('#reviewTable');
  const statBadge = $('#reviewStatBadge');
  if (allReviews.length && statBadge) {
    const approvedOnly = allReviews.filter(r => r.approved);
    const avg = approvedOnly.length ? (approvedOnly.reduce((sum, r) => sum + r.rating, 0) / approvedOnly.length).toFixed(1) : '5.0';
    statBadge.textContent = `★ ${avg} / 5 (${approvedOnly.length} active of ${allReviews.length})`;
  }
  if (!list.length) {
    container.innerHTML = '<p style="padding:20px;color:#68717B">No reviews yet.</p>';
    return;
  }

  container.innerHTML = `<table>
    <thead><tr><th>CUSTOMER</th><th>RATING</th><th>REVIEW MESSAGE</th><th>DATE</th><th>STATUS</th><th>ACTIONS</th></tr></thead>
    <tbody>
      ${list.map(r => `
        <tr>
          <td><b>${esc(r.name)}</b></td>
          <td><span style="color:#EAB308;font-size:16px">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span> <small>(${r.rating}/5)</small></td>
          <td style="max-width:320px;overflow-wrap:break-word">${esc(r.message)}</td>
          <td><small>${esc(new Date(r.created_at).toLocaleDateString('en-IN'))}</small></td>
          <td><span class="status ${r.approved ? 'Confirmed' : 'Rejected'}">${r.approved ? 'Approved' : 'Hidden'}</span></td>
          <td>
            <div style="display:flex;gap:6px">
              <button class="small-btn ${r.approved ? 'secondary' : ''}" data-toggle-review="${r.id}">${r.approved ? 'Hide' : 'Approve'}</button>
              <button class="small-btn danger" data-delete-review="${r.id}">Delete</button>
            </div>
          </td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;

  container.querySelectorAll('[data-toggle-review]').forEach(btn => {
    btn.onclick = async () => {
      try {
        const res = await api(`/api/admin/reviews/${btn.dataset.toggleReview}/status`, { method: 'POST' });
        notice(`Review ${res.approved ? 'approved' : 'hidden'}.`);
        loadReviews();
      } catch (e) { notice(e.message, true); }
    };
  });
  container.querySelectorAll('[data-delete-review]').forEach(btn => {
    btn.onclick = async () => {
      if (!confirm('Delete this review permanently?')) return;
      try {
        await api(`/api/admin/reviews/${btn.dataset.deleteReview}`, { method: 'DELETE' });
        notice('Review deleted.');
        loadReviews();
      } catch (e) { notice(e.message, true); }
    };
  });
}

$('#refreshReviewsBtn')?.addEventListener('click', () => loadReviews());
async function loadReviews() {
  try {
    allReviews = await api('/api/admin/reviews');
    renderReviews(allReviews);
  } catch (e) { notice(e.message, true); }
}

// ----------------------------------------------------
// FLEET MANAGEMENT
// ----------------------------------------------------
async function loadCars() {
  try {
    const d = await api('/api/admin/cars');
    const cars = d.cars || [];
    $('#carList').innerHTML = cars.map(c => `
      <div class="item-row">
        <img src="${esc(c.image_url)}" alt="${esc(c.name)}" onerror="this.style.display='none'">
        <div class="item-copy">
          <b>${esc(c.name)} ${c.active ? '' : '<small style="color:#B91C1C">(Hidden)</small>'}</b>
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
        f.elements.id.value = c.id;
        f.elements.name.value = c.name;
        f.elements.category.value = c.category;
        f.elements.seating_capacity.value = c.seating_capacity || 4;
        f.elements.luggage_capacity.value = c.luggage_capacity || '2 Large Bags';
        f.elements.ac_details.value = c.ac_details || 'Full AC';
        f.elements.starting_fare.value = c.starting_fare || '';
        f.elements.display_order.value = c.display_order || 0;
        f.elements.image_url.value = c.image_url;
        f.elements.description.value = c.description;
        f.elements.active.checked = Boolean(c.active);
        f.scrollIntoView({ behavior: 'smooth' });
      };
    });

    $$('[data-delete-car]').forEach(b => {
      b.onclick = async () => {
        if (confirm('Delete this vehicle/promotion?')) {
          await api(`/api/admin/cars/${b.dataset.deleteCar}`, { method: 'DELETE' });
          loadCars();
          notice('Vehicle removed.');
        }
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
      const uploadData = new FormData();
      uploadData.append('image_file', fileInput.files[0]);
      const headers = csrfToken ? { 'X-CSRF-Token': csrfToken } : {};
      const upRes = await fetch('/api/admin/upload-image', { method: 'POST', headers, body: uploadData });
      const upJson = await upRes.json();
      if (!upRes.ok) throw new Error(upJson.error || 'Image upload failed');
      f.elements.image_url.value = upJson.image_url;
    }
    const d = Object.fromEntries(new FormData(f));
    d.active = f.elements.active.checked;
    await api('/api/admin/cars', { method: 'POST', body: JSON.stringify(d) });
    f.reset();
    f.elements.id.value = '';
    notice('Vehicle saved successfully.');
    loadCars();
  } catch (err) { notice(err.message, true); }
});

// ----------------------------------------------------
// PAYMENT OPTIONS
// ----------------------------------------------------
async function loadPayments() {
  try {
    const d = await api('/api/public-data');
    $('#paymentList').innerHTML = d.payments.map(p => `
      <div class="item-row">
        <div class="item-copy"><b>${esc(p.name)}</b><small>${esc(p.details || 'No instructions provided')}</small></div>
        <button class="small-btn secondary" data-edit-payment="${p.id}">Edit</button>
        <button class="small-btn danger" data-delete-payment="${p.id}">Delete</button>
      </div>
    `).join('');

    $$('[data-edit-payment]').forEach(b => {
      b.onclick = () => {
        const p = d.payments.find(x => x.id === Number(b.dataset.editPayment));
        const f = $('#paymentForm');
        f.elements.id.value = p.id;
        f.elements.name.value = p.name;
        f.elements.details.value = p.details;
        f.scrollIntoView({ behavior: 'smooth' });
      };
    });
    $$('[data-delete-payment]').forEach(b => {
      b.onclick = async () => {
        if (confirm('Delete this payment option?')) {
          await api(`/api/admin/payments/${b.dataset.deletePayment}`, { method: 'DELETE' });
          loadPayments();
          notice('Payment option removed.');
        }
      };
    });
  } catch (e) { notice(e.message, true); }
}

$('#paymentForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget;
  const d = Object.fromEntries(new FormData(f));
  d.active = f.elements.active.checked;
  try {
    await api('/api/admin/payments', { method: 'POST', body: JSON.stringify(d) });
    f.reset();
    f.elements.id.value = '';
    notice('Payment option saved.');
    loadPayments();
  } catch (err) { notice(err.message, true); }
});

$('#settingsForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify(Object.fromEntries(new FormData(e.currentTarget)))
    });
    notice('Announcement saved.');
  } catch (err) { notice(err.message, true); }
});

$('#passwordForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/api/admin/password', {
      method: 'POST',
      body: JSON.stringify(Object.fromEntries(new FormData(e.currentTarget)))
    });
    e.currentTarget.reset();
    notice('Password updated successfully.');
  } catch (err) { notice(err.message, true); }
});

async function refreshAll() {
  await Promise.all([
    loadBookings(),
    loadNotifications(),
    loadUsers(),
    loadReviews(),
    loadCars(),
    loadPayments(),
    loadFarePrices(),
    loadNotificationSettings()
  ]);
}

setInterval(() => {
  if (!$('#dashboard').hidden) loadBookings();
}, 15000);

check();
