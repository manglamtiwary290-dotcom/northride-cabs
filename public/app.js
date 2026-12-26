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

function isValidIndianMobileClient(val) {
  const raw = String(val || '').trim();
  if (!/^\+?[0-9\s()-]{10,18}$/.test(raw)) return false;
  const digits = raw.replace(/\D/g, '');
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

const dateInput = $('#pickupDate');
const localToday = new Date();
function refreshMinDate() {
  if (!dateInput) return;
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  dateInput.min = `${y}-${m}-${d}`;
}
refreshMinDate();

let publicData = {};
let vehicleLimits = { Sedan: 4, SUV: 6, XUV: 7, Premium: 4 };
let localReviews = [];
try {
  localReviews = JSON.parse(localStorage.getItem('northride_user_reviews') || '[]');
} catch {}

function syncPassengerLimit() {
  const carSel = $('#carCategory');
  const paxSel = $('#passengerCount');
  const paxHint = $('#passengerHint');
  if (!carSel || !paxSel) return;
  const cat = carSel.value || 'Sedan';
  const max = Number(vehicleLimits[cat] || 4);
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
    paxHint.textContent = `Max ${max} for ${cat}`;
  }
}

let fareEstimateTimer = null;
async function refreshFareEstimate() {
  const valEl = $('#fareEstimateValue');
  const metaEl = $('#fareEstimateMeta');
  if (!valEl || !metaEl) return;

  const pickup = ($('#pickup')?.value || '').trim();
  const dropoff = ($('#dropoff')?.value || '').trim();
  const tripType = $('#tripType')?.value || 'One-way';
  const carCategory = $('#carCategory')?.value || 'Sedan';

  if (!dropoff) {
    valEl.textContent = 'Enter drop location for estimate';
    metaEl.textContent = 'Final fare is confirmed by NorthRide Cabs before dispatch. Toll, parking, state taxes & night charges (if applicable) are extra at actuals.';
    return;
  }

  try {
    const est = await api('/api/fare-estimate', {
      method: 'POST',
      body: JSON.stringify({ pickup, dropoff, tripType, carCategory })
    });
    if (est.isOnRequest) {
      valEl.textContent = est.displayFare || 'On request';
      metaEl.textContent = est.breakdown?.note || 'Our team will confirm the final quote before dispatch.';
    } else {
      const distText = est.estimatedDistanceKm ? ` • ~${est.estimatedDistanceKm} km` : '';
      valEl.textContent = `${est.displayFare} (${carCategory}${distText})`;
      metaEl.textContent = `${est.breakdown?.note || 'Indicative estimate'}. Excludes tolls, parking, state taxes & night allowance at actuals.`;
    }
  } catch {
    valEl.textContent = 'On request';
  }
}

function scheduleFareEstimate() {
  if (fareEstimateTimer) clearTimeout(fareEstimateTimer);
  fareEstimateTimer = setTimeout(refreshFareEstimate, 260);
}

