const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

const api = async (url, options = {}) => {
  const r = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    ...options
  });

  const d = await r.json().catch(() => ({
    error: 'Unexpected server response.'
  }));

  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function isValidBookingPhoneClient(val) {
  const raw = String(val || '').trim();
  if (!raw) return false;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) {
    const compact = raw.replace(/[\s()-]/g, '');
    if (compact.startsWith('+91')) {
      return digits.length === 12 && /^[6-9]\d{9}$/.test(digits.slice(2));
    }
    return /^\+[1-9]\d{7,14}$/.test(compact);
  }
  if (!/^[0-9\s()-]{10,16}$/.test(raw)) return false;
  if (digits.length === 10) return /^[6-9]\d{9}$/.test(digits);
  if (digits.length === 11 && digits.startsWith('0')) return /^[6-9]\d{9}$/.test(digits.slice(1));
  if (digits.length === 12 && digits.startsWith('91')) return /^[6-9]\d{9}$/.test(digits.slice(2));
  return false;
}

const yearEl = $('#year');
if (yearEl) yearEl.textContent = new Date().getFullYear();

$('#menuToggle')?.addEventListener('click', () => {
  document.querySelector('nav')?.classList.toggle('open');
});

document.querySelectorAll('nav a').forEach(a => {
  a.addEventListener('click', () => {
    document.querySelector('nav')?.classList.remove('open');
  });
});

// Date & Time defaults + past-date prevention
const dateInput = $('#pickupDate');
const returnDateInput = $('#returnDate');
function todayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
function refreshMinDate() {
  const minDay = todayIso();
  if (dateInput) {
    dateInput.min = minDay;
    if (!dateInput.value) dateInput.value = minDay;
  }
  if (returnDateInput) {
    returnDateInput.min = (dateInput?.value && dateInput.value >= minDay) ? dateInput.value : minDay;
  }
}
function defaultPickupTime() {
  const target = new Date(Date.now() + 90 * 60 * 1000);
  const mins = Math.ceil(target.getMinutes() / 15) * 15;
  target.setMinutes(mins, 0, 0);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  const minDay = todayIso();
  const targetDay = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  if (dateInput && targetDay > minDay && dateInput.value === minDay) {
    dateInput.value = targetDay;
  }
  return `${hh}:${mm}`;
}
refreshMinDate();
const timeInput = $('#pickupTime');
if (timeInput && !timeInput.value) {
  timeInput.value = defaultPickupTime();
}

dateInput?.addEventListener('change', () => {
  if (returnDateInput) {
    returnDateInput.min = dateInput.value || todayIso();
    if (returnDateInput.value && returnDateInput.value < returnDateInput.min) {
      returnDateInput.value = returnDateInput.min;
    }
  }
});

// ====================================================
// INSTANT 1-STEP BOOKING STATE
// ====================================================
let publicData = {};
let vehicleLimits = { Hatchback: 4, Sedan: 4, SUV: 6, XUV: 7, 'Premium SUV': 6, Premium: 4 };
let fleetCars = [];
let lastEstimateData = null;
let selectedCar = null;
let localReviews = [];
try {
  localReviews = JSON.parse(localStorage.getItem('northride_user_reviews') || '[]');
} catch {}

function setFieldErr(id, msg) {
  const el = document.getElementById(id);
  if (el) el.textContent = msg || '';
}

function clearAllErrors() {
  ['errPickup', 'errDropoff', 'errPickupDate', 'errReturnDate', 'errPickupTime', 'errName', 'errPhone', 'errEmail', 'errPassengers', 'errConsent']
    .forEach(id => setFieldErr(id, ''));
}

