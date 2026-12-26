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

// Date defaults & past-date prevention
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
// 3-STEP BOOKING WIZARD STATE
// ====================================================
let publicData = {};
let vehicleLimits = { Hatchback: 4, Sedan: 4, SUV: 6, XUV: 7, 'Premium SUV': 6, Premium: 4 };
let currentStep = 1;
let maxReachedStep = 1;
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
  ['errPickup', 'errDropoff', 'errPickupDate', 'errReturnDate', 'errPickupTime', 'errVehicle', 'errName', 'errPhone', 'errEmail', 'errPassengers', 'errConsent']
    .forEach(id => setFieldErr(id, ''));
}

function goToStep(stepNum) {
  currentStep = stepNum;
  if (stepNum > maxReachedStep) maxReachedStep = stepNum;

  $$('.wizard-pane').forEach(pane => {
    const isActive = Number(pane.dataset.step) === stepNum;
    pane.hidden = !isActive;
    pane.classList.toggle('active', isActive);
  });

  $$('.wizard-step').forEach(btn => {
    const n = Number(btn.dataset.stepNav);
    const isDone = n < stepNum;
    btn.classList.toggle('active', n === stepNum);
    btn.classList.toggle('done', isDone);
    btn.classList.toggle('completed', isDone);
    btn.disabled = n > maxReachedStep;
    const numEl = btn.querySelector('.step-num');
    if (numEl) numEl.textContent = isDone ? '✓' : String(n);
  });

  if (stepNum === 2) {
    renderWizardFleet();
    refreshFareEstimate();
  }
  if (stepNum === 3) {
    syncPassengerLimit();
    populateTripSummary();
  }

  const bookingSection = $('#booking');
  if (bookingSection && stepNum > 1) {
    const top = bookingSection.getBoundingClientRect().top + window.scrollY - 82;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }
}

$$('.wizard-step').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = Number(btn.dataset.stepNav);
    if (target <= maxReachedStep) goToStep(target);
  });
});

$$('[data-jump-step]').forEach(btn => {
  btn.addEventListener('click', () => goToStep(Number(btn.dataset.jumpStep)));
});

// Trip Type Pills
function setTripType(type) {
  const tripInput = $('#tripType');
  if (tripInput) tripInput.value = type;
  $$('.trip-pill').forEach(p => {
    p.classList.toggle('active', p.dataset.tripType === type);
  });
  const isRound = type.toLowerCase().includes('round');
  const retWrap = $('#returnDateWrap');
  if (retWrap) {
    retWrap.hidden = !isRound;
    if (isRound && returnDateInput && !returnDateInput.value) {
      returnDateInput.value = dateInput?.value || todayIso();
    }
  }
  scheduleFareEstimate();
}

$$('.trip-pill').forEach(pill => {
  pill.addEventListener('click', () => setTripType(pill.dataset.tripType));
});

// 1-Tap Popular Route Chips
$$('.route-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    const p = chip.dataset.quickPickup || 'Chandigarh';
    const d = chip.dataset.quickDropoff || '';
    if ($('#pickup')) $('#pickup').value = p;
    if ($('#dropoff')) $('#dropoff').value = d;
    $$('.route-chip').forEach(c => c.classList.toggle('active', c === chip));
    setFieldErr('errPickup', '');
    setFieldErr('errDropoff', '');
    scheduleFareEstimate();
  });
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