$('#carCategory')?.addEventListener('change', () => {
  syncPassengerLimit();
  scheduleFareEstimate();
});
$('#tripType')?.addEventListener('change', scheduleFareEstimate);
$('#pickup')?.addEventListener('input', scheduleFareEstimate);
$('#dropoff')?.addEventListener('input', scheduleFareEstimate);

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
            <div class="review-stars" aria-label="${Number(r.rating) || 5} stars" style="color:#EAB308;font-size:18px">
              ${'★'.repeat(Math.min(5, Math.max(1, Number(r.rating) || 5)))}${'☆'.repeat(5 - Math.min(5, Math.max(1, Number(r.rating) || 5)))}
            </div>
            ${r.route ? `<span class="review-route-badge">📍 ${esc(r.route)}</span>` : ''}
          </div>
          <h3 style="margin:4px 0 8px;font-size:16px;color:#0F172A">${esc(r.name)}</h3>
          <p style="color:#475569;line-height:1.6;font-size:14px;margin-bottom:12px;flex:1">${esc(r.message)}</p>
          <div style="display:flex;justify-content:space-between;align-items:center;padding-top:10px;border-top:1px solid #F1F5F9">
            <span style="display:inline-flex;align-items:center;gap:4px;color:#15803D;font-size:11.5px;font-weight:700;background:#DCFCE7;border:1px solid #86EFAC;padding:2px 8px;border-radius:12px">
              ✓ Verified Rider
            </span>
            <small style="color:#94A3B8;font-size:12px">${esc(new Date(r.created_at || Date.now()).toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' }))}</small>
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
    if (publicData.vehicleLimits) {
      vehicleLimits = publicData.vehicleLimits;
    }
    syncPassengerLimit();
    updateReviewUI(publicData.reviewSummary, publicData.reviews);
    updateFarePrices(publicData.farePrices);

    const paySelect = $('#paymentMethod');
    if (paySelect && Array.isArray(publicData.payments)) {
      paySelect.innerHTML =
        '<option value="">Choose payment method</option>' +
        publicData.payments.map(p =>
          `<option value="${esc(p.name)}" data-details="${esc(p.details || '')}">${esc(p.name)}</option>`
        ).join('');

      paySelect.addEventListener('change', () => {
        const hint = $('#paymentHint');
        if (hint) hint.textContent = paySelect.selectedOptions[0]?.dataset.details || '';
      });
    }

    const gallery = $('#carGallery');
    if (gallery) {
      gallery.innerHTML = (publicData.cars && publicData.cars.length)
        ? publicData.cars.map(c => {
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
                <span>ON REQUEST</span>
              </div>
              <h3>${esc(c.name)}</h3>
              <p>${esc(c.description)}</p>
              <div class="car-specs">
                <span class="car-spec-pill">👥 ${Number(c.seating_capacity) || 4} Seats</span>
                <span class="car-spec-pill">🧳 ${esc(c.luggage_capacity || '2 Large Bags')}</span>
                <span class="car-spec-pill">❄ ${esc(c.ac_details || 'Full AC')}</span>
                ${fareLine}
              </div>
              <a class="car-book" href="#booking" data-select-car="${esc(c.category)}">
                Request this car <span>&rarr;</span>
              </a>
            </div>
          </article>`;
        }).join('')
        : '<p style="padding:20px;color:#475569">AC cabs available for local and outstation trips. Call us anytime.</p>';

      gallery.querySelectorAll('[data-select-car]').forEach(link => {
        link.addEventListener('click', () => {
          const cat = link.dataset.selectCar;
          const catSel = $('#carCategory');
          if (catSel && cat) {
            catSel.value = cat;
            syncPassengerLimit();
            scheduleFareEstimate();
          }
        });
      });
    }

    document.querySelectorAll('.fare-book-link[data-fare-route]').forEach(link => {
      link.addEventListener('click', () => {
        const route = link.dataset.fareRoute;
        if (route && route.includes(' to ')) {
          const parts = route.split(' to ');
          const pickupInput = $('#pickup');
          const dropInput = $('#dropoff');
          if (pickupInput && parts[0]) pickupInput.value = parts[0].trim();
          if (dropInput && parts[1]) dropInput.value = parts[1].trim();
          scheduleFareEstimate();
        }
      });
    });
  } catch (e) {
    console.warn('Failed to load public data:', e.message);
  }
}

// BOOKING SUBMISSION WITH VALIDATION, FARE SNAPSHOT & ANTI-DUPLICATE LOCK
let isBookingSubmitting = false;
$('#bookingForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (isBookingSubmitting) return;

  const btn = $('#submitBooking');
  const msg = $('#bookingMessage');
  const formEl = e.currentTarget;
  const f = new FormData(formEl);
  const payload = Object.fromEntries(f.entries());
  payload.whatsappOptIn = Boolean($('#whatsappOptIn')?.checked);
  payload.passengerCount = Number(payload.passengerCount || 1);

  const showFormError = (text) => {
    msg.className = 'message error';
    msg.style.background = '';
    msg.style.border = '';
    msg.style.color = '';
    msg.textContent = text;
    msg.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  // Client-side validation (preserves customer inputs on error)
  if (!payload.name || payload.name.trim().length < 2) {
    return showFormError('Please enter your full name.');
  }
  if (!isValidIndianMobileClient(payload.phone)) {
    return showFormError('Please enter a valid 10-digit Indian mobile number (e.g. +91 98765 43210).');
  }
  if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(payload.email.trim())) {
    return showFormError('Please enter a valid email address or leave it blank.');
  }
  if (!payload.pickup?.trim() || !payload.dropoff?.trim()) {
    return showFormError('Please enter both pickup and drop locations.');
  }
  if (!payload.pickupDate || !payload.pickupTime) {
    return showFormError('Please select a valid pickup date and time.');
  }
  const chosenDt = new Date(`${payload.pickupDate}T${payload.pickupTime}:00+05:30`);
  if (Number.isNaN(chosenDt.getTime()) || chosenDt < new Date(Date.now() - 15 * 60 * 1000)) {
    return showFormError('Pickup date and time cannot be in the past. Please choose a future time.');
  }
  const maxPax = Number(vehicleLimits[payload.carCategory] || 7);
  if (payload.passengerCount < 1 || payload.passengerCount > maxPax) {
    return showFormError(`Maximum ${maxPax} passengers allowed for ${payload.carCategory}.`);
  }

  isBookingSubmitting = true;
  btn.disabled = true;
  btn.style.opacity = '0.65';
  btn.style.cursor = 'not-allowed';
  btn.innerHTML = '&#9203; Submitting booking request&hellip;';

  msg.className = 'message';
  msg.textContent = '';
  msg.style.background = '';
  msg.style.border = '';
  msg.style.color = '';

  try {
    const d = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    const support = d.support || publicData.support || {};
    const supportPhone = support.primaryPhone || '+91 98723 47745';
    const supportTel = supportPhone.replace(/[^\d+]/g, '');
    const waUrl = support.whatsappUrl
      ? `${support.whatsappUrl}?text=${encodeURIComponent(`Hi NorthRide Cabs, my booking request reference is ${d.reference}.`)}`
      : '';
    const fareLine = d.displayFare || (d.estimatedFare ? `₹${Number(d.estimatedFare).toLocaleString('en-IN')}` : 'On request');

    msg.className = d.isDuplicate ? 'message info' : 'message success';
    msg.style.background = d.isDuplicate ? '#EFF6FF' : '#F0FDF4';
    msg.style.border = d.isDuplicate ? '1.5px solid #93C5FD' : '1.5px solid #86EFAC';
    msg.style.color = d.isDuplicate ? '#1E3A8A' : '#14532D';

    msg.innerHTML = `
      <div class="booking-confirm-card">
        <b class="confirm-title">${d.isDuplicate ? '&#9432; Booking Request Already Registered' : '&#10003; Booking Request Received'}</b>
        <p class="confirm-copy">${esc(d.message || 'Your booking request has been received successfully. Your booking is pending confirmation from NorthRide Cabs. We will contact you shortly.')}</p>
        <div class="confirm-grid">
          <div><span>Booking Reference</span><b>${esc(d.reference)}</b></div>
          <div><span>Request Status</span><b class="status-pill-pending">Pending Admin Confirmation</b></div>
          <div><span>Indicative Fare</span><b>${esc(fareLine)}</b></div>
          <div><span>24x7 Support</span><b><a href="tel:${esc(supportTel)}">${esc(supportPhone)}</a></b></div>
        </div>
        <p class="confirm-next"><b>Next Step:</b> Our booking desk will review availability, confirm your final fare, and call you shortly.</p>
        <div class="confirm-actions">
          <a class="btn btn-dark" href="tel:${esc(supportTel)}">&#9742; Call Now</a>
          ${waUrl ? `<a class="btn btn-whatsapp" href="${esc(waUrl)}" target="_blank" rel="noopener">WhatsApp Support</a>` : ''}
          <button type="button" id="bookAnotherBtn" class="btn btn-outline">+ Request Another Cab</button>
        </div>
      </div>
    `;

    formEl.reset();
    $('#pickup').value = 'Chandigarh';
    refreshMinDate();
    syncPassengerLimit();
    refreshFareEstimate();

    btn.disabled = true;
    btn.innerHTML = '&#10003; Request Submitted';
    btn.style.opacity = '0.7';
    btn.style.cursor = 'default';

    document.querySelector('#bookAnotherBtn')?.addEventListener('click', () => {
      msg.className = 'message';
      msg.textContent = '';
      msg.style.background = '';
      msg.style.border = '';
      btn.disabled = false;
      btn.innerHTML = 'Request a ride <span>&nearr;</span>';
      btn.style.opacity = '1';
      btn.style.cursor = 'pointer';
      $('#dropoff')?.focus();
    });

    window.scrollTo({ top: $('#booking').offsetTop - 90, behavior: 'smooth' });
  } catch (err) {
    // Preserve all customer input on recoverable error
    showFormError(err.message || 'Booking submission failed. Please try again or call our support number.');
    btn.disabled = false;
    btn.innerHTML = 'Request a ride <span>&nearr;</span>';
    btn.style.opacity = '1';
    btn.style.cursor = 'pointer';
  } finally {
    setTimeout(() => { isBookingSubmitting = false; }, 2000);
  }
});

// REVIEWS: TOGGLE & SUBMIT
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