// Trip Type Pills
function setTripType(type) {
  const tripInput = $('#tripType');
  if (tripInput) tripInput.value = type;
  $$('.trip-pill').forEach(p => {
    p.classList.toggle('active', p.dataset.tripType === type);
  });

  const isRound = type.toLowerCase().includes('round');
  const isLocal = type.toLowerCase().includes('local');
  const retWrap = $('#returnDateWrap');
  const schedGrid = $('#bookingScheduleGrid');
  if (schedGrid) schedGrid.classList.toggle('has-return', isRound);
  if (retWrap) {
    retWrap.hidden = !isRound;
    if (isRound && returnDateInput && !returnDateInput.value) {
      returnDateInput.value = dateInput?.value || todayIso();
    }
  }

  const dropInput = $('#dropoff');
  const dropReq = $('#dropoffReqLabel');
  if (dropInput) {
    dropInput.placeholder = isLocal
      ? 'Local Chandigarh / 8 Hrs 80 Km (optional)'
      : (type.toLowerCase().includes('airport') ? 'Airport Terminal (e.g. Delhi IGI T3 or IXC)' : 'Where are you going?');
  }
  if (dropReq) dropReq.textContent = isLocal ? '(OPTIONAL)' : '*';

  scheduleFareEstimate();
}

$$('.trip-pill').forEach(pill => {
  pill.addEventListener('click', () => setTripType(pill.dataset.tripType));
});

// Swap Pickup & Drop
$('#swapLocationsBtn')?.addEventListener('click', () => {
  const p = $('#pickup');
  const d = $('#dropoff');
  if (!p || !d) return;
  const tmp = p.value;
  p.value = d.value;
  d.value = tmp;
  scheduleFareEstimate();
});

// Compact 1-Tap Cab Strip
function selectCarTile(car) {
  if (!car) return;
  selectedCar = car;
  if ($('#carCategory')) $('#carCategory').value = car.category || 'Sedan';
  if ($('#selectedCarId')) $('#selectedCarId').value = car.id || '';
  if ($('#selectedCarName')) $('#selectedCarName').value = car.name || '';

  $$('.instant-car-tile').forEach(tile => {
    const isSel = String(tile.dataset.carId) === String(car.id);
    tile.classList.toggle('selected', isSel);
    const chk = tile.querySelector('.ict-check');
    if (chk) chk.textContent = isSel ? '✓' : '';
  });

  syncPassengerLimit();
  updateFareBarUI();
}

function renderInstantFleetStrip() {
  const strip = $('#instantFleetStrip');
  if (!strip) return;

  if (!fleetCars.length) {
    strip.innerHTML = '<div class="loading-card" style="padding:12px">AC cabs available — call us for instant booking.</div>';
    return;
  }

  const estMap = new Map();
  if (Array.isArray(lastEstimateData?.fleetEstimates)) {
    lastEstimateData.fleetEstimates.forEach(fe => estMap.set(String(fe.carId), fe.estimate));
  }

  if (!selectedCar || !fleetCars.some(c => String(c.id) === String(selectedCar.id))) {
    selectedCar = fleetCars[0];
    if ($('#carCategory')) $('#carCategory').value = selectedCar.category || 'Sedan';
    if ($('#selectedCarId')) $('#selectedCarId').value = selectedCar.id || '';
    if ($('#selectedCarName')) $('#selectedCarName').value = selectedCar.name || '';
  }

  strip.innerHTML = fleetCars.map(c => {
    const est = estMap.get(String(c.id));
    const isSel = selectedCar && String(selectedCar.id) === String(c.id);
    const hasExactFare = Boolean(est && !est.isOnRequest && est.displayFare);
    const rightBadge = hasExactFare
      ? `<div class="ict-price has-fare">${esc(est.displayFare)}</div>`
      : (c.starting_fare
        ? `<div class="ict-price">From ₹${Number(c.starting_fare).toLocaleString('en-IN')}</div>`
        : `<div class="ict-price ict-spec-tag">${esc(c.ac_details || 'Full AC')}</div>`);

    return `
      <button type="button" class="instant-car-tile ${isSel ? 'selected' : ''}" data-car-id="${esc(c.id)}">
        <img src="${esc(c.image_url)}" alt="${esc(c.name)}" loading="lazy" onerror="this.style.display='none'">
        <div class="ict-body">
          <strong>${esc(c.name)}</strong>
          <small>${Number(c.seating_capacity) || 4} Seats &bull; ${esc(c.luggage_capacity || '2 Bags')}</small>
        </div>
        ${rightBadge}
        <span class="ict-check" aria-hidden="true">${isSel ? '✓' : ''}</span>
      </button>
    `;
  }).join('');

  strip.querySelectorAll('.instant-car-tile').forEach(tile => {
    tile.addEventListener('click', () => {
      const car = fleetCars.find(x => String(x.id) === String(tile.dataset.carId));
      if (car) selectCarTile(car);
    });
  });

  updateFareBarUI();
}