// Step 1 Validation
function validateStep1() {
  clearAllErrors();
  let ok = true;
  const pickup = ($('#pickup')?.value || '').trim();
  const dropoff = ($('#dropoff')?.value || '').trim();
  const pickupDate = ($('#pickupDate')?.value || '').trim();
  const pickupTime = ($('#pickupTime')?.value || '').trim();
  const tripType = $('#tripType')?.value || 'One Way';
  const returnDate = ($('#returnDate')?.value || '').trim();

  if (!pickup) { setFieldErr('errPickup', 'Please enter a pickup location.'); ok = false; }
  if (!dropoff) { setFieldErr('errDropoff', 'Please enter a drop location.'); ok = false; }
  if (!pickupDate) { setFieldErr('errPickupDate', 'Please select your journey date.'); ok = false; }
  if (!pickupTime) { setFieldErr('errPickupTime', 'Please choose a pickup time.'); ok = false; }

  if (pickupDate && pickupTime) {
    const dt = new Date(`${pickupDate}T${pickupTime}:00+05:30`);
    if (Number.isNaN(dt.getTime()) || dt < new Date(Date.now() - 15 * 60 * 1000)) {
      setFieldErr('errPickupTime', 'Journey date & time cannot be in the past.');
      ok = false;
    }
  } else if (pickupDate && pickupDate < todayIso()) {
    setFieldErr('errPickupDate', 'Cannot select a past date.');
    ok = false;
  }

  if (tripType.toLowerCase().includes('round')) {
    if (!returnDate) {
      setFieldErr('errReturnDate', 'Please select a return date for Round Trip.');
      ok = false;
    } else if (returnDate < pickupDate) {
      setFieldErr('errReturnDate', 'Return date must be on or after journey date.');
      ok = false;
    }
  }

  return ok;
}

$('#step1NextBtn')?.addEventListener('click', () => {
  if (validateStep1()) goToStep(2);
});

$('#step2BackBtn')?.addEventListener('click', () => goToStep(1));
$('#step2NextBtn')?.addEventListener('click', () => {
  setFieldErr('errVehicle', '');
  if (!selectedCar && fleetCars.length > 0) {
    selectCarCard(fleetCars[0]);
  }
  goToStep(3);
});
$('#step3BackBtn')?.addEventListener('click', () => goToStep(2));

// Step 2: Fleet Cards & Breakdown
function selectCarCard(car) {
  if (!car) return;
  selectedCar = car;
  $('#carCategory').value = car.category || 'Sedan';
  $('#selectedCarId').value = car.id || '';
  $('#selectedCarName').value = car.name || '';

  $$('.wizard-car-card').forEach(card => {
    card.classList.toggle('selected', String(card.dataset.carId) === String(car.id));
    const btn = card.querySelector('.select-ride-btn');
    if (btn) {
      btn.textContent = String(card.dataset.carId) === String(car.id) ? '✓ Selected' : 'Select Ride';
    }
  });

  syncPassengerLimit();
  updateBreakdownUI();
}

function renderWizardFleet() {
  const grid = $('#wizardFleetGrid');
  if (!grid) return;

  if (!fleetCars.length) {
    grid.innerHTML = '<div class="loading-card">No active vehicles available right now. Please call us for immediate dispatch.</div>';
    return;
  }

  const estMap = new Map();
  if (Array.isArray(lastEstimateData?.fleetEstimates)) {
    lastEstimateData.fleetEstimates.forEach(fe => estMap.set(String(fe.carId), fe.estimate));
  }

  if (!selectedCar || !fleetCars.some(c => String(c.id) === String(selectedCar.id))) {
    selectedCar = fleetCars[0];
    $('#carCategory').value = selectedCar.category || 'Sedan';
    $('#selectedCarId').value = selectedCar.id || '';
    $('#selectedCarName').value = selectedCar.name || '';
  }

  grid.innerHTML = fleetCars.map(c => {
    const est = estMap.get(String(c.id));
    const isSel = selectedCar && String(selectedCar.id) === String(c.id);
    const priceDisplay = est && !est.isOnRequest
      ? est.displayFare
      : (c.starting_fare ? `From ₹${Number(c.starting_fare).toLocaleString('en-IN')}` : 'On request');

    return `
      <article class="wizard-car-card ${isSel ? 'selected' : ''}" data-car-id="${esc(c.id)}">
        <div class="wcar-img-wrap">
          <img src="${esc(c.image_url)}" alt="${esc(c.name)}" loading="lazy" onerror="this.style.display='none'">
          <span class="wcar-cat">${esc(c.category)}</span>
          <span class="wcar-avail">Available</span>
        </div>
        <div class="wcar-body">
          <h4>${esc(c.name)}</h4>
          <p class="wcar-desc">${esc(c.description || '')}</p>
          <div class="car-specs">
            <span class="car-spec-pill">👥 ${Number(c.seating_capacity) || 4} Seats</span>
            <span class="car-spec-pill">🧳 ${esc(c.luggage_capacity || '2 Large Bags')}</span>
            <span class="car-spec-pill">❄ ${esc(c.ac_details || 'Full AC')}</span>
          </div>
          <div class="wcar-foot">
            <div class="wcar-price">
              <small>Est. Fare</small>
              <strong>${esc(priceDisplay)}</strong>
            </div>
            <button type="button" class="btn btn-forest select-ride-btn" data-pick-car="${esc(c.id)}">
              ${isSel ? '✓ Selected' : 'Select Ride'}
            </button>
          </div>
        </div>
      </article>
    `;
  }).join('');

  grid.querySelectorAll('[data-pick-car]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const car = fleetCars.find(x => String(x.id) === String(btn.dataset.pickCar));
      if (car) selectCarCard(car);
    });
  });

  grid.querySelectorAll('.wizard-car-card').forEach(card => {
    card.addEventListener('click', () => {
      const car = fleetCars.find(x => String(x.id) === String(card.dataset.carId));
      if (car) selectCarCard(car);
    });
  });

  updateBreakdownUI();
}