function getSelectedEstimate() {
  if (!lastEstimateData) return null;
  if (selectedCar && Array.isArray(lastEstimateData.fleetEstimates)) {
    const found = lastEstimateData.fleetEstimates.find(fe => String(fe.carId) === String(selectedCar.id));
    if (found?.estimate) return found.estimate;
  }
  return lastEstimateData;
}

function updateFareBarUI() {
  const boxEl = $('#fareEstimateBox');
  const valEl = $('#fareEstimateValue');
  const metaEl = $('#fareEstimateMeta');
  if (!valEl) return;

  const isLocal = ($('#tripType')?.value || '').toLowerCase().includes('local');
  const dropoff = ($('#dropoff')?.value || '').trim();
  const est = getSelectedEstimate();
  const carLabel = selectedCar ? `${selectedCar.name} (${selectedCar.category})` : ($('#carCategory')?.value || 'Sedan');
  const defaultMeta = 'Tolls, parking & state taxes extra at actuals. Final fare confirmed before dispatch.';

  if (!dropoff && !isLocal) {
    if (boxEl) boxEl.hidden = true;
    valEl.textContent = '';
    if (metaEl) metaEl.textContent = defaultMeta;
    return;
  }

  if (boxEl) boxEl.hidden = false;
  if (!est) {
    valEl.textContent = `Calculating live fare — ${carLabel}`;
    if (metaEl) metaEl.textContent = defaultMeta;
  } else if (est.isOnRequest) {
    valEl.textContent = `${est.displayFare || 'On request'} — ${carLabel}`;
    if (metaEl) metaEl.textContent = est.breakdown?.note || 'Our team will confirm the final fare before dispatch.';
  } else {
    valEl.textContent = `${est.displayFare} — ${carLabel}`;
    if (metaEl) {
      const dist = est.estimatedDistanceKm ? `~${est.estimatedDistanceKm} km • ` : '';
      metaEl.textContent = `${dist}${defaultMeta}`;
    }
  }
}

let fareEstimateTimer = null;
async function refreshFareEstimate() {
  const pickup = ($('#pickup')?.value || '').trim();
  let dropoff = ($('#dropoff')?.value || '').trim();
  const tripType = $('#tripType')?.value || 'One Way';
  const carCategory = $('#carCategory')?.value || 'Sedan';
  const returnDate = ($('#returnDate')?.value || '').trim();

  if (!dropoff && tripType.toLowerCase().includes('local')) {
    dropoff = `${pickup || 'Chandigarh'} Local Rental`;
  }
  if (!dropoff) {
    updateFareBarUI();
    return;
  }

  try {
    lastEstimateData = await api('/api/fare-estimate', {
      method: 'POST',
      body: JSON.stringify({ pickup, dropoff, tripType, carCategory, returnDate })
    });
    renderInstantFleetStrip();
  } catch {
    updateFareBarUI();
  }
}

function scheduleFareEstimate() {
  if (fareEstimateTimer) clearTimeout(fareEstimateTimer);
  fareEstimateTimer = setTimeout(refreshFareEstimate, 220);
}

$('#pickup')?.addEventListener('input', scheduleFareEstimate);
$('#dropoff')?.addEventListener('input', scheduleFareEstimate);
returnDateInput?.addEventListener('change', scheduleFareEstimate);

function syncPassengerLimit() {
  const paxSel = $('#passengerCount');
  const paxHint = $('#passengerHint');
  if (!paxSel) return;
  const cat = $('#carCategory')?.value || 'Sedan';
  const max = selectedCar ? Number(selectedCar.seating_capacity || vehicleLimits[cat] || 4) : Number(vehicleLimits[cat] || 4);
  const current = Math.min(Number(paxSel.value || 2), max);

  paxSel.innerHTML = '';
  for (let i = 1; i <= max; i++) {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `${i} Passenger${i === 1 ? '' : 's'}`;
    if (i === current) opt.selected = true;
    paxSel.appendChild(opt);
  }
  if (paxHint) {
    paxHint.textContent = `Max ${max} for ${selectedCar?.name || cat}`;
  }
}

// Reviews UI
function updateReviewUI(summary, reviewsList) {
  const reviewCount = document.querySelector('#reviewCount');
  const reviewScore = document.querySelector('.reviews-score');
  const reviewStars = document.querySelector('.reviews-stars');
  const reviewsGrid = document.querySelector('#reviewsGrid');
  const heroReviewCount = document.querySelector('#heroReviewCount');
  const recommendRate = document.querySelector('#recommendRate');

  if (summary) {
    const total = Number(summary.count || 525);
    const average = Number(summary.average || 4.9);
    const rounded = Math.round(average);

    if (reviewCount) reviewCount.textContent = `${total} Verified Customer Ratings`;
    if (heroReviewCount) heroReviewCount.textContent = `${total}+`;
    if (reviewScore) reviewScore.innerHTML = `${average.toFixed(1)}<span>/5</span>`;
    if (reviewStars) {
      reviewStars.textContent = '★'.repeat(rounded) + '☆'.repeat(5 - rounded);
      reviewStars.setAttribute('aria-label', `Average rating ${average.toFixed(1)} out of 5 stars`);
    }
    if (recommendRate) recommendRate.textContent = `${summary.recommendationRate || 98}%`;

    const starCounts = {
      5: summary.stars_5 ?? 464,
      4: summary.stars_4 ?? 50,
      3: summary.stars_3 ?? 9,
      2: summary.stars_2 ?? 2,
      1: summary.stars_1 ?? 1
    };
    const starPcts = {
      5: summary.pct_5 ?? Math.round((starCounts[5] / total) * 100),
      4: summary.pct_4 ?? Math.round((starCounts[4] / total) * 100),
      3: summary.pct_3 ?? Math.round((starCounts[3] / total) * 100),
      2: summary.pct_2 ?? Math.round((starCounts[2] / total) * 100),
      1: summary.pct_1 ?? Math.round((starCounts[1] / total) * 100)
    };

    for (let s = 1; s <= 5; s++) {
      const countEl = document.querySelector(`#statStars${s}`);
      const pctEl = document.querySelector(`#pctStars${s}`);
      const fillEl = document.querySelector(`#barFill${s}`);
      if (countEl) countEl.textContent = starCounts[s];
      if (pctEl) pctEl.textContent = starPcts[s] > 0 ? `${starPcts[s]}%` : '<1%';
      if (fillEl) fillEl.style.width = `${Math.max(starPcts[s], 1)}%`;
    }
  }

  if (reviewsGrid) {
    let list = Array.isArray(reviewsList) ? [...reviewsList] : [];
    if (localReviews.length > 0) {
      const existingIds = new Set(list.map(r => r.id));
      const existingKey = new Set(list.map(r => `${r.name}_${r.message}`));
      localReviews.forEach(lr => {
        if (!existingIds.has(lr.id) && !existingKey.has(`${lr.name}_${lr.message}`)) {
          list.unshift(lr);
        }
      });
    }

    if (list.length > 0) {
      reviewsGrid.innerHTML = list.map(r => `
        <article class="review-card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <div class="review-stars" aria-label="${Number(r.rating) || 5} stars">
              ${'★'.repeat(Math.min(5, Math.max(1, Number(r.rating) || 5)))}${'☆'.repeat(5 - Math.min(5, Math.max(1, Number(r.rating) || 5)))}
            </div>
            ${r.route ? `<span class="review-route-badge">📍 ${esc(r.route)}</span>` : ''}
          </div>
          <h3>${esc(r.name)}</h3>
          <p>${esc(r.message)}</p>
          <div class="review-foot">
            <span class="review-verified-pill">✓ Verified Rider</span>
            <small>${esc(new Date(r.created_at || Date.now()).toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' }))}</small>
          </div>
        </article>
      `).join('');
    }
  }
}