function getSelectedEstimate() {
  if (!lastEstimateData) return null;
  if (selectedCar && Array.isArray(lastEstimateData.fleetEstimates)) {
    const found = lastEstimateData.fleetEstimates.find(fe => String(fe.carId) === String(selectedCar.id));
    if (found?.estimate) return found.estimate;
  }
  return lastEstimateData;
}

function updateBreakdownUI() {
  const valEl = $('#fareEstimateValue');
  const metaEl = $('#fareEstimateMeta');
  const distEl = $('#bdDistance');
  const baseEl = $('#bdBaseFare');
  const perKmEl = $('#bdPerKm');
  if (!valEl) return;

  const est = getSelectedEstimate();
  if (!est) {
    valEl.textContent = 'Calculating estimate…';
    return;
  }

  const carLabel = selectedCar ? `${selectedCar.name} (${selectedCar.category})` : ($('#carCategory')?.value || 'Sedan');
  if (est.isOnRequest) {
    valEl.textContent = `${est.displayFare || 'On request'} — ${carLabel}`;
    if (distEl) distEl.textContent = est.estimatedDistanceKm ? `~${est.estimatedDistanceKm} km` : 'To be confirmed';
    if (baseEl) baseEl.textContent = 'On request';
    if (perKmEl) perKmEl.textContent = est.breakdown?.perKmRateNote || 'Confirmed before dispatch';
    if (metaEl) metaEl.textContent = est.breakdown?.note || 'Our team will confirm the final fare before dispatch.';
  } else {
    valEl.textContent = `${est.displayFare} — ${carLabel}`;
    if (distEl) distEl.textContent = est.estimatedDistanceKm ? `~${est.estimatedDistanceKm} km` : 'Standard route';
    if (baseEl) baseEl.textContent = est.displayFare;
    if (perKmEl) perKmEl.textContent = est.breakdown?.perKmRateNote || 'Per category rate beyond allowance';
    if (metaEl) metaEl.textContent = `${est.breakdown?.note || 'Indicative estimate'}. Final fare confirmed by NorthRide Cabs before dispatch.`;
  }
}