function updateFarePrices(farePrices) {
  if (!farePrices || typeof farePrices !== 'object') return;
  const fareKeyMap = {
    'Chandigarh to Delhi': 'chandigarh_delhi',
    'Chandigarh to Noida': 'chandigarh_noida',
    'Chandigarh to Ghaziabad': 'chandigarh_ghaziabad',
    'Chandigarh to Gurugram': 'chandigarh_gurugram',
    'Chandigarh to Patiala': 'chandigarh_patiala',
    'Chandigarh to Ludhiana': 'chandigarh_ludhiana',
    'Chandigarh to Amritsar': 'chandigarh_amritsar'
  };
  document.querySelectorAll('.fare-card').forEach(card => {
    const link = card.querySelector('.fare-book-link');
    const route = link?.dataset?.fareRoute;
    const priceKey = fareKeyMap[route];
    if (priceKey && farePrices[priceKey]) {
      const priceVal = Number(farePrices[priceKey]);
      const priceEl = card.querySelector('.fare-price');
      if (priceEl && !priceEl.classList.contains('fare-price-request') && Number.isFinite(priceVal) && priceVal > 0) {
        priceEl.textContent = '₹' + priceVal.toLocaleString('en-IN');
      }
    }
  });
}

async function loadPublic() {
  try {
    publicData = await api('/api/public-data');
    if (publicData.vehicleLimits) vehicleLimits = publicData.vehicleLimits;
    fleetCars = Array.isArray(publicData.cars) ? publicData.cars : [];
    if (fleetCars.length && !selectedCar) {
      selectedCar = fleetCars[0];
      if ($('#carCategory')) $('#carCategory').value = selectedCar.category || 'Sedan';
      if ($('#selectedCarId')) $('#selectedCarId').value = selectedCar.id || '';
      if ($('#selectedCarName')) $('#selectedCarName').value = selectedCar.name || '';
    }

    syncPassengerLimit();
    updateReviewUI(publicData.reviewSummary, publicData.reviews);
    updateFarePrices(publicData.farePrices);
    renderInstantFleetStrip();

    const paySelect = $('#paymentMethod');
    if (paySelect && Array.isArray(publicData.payments) && publicData.payments.length > 0) {
      paySelect.innerHTML = publicData.payments.map(p =>
        `<option value="${esc(p.name)}" data-details="${esc(p.details || '')}">${esc(p.name)}</option>`
      ).join('');
      paySelect.value = publicData.payments[0].name;
      const hint = $('#paymentHint');
      if (hint) hint.textContent = paySelect.selectedOptions[0]?.dataset.details || '';
      paySelect.addEventListener('change', () => {
        if (hint) hint.textContent = paySelect.selectedOptions[0]?.dataset.details || '';
      });
    }

    const gallery = $('#carGallery');
    if (gallery) {
      gallery.innerHTML = fleetCars.length
        ? fleetCars.map(c => {
          const fareLine = c.starting_fare ? `<span class="car-spec-pill car-fare-pill">From ₹${Number(c.starting_fare).toLocaleString('en-IN')}</span>` : '';
          return `
          <article class="car-card">
            <img class="car-image"
                 src="${esc(c.image_url)}"
                 alt="${esc(c.name)} - Chandigarh Taxi Service"
                 loading="lazy"
                 decoding="async"
                 onerror="this.style.display='none'">
            <div class="car-info">
              <div class="car-meta">
                <span>${esc(c.category)}</span>
                <span>AVAILABLE</span>
              </div>
              <h3>${esc(c.name)}</h3>
              <p>${esc(c.description)}</p>
              <div class="car-specs">
                <span class="car-spec-pill">👥 ${Number(c.seating_capacity) || 4} Seats</span>
                <span class="car-spec-pill">🧳 ${esc(c.luggage_capacity || '2 Large Bags')}</span>
                <span class="car-spec-pill">❄ ${esc(c.ac_details || 'Full AC')}</span>
                ${fareLine}
              </div>
              <a class="car-book" href="#booking" data-select-car-id="${esc(c.id)}">
                Book this vehicle <span>&rarr;</span>
              </a>
            </div>
          </article>`;
        }).join('')
        : '<p style="padding:20px;color:#475569">AC cabs available for local and outstation trips. Call us anytime.</p>';

      gallery.querySelectorAll('[data-select-car-id]').forEach(link => {
        link.addEventListener('click', () => {
          const car = fleetCars.find(x => String(x.id) === String(link.dataset.selectCarId));
          if (car) selectCarTile(car);
        });
      });
    }

    // Upper One-Way Fare Cards still auto-fill Pickup/Drop and scroll smoothly to #booking
    document.querySelectorAll('.fare-book-link[data-fare-route]').forEach(link => {
      link.addEventListener('click', () => {
        const route = link.dataset.fareRoute;
        if (route && route.includes(' to ')) {
          const parts = route.split(' to ');
          if ($('#pickup') && parts[0]) $('#pickup').value = parts[0].trim();
          if ($('#dropoff') && parts[1]) $('#dropoff').value = parts[1].trim();
          setTripType('One Way');
          scheduleFareEstimate();
          setTimeout(() => $('#name')?.focus(), 450);
        }
      });
    });
  } catch (e) {
    console.warn('Failed to load public data:', e.message);
  }
}

// ====================================================
// INSTANT 1-STEP SUBMISSION + SUCCESS SCREEN
// ====================================================
let isBookingSubmitting = false;
$('#bookingForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (isBookingSubmitting) return;

  clearAllErrors();
  const btn = $('#submitBooking');
  const msg = $('#bookingMessage');
  const formEl = e.currentTarget;
  const f = new FormData(formEl);
  const payload = Object.fromEntries(f.entries());
  payload.whatsappOptIn = Boolean($('#whatsappOptIn')?.checked);
  payload.passengerCount = Number(payload.passengerCount || 1);
  if (payload.selectedCarId) payload.selectedCarId = Number(payload.selectedCarId);
  if (!payload.paymentMethod) payload.paymentMethod = 'Cash';

  const isLocal = String(payload.tripType || '').toLowerCase().includes('local');
  const isRound = String(payload.tripType || '').toLowerCase().includes('round');
  if (!payload.dropoff && isLocal) {
    payload.dropoff = `${payload.pickup || 'Chandigarh'} Local Rental`;
  }

  let ok = true;
  if (!payload.pickup || !payload.pickup.trim()) {
    setFieldErr('errPickup', 'Please enter a pickup location.');
    ok = false;
  }
  if (!payload.dropoff || !payload.dropoff.trim()) {
    setFieldErr('errDropoff', 'Please enter a drop location.');
    ok = false;
  }
  if (!payload.pickupDate) {
    setFieldErr('errPickupDate', 'Please select your journey date.');
    ok = false;
  }
  if (!payload.pickupTime) {
    setFieldErr('errPickupTime', 'Please choose a pickup time.');
    ok = false;
  }
  if (payload.pickupDate && payload.pickupTime) {
    const dt = new Date(`${payload.pickupDate}T${payload.pickupTime}:00+05:30`);
    if (Number.isNaN(dt.getTime()) || dt < new Date(Date.now() - 15 * 60 * 1000)) {
      setFieldErr('errPickupTime', 'Journey date & time cannot be in the past.');
      ok = false;
    }
  }
  if (isRound) {
    if (!payload.returnDate) {
      setFieldErr('errReturnDate', 'Please select a return date for Round Trip.');
      ok = false;
    } else if (payload.returnDate < payload.pickupDate) {
      setFieldErr('errReturnDate', 'Return date must be on or after journey date.');
      ok = false;
    }
  }
  if (!payload.name || payload.name.trim().length < 2) {
    setFieldErr('errName', 'Please enter your full name.');
    ok = false;
  }
  if (!isValidBookingPhoneClient(payload.phone)) {
    setFieldErr('errPhone', 'Enter a valid 10-digit Indian mobile or +country code number.');
    ok = false;
  }
  if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(payload.email.trim())) {
    setFieldErr('errEmail', 'Enter a valid email address or leave blank.');
    ok = false;
  }
  if (!ok) {
    msg.className = 'message error';
    msg.textContent = 'Please fill in the highlighted required details above.';
    return;
  }

  isBookingSubmitting = true;
  btn.disabled = true;
  btn.textContent = 'Booking Your Ride…';
  msg.className = 'message';
  msg.textContent = '';

  try {
    const d = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    const support = d.support || publicData.support || {};
    const supportPhone = support.primaryPhone || '+91 98723 47745';
    const supportTel = supportPhone.replace(/[^\d+]/g, '');
    const waUrl = support.whatsappUrl
      ? `${support.whatsappUrl}?text=${encodeURIComponent(`Hi NorthRide Cabs, my booking reference is ${d.reference} (${payload.pickup} to ${payload.dropoff}).`)}`
      : '';
    const fareLine = d.displayFare || (d.estimatedFare ? `₹${Number(d.estimatedFare).toLocaleString('en-IN')}` : 'On request');

    const successScreen = $('#bookingSuccessScreen');
    if (successScreen) {
      formEl.hidden = true;
      successScreen.hidden = false;
      successScreen.innerHTML = `
        <div class="success-check-circle" aria-hidden="true">✓</div><br>
        <span class="success-badge">PENDING ADMIN CONFIRMATION</span>
        <h3>${d.isDuplicate ? 'BOOKING REQUEST ALREADY RECEIVED!' : 'BOOKING REQUEST RECEIVED!'}</h3>
        <p class="success-lead">Your booking reference is <b class="ref-code">${esc(d.reference)}</b>.<br>
        Your request is currently pending confirmation from NorthRide Cabs. We will contact you shortly.</p>

        <div class="confirm-grid">
          <div><span>Booking Reference</span><b>${esc(d.reference)}</b></div>
          <div><span>Status</span><b class="status-pill-pending">Pending Confirmation</b></div>
          <div><span>Route</span><b>${esc(payload.pickup)} &rarr; ${esc(payload.dropoff)}</b></div>
          <div><span>Schedule</span><b>${esc(payload.pickupDate)} at ${esc(payload.pickupTime)}</b></div>
          <div><span>Vehicle</span><b>${esc(payload.selectedCarName || payload.carCategory)}</b></div>
          <div><span>Indicative Fare</span><b>${esc(fareLine)}</b></div>
        </div>

        <p class="confirm-next"><b>What happens next?</b> Our Chandigarh booking desk has been alerted and will review vehicle availability, confirm your final fare, and update you on WhatsApp/call.</p>

        <div class="confirm-actions">
          <a class="btn btn-forest" href="tel:${esc(supportTel)}">&#9742; Call Now (${esc(supportPhone)})</a>
          ${waUrl ? `<a class="btn btn-whatsapp" href="${esc(waUrl)}" target="_blank" rel="noopener">WhatsApp Contact</a>` : ''}
          <button type="button" id="bookAnotherBtn" class="btn btn-outline-forest">Book Another Ride</button>
        </div>
      `;

      $('#bookAnotherBtn')?.addEventListener('click', () => {
        successScreen.hidden = true;
        formEl.hidden = false;
        formEl.reset();
        lastEstimateData = null;
        if ($('#pickup')) $('#pickup').value = 'Chandigarh';
        refreshMinDate();
        if (timeInput) timeInput.value = defaultPickupTime();
        setTripType('One Way');
        renderInstantFleetStrip();
        updateFareBarUI();
        btn.disabled = false;
        btn.textContent = 'Book Ride Now →';
      });
    }

    const top = $('#booking').getBoundingClientRect().top + window.scrollY - 82;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  } catch (err) {
    msg.className = 'message error';
    msg.textContent = err.message || 'Booking submission failed. Your details are preserved — please try again or call us.';
    btn.disabled = false;
    btn.textContent = 'Book Ride Now →';
  } finally {
    setTimeout(() => { isBookingSubmitting = false; }, 1500);
  }
});