let fareEstimateTimer = null;
async function refreshFareEstimate() {
  const pickup = ($('#pickup')?.value || '').trim();
  const dropoff = ($('#dropoff')?.value || '').trim();
  const tripType = $('#tripType')?.value || 'One Way';
  const carCategory = $('#carCategory')?.value || 'Sedan';
  const returnDate = ($('#returnDate')?.value || '').trim();

  if (!dropoff) return;

  try {
    lastEstimateData = await api('/api/fare-estimate', {
      method: 'POST',
      body: JSON.stringify({ pickup, dropoff, tripType, carCategory, returnDate })
    });
    if (currentStep === 2) renderWizardFleet();
    else updateBreakdownUI();
    if (currentStep === 3) populateTripSummary();

    const s1Prev = $('#step1FarePreview');
    if (s1Prev) {
      if (lastEstimateData && !lastEstimateData.isOnRequest && lastEstimateData.displayFare) {
        s1Prev.hidden = false;
        s1Prev.textContent = `Est. ${carCategory} Fare: ${lastEstimateData.displayFare} • Pick exact vehicle in Step 2`;
      } else {
        s1Prev.hidden = true;
      }
    }
  } catch {
    updateBreakdownUI();
  }
}

function scheduleFareEstimate() {
  if (fareEstimateTimer) clearTimeout(fareEstimateTimer);
  fareEstimateTimer = setTimeout(refreshFareEstimate, 250);
}

$('#pickup')?.addEventListener('input', scheduleFareEstimate);
$('#dropoff')?.addEventListener('input', scheduleFareEstimate);