// Reviews toggle & submit
const writeReviewBtn = document.querySelector('#writeReviewBtn');
const reviewForm = document.querySelector('#reviewForm');

if (writeReviewBtn && reviewForm) {
  writeReviewBtn.addEventListener('click', () => {
    reviewForm.hidden = !reviewForm.hidden;
    if (!reviewForm.hidden) {
      reviewForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
      document.querySelector('#reviewName')?.focus();
    }
  });
}

if (reviewForm) {
  reviewForm.addEventListener('submit', async e => {
    e.preventDefault();
    const submitBtn = reviewForm.querySelector('button[type="submit"]');
    const messageBox = document.querySelector('#reviewFormMessage');
    const nameVal = document.querySelector('#reviewName')?.value.trim();
    const ratingVal = Number(document.querySelector('#reviewRating')?.value);
    const routeVal = document.querySelector('#reviewRoute')?.value.trim() || '';
    const msgVal = document.querySelector('#reviewMessage')?.value.trim();

    if (!nameVal || !ratingVal || !msgVal) {
      if (messageBox) {
        messageBox.textContent = 'Please fill out your name, rating and feedback.';
        messageBox.className = 'message error';
      }
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting your rating…';
    if (messageBox) messageBox.textContent = '';

    try {
      const result = await api('/api/reviews', {
        method: 'POST',
        body: JSON.stringify({ name: nameVal, rating: ratingVal, route: routeVal, message: msgVal })
      });

      if (result.review) {
        localReviews.unshift(result.review);
        try { localStorage.setItem('northride_user_reviews', JSON.stringify(localReviews)); } catch {}
      }

      if (messageBox) {
        messageBox.textContent = `✓ Thank you, ${nameVal}! Your ${ratingVal}★ rating has been saved successfully.`;
        messageBox.className = 'message success';
      }
      reviewForm.reset();

      if (!publicData) publicData = {};
      if (!Array.isArray(publicData.reviews)) publicData.reviews = [];
      if (result.review) publicData.reviews.unshift(result.review);
      if (result.reviewSummary) publicData.reviewSummary = result.reviewSummary;
      updateReviewUI(publicData.reviewSummary, publicData.reviews);
    } catch (error) {
      if (messageBox) {
        messageBox.textContent = error.message || 'Rating could not be saved. Please try again.';
        messageBox.className = 'message error';
      }
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit review';
    }
  });
}

syncPassengerLimit();
loadPublic();