function syncPassengerLimit() {
  const paxSel = $('#passengerCount');
  const paxHint = $('#passengerHint');
  if (!paxSel) return;
  const cat = $('#carCategory')?.value || 'Sedan';
  const max = selectedCar ? Number(selectedCar.seating_capacity || vehicleLimits[cat] || 4) : Number(vehicleLimits[cat] || 4);
  const current = Math.min(Number(paxSel.value || 1), max);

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

function populateTripSummary() {
  const est = getSelectedEstimate();
  const tripType = $('#tripType')?.value || 'One Way';
  const pickup = ($('#pickup')?.value || '').trim();
  const dropoff = ($('#dropoff')?.value || '').trim();
  const pDate = $('#pickupDate')?.value || '';
  const rDate = $('#returnDate')?.value || '';
  const pTime = $('#pickupTime')?.value || '';

  if ($('#sumTripType')) $('#sumTripType').textContent = tripType;
  if ($('#sumRoute')) $('#sumRoute').textContent = `${pickup} → ${dropoff}`;
  if ($('#sumSchedule')) $('#sumSchedule').textContent = `${pDate}${tripType.toLowerCase().includes('round') && rDate ? ` (Return ${rDate})` : ''} at ${pTime}`;
  if ($('#sumVehicle')) $('#sumVehicle').textContent = selectedCar ? `${selectedCar.name} (${selectedCar.category})` : ($('#carCategory')?.value || 'Sedan');
  if ($('#sumFare')) $('#sumFare').textContent = est && !est.isOnRequest ? `${est.displayFare} (Indicative)` : 'On request';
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
  document.querySelectorAll('.route-chip[data-fare-key]').forEach(chip => {
    const key = chip.dataset.fareKey;
    const priceVal = Number(farePrices[key]);
    const el = chip.querySelector('.rc-price');
    if (el && Number.isFinite(priceVal) && priceVal > 0) {
      el.textContent = '₹' + priceVal.toLocaleString('en-IN');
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
      $('#carCategory').value = selectedCar.category || 'Sedan';
      $('#selectedCarId').value = selectedCar.id || '';
      $('#selectedCarName').value = selectedCar.name || '';
    }

    syncPassengerLimit();
    updateReviewUI(publicData.reviewSummary, publicData.reviews);
    updateFarePrices(publicData.farePrices);
    renderWizardFleet();

    const paySelect = $('#paymentMethod');
    if (paySelect && Array.isArray(publicData.payments)) {
      paySelect.innerHTML =
        '<option value="">Choose payment method</option>' +
        publicData.payments.map(p =>
          `<option value="${esc(p.name)}" data-details="${esc(p.details || '')}">${esc(p.name)}</option>`
        ).join('');
      if (publicData.payments.length > 0 && !paySelect.value) {
        paySelect.value = publicData.payments[0].name;
      }
      paySelect.addEventListener('change', () => {
        const hint = $('#paymentHint');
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
        : '<p style="padding:20px;color:#525852">AC cabs available for local and outstation trips. Call us anytime.</p>';

      gallery.querySelectorAll('[data-select-car-id]').forEach(link => {
        link.addEventListener('click', () => {
          const car = fleetCars.find(x => String(x.id) === String(link.dataset.selectCarId));
          if (car) selectCarCard(car);
        });
      });
    }

    document.querySelectorAll('.fare-book-link[data-fare-route]').forEach(link => {
      link.addEventListener('click', () => {
        const route = link.dataset.fareRoute;
        if (route && route.includes(' to ')) {
          const parts = route.split(' to ');
          if ($('#pickup') && parts[0]) $('#pickup').value = parts[0].trim();
          if ($('#dropoff') && parts[1]) $('#dropoff').value = parts[1].trim();
          setTripType('One Way');
          goToStep(1);
          scheduleFareEstimate();
        }
      });
    });
  } catch (e) {
    console.warn('Failed to load public data:', e.message);
  }
}

// ====================================================
// STEP 3 SUBMISSION + DEDICATED SUCCESS SCREEN
// ====================================================
let isBookingSubmitting = false;
$('#bookingForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (isBookingSubmitting) return;
  if (currentStep !== 3) {
    if (validateStep1()) goToStep(currentStep === 1 ? 2 : 3);
    return;
  }

  clearAllErrors();
  const btn = $('#submitBooking');
  const msg = $('#bookingMessage');
  const formEl = e.currentTarget;
  const f = new FormData(formEl);
  const payload = Object.fromEntries(f.entries());
  payload.whatsappOptIn = Boolean($('#whatsappOptIn')?.checked);
  payload.passengerCount = Number(payload.passengerCount || 1);
  if (payload.selectedCarId) payload.selectedCarId = Number(payload.selectedCarId);

  let ok = true;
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
  if (!payload.paymentMethod) {
    msg.className = 'message error';
    msg.textContent = 'Please select a payment preference.';
    ok = false;
  }
  if (payload.preferredContactMethod === 'WhatsApp' && !payload.whatsappOptIn) {
    setFieldErr('errConsent', 'Please tick the WhatsApp consent box or choose Phone Call as preferred contact.');
    ok = false;
  }
  if (!ok) return;

  isBookingSubmitting = true;
  btn.disabled = true;
  btn.textContent = 'Submitting Request…';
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
      document.querySelector('.wizard-stepper').hidden = true;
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

        <p class="confirm-next"><b>What happens next?</b> Our Chandigarh booking desk has been alerted and will review vehicle availability, confirm your final fare, and notify you via ${esc(payload.preferredContactMethod || 'phone/WhatsApp')}.</p>

        <div class="confirm-actions">
          <a class="btn btn-forest" href="tel:${esc(supportTel)}">&#9742; Call Now (${esc(supportPhone)})</a>
          ${waUrl ? `<a class="btn btn-whatsapp" href="${esc(waUrl)}" target="_blank" rel="noopener">WhatsApp Contact</a>` : ''}
          <button type="button" id="bookAnotherBtn" class="btn btn-outline-forest">Book Another Ride</button>
        </div>
      `;

      $('#bookAnotherBtn')?.addEventListener('click', () => {
        successScreen.hidden = true;
        formEl.hidden = false;
        document.querySelector('.wizard-stepper').hidden = false;
        formEl.reset();
        $('#pickup').value = 'Chandigarh';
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
        setTripType('One Way');
        maxReachedStep = 1;
        goToStep(1);
        btn.disabled = false;
        btn.textContent = 'Confirm Booking Request';
      });
    }

    const top = $('#booking').getBoundingClientRect().top + window.scrollY - 82;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  } catch (err) {
    msg.className = 'message error';
    msg.textContent = err.message || 'Booking submission failed. Your details are preserved — please try again or call us.';
    btn.disabled = false;
    btn.textContent = 'Confirm Booking Request';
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
