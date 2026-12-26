const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const emailReal = require('../lib/emailProvider');
const waReal = require('../lib/whatsappProvider');

function futureDateStr(daysAhead = 5) {
  return new Date(Date.now() + daysAhead * 86400 * 1000).toISOString().slice(0, 10);
}

function setupTestServer({ mockEmail, mockWa, mockSms } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northride-3step-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  const envBackup = {
    ADMIN_USERNAME: process.env.ADMIN_USERNAME,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_NOTIFICATION_EMAIL: process.env.ADMIN_NOTIFICATION_EMAIL,
    WHATSAPP_ADMIN_NUMBER: process.env.WHATSAPP_ADMIN_NUMBER,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM_ADDRESS: process.env.EMAIL_FROM_ADDRESS,
    WHATSAPP_ACCESS_TOKEN: process.env.WHATSAPP_ACCESS_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: process.env.WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_TEMPLATE_NEW_BOOKING: process.env.WHATSAPP_TEMPLATE_NEW_BOOKING,
    WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED: process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED,
    WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED: process.env.WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED
  };

  process.env.ADMIN_USERNAME = 'owner';
  process.env.ADMIN_PASSWORD = 'Strong3StepPassword!42';
  process.env.ADMIN_NOTIFICATION_EMAIL = 'primary-owner@example.com';
  process.env.WHATSAPP_ADMIN_NUMBER = '+919988758566';
  process.env.RESEND_API_KEY = 're_test_key_redacted_check';
  process.env.EMAIL_FROM_ADDRESS = 'bookings@northridecab.in';
  process.env.WHATSAPP_ACCESS_TOKEN = 'EAA_TEST_TOKEN_REDACTED_CHECK';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '1122334455';
  process.env.WHATSAPP_TEMPLATE_NEW_BOOKING = 'northride_new_booking_v1';
  process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED = 'northride_ride_confirmed_v1';
  process.env.WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED = 'northride_booking_update_v1';

  const ctx = createApp({
    dbPath,
    reviewsFile,
    useMemorySessionStore: true,
    disableRateLimit: true,
    disableAutoDispatch: true,
    skipSeed: true,
    emailProvider: mockEmail || emailReal,
    whatsappProvider: mockWa || waReal,
    smsProvider: mockSms || { isConfigured: () => false, sendSms: async () => ({ ok: false }) },
    retryDelaysMs: [5, 10]
  });

  // Ensure at least one real car exists for selectedCarId tests
  const carCount = ctx.db.prepare('SELECT COUNT(*) AS c FROM cars').get().c;
  if (carCount === 0) {
    ctx.db.prepare(`
      INSERT INTO cars (name, category, seats, luggage, ac, availability, base_fare, description, image, featured, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('Maruti Suzuki Dzire', 'Sedan', 4, '2 bags', 1, 'Available', 3199, 'Clean AC sedan', '/images/dzire.jpg', 1, new Date().toISOString());
  }

  return {
    ctx,
    dir,
    cleanup: async (server) => {
      if (server) {
        server.closeAllConnections?.();
        await new Promise(r => server.close(() => r()));
      }
      ctx.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

async function loginAdmin(baseUrl) {
  const res = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'Strong3StepPassword!42' })
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await res.json();
  return { cookie, csrfToken };
}

test('TEST 1 & 2: 3-step booking, multi-recipient owner alerts, CONFIRM RIDE with confirmed_fare, Reject/Cancel safety', async () => {
  const sentEmails = [];
  const sentWa = [];

  const env = setupTestServer({
    mockEmail: {
      ...emailReal,
      async sendEmail(args) {
        sentEmails.push(args);
        return { ok: true, provider: 'resend', messageId: `re_${sentEmails.length}` };
      }
    },
    mockWa: {
      ...waReal,
      async sendTemplateMessage(args) {
        sentWa.push(args);
        return { ok: true, provider: 'meta_whatsapp_cloud', messageId: `wamid.${sentWa.length}` };
      }
    }
  });

  const server = env.ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const { cookie, csrfToken } = await loginAdmin(baseUrl);
    const car = env.ctx.db.prepare('SELECT id, name, category FROM cars LIMIT 1').get();

    // Add 2nd enabled email, 1 disabled email, 2nd enabled WhatsApp, 1 disabled WhatsApp
    const addRec = async (body) => {
      const r = await fetch(`${baseUrl}/api/admin/notification-recipients`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(body)
      });
      assert.equal(r.status, 201, `Expected 201 adding recipient ${JSON.stringify(body)}`);
      return r.json();
    };

    await addRec({ channel: 'email', address: 'ops-owner@example.com', label: 'Ops Team', enabled: true, is_primary: false });
    const disabledEmail = await addRec({ channel: 'email', address: 'disabled@example.com', label: 'Disabled', enabled: false, is_primary: false });
    await addRec({ channel: 'whatsapp', address: '+919811122233', label: 'Manager WA', enabled: true, is_primary: false });
    await addRec({ channel: 'whatsapp', address: '+919800000000', label: 'Disabled WA', enabled: false, is_primary: false });
    assert.equal(disabledEmail.recipient.enabled, false);

    // Check /api/fare-estimate returns fleetEstimates and exact Rs 3,199 for Sedan one-way
    const fareRes = await fetch(`${baseUrl}/api/fare-estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pickup: 'Chandigarh', dropoff: 'Delhi', tripType: 'One Way', carCategory: 'Sedan' })
    });
    assert.equal(fareRes.status, 200);
    const fareData = await fareRes.json();
    assert.ok(Array.isArray(fareData.fleetEstimates) && fareData.fleetEstimates.length >= 1);
    assert.equal(fareData.estimatedFare, 3199);

    // Submit 3-step Round Trip booking
    const pickupDate = futureDateStr(5);
    const returnDate = futureDateStr(7);
    const bRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Rohan Sharma',
        phone: '+91 98765 44556',
        email: 'rohan@example.com',
        tripType: 'Round Trip',
        carCategory: car.category,
        selectedCarId: car.id,
        selectedCarName: car.name,
        pickup: 'Chandigarh',
        dropoff: 'Delhi Airport',
        pickupDate,
        returnDate,
        pickupTime: '08:00',
        passengerCount: 3,
        preferredContactMethod: 'WhatsApp',
        whatsappOptIn: true,
        paymentMethod: 'UPI',
        notes: '2 large suitcases'
      })
    });
    assert.equal(bRes.status, 201);
    const bData = await bRes.json();
    assert.equal(bData.status, 'Pending');

    // Verify admin bookings & KPI metrics
    const metrics1 = await (await fetch(`${baseUrl}/api/admin/metrics`, { headers: { Cookie: cookie } })).json();
    assert.ok(metrics1.totalBookings >= 1);
    assert.ok(metrics1.newToday >= 1);
    assert.ok(metrics1.pending >= 1);

    // Dispatch owner notifications -> 2 enabled emails + 2 enabled WhatsApps, 0 disabled
    await env.ctx.notificationEngine.processPendingJobs();
    const ownerEmailRecipients = sentEmails.map(e => e.to).sort();
    const ownerWaRecipients = sentWa.map(w => w.to).sort();
    assert.deepEqual(ownerEmailRecipients, ['ops-owner@example.com', 'primary-owner@example.com']);
    assert.deepEqual(ownerWaRecipients, ['+919811122233', '+919988758566']);
    assert.ok(sentEmails[0].subject.includes('NEW TAXI BOOKING RECEIVED'));
    assert.ok(sentEmails[0].subject.includes(bData.reference));
    assert.equal(sentWa[0].templateName, 'northride_new_booking_v1');
    assert.equal(sentWa[0].parameters.length, 11);

    // Admin clicks CONFIRM RIDE with confirmed_fare
    const row = env.ctx.db.prepare('SELECT * FROM bookings WHERE reference = ?').get(bData.reference);
    assert.equal(row.return_date, returnDate);
    assert.equal(row.selected_car_name, car.name);
    assert.equal(row.preferred_contact, 'WhatsApp');
    assert.ok(row.whatsapp_opt_in_at, 'whatsapp_opt_in_at must be saved');

    sentEmails.length = 0;
    sentWa.length = 0;

    const confirmRes = await fetch(`${baseUrl}/api/admin/bookings/${row.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ status: 'Confirmed', confirmed_fare: 5900, reason: 'All-inclusive round trip confirmed' })
    });
    assert.equal(confirmRes.status, 200);
    const confirmBody = await confirmRes.json();
    assert.ok(confirmBody.customerWhatsAppUrl.includes('https://wa.me/919876544556?text='), 'Confirm response must include pre-filled customer WhatsApp URL');
    const decodedConfirmMsg = decodeURIComponent(confirmBody.customerWhatsAppUrl.split('text=')[1] || '');
    assert.ok(decodedConfirmMsg.includes('CONFIRMED'), 'Pre-filled WA message must include CONFIRMED');
    assert.ok(decodedConfirmMsg.includes('5,900') || decodedConfirmMsg.includes('5900'), 'Pre-filled WA message must include confirmed fare');

    const updatedRow = env.ctx.db.prepare('SELECT * FROM bookings WHERE id = ?').get(row.id);
    assert.equal(updatedRow.status, 'Confirmed');
    assert.equal(updatedRow.confirmed_fare, 5900);
    assert.equal(updatedRow.accepted_by, 'owner');
    assert.ok(updatedRow.accepted_at);

    const metrics2 = await (await fetch(`${baseUrl}/api/admin/metrics`, { headers: { Cookie: cookie } })).json();
    assert.ok(metrics2.confirmed >= 1);
    assert.ok(metrics2.todayConfirmedRevenue >= 5900);

    // Process customer confirmation notifications
    await env.ctx.notificationEngine.processPendingJobs();
    assert.equal(sentWa.length, 1);
    assert.equal(sentWa[0].to, '+919876544556');
    assert.equal(sentWa[0].templateName, 'northride_ride_confirmed_v1');
    assert.equal(sentWa[0].parameters.length, 10);
    assert.ok(sentWa[0].parameters[8].includes('5,900') || sentWa[0].parameters[8].includes('5900'), 'Confirmed fare must appear in customer WA template');
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'rohan@example.com');
    assert.ok(sentEmails[0].html.includes('5,900') || sentEmails[0].html.includes('5900'));

    // Reject & Cancel must NEVER send customer_booking_confirmed
    const b2 = await (await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Vikram Singh',
        phone: '+91 98765 99887',
        email: 'vikram@example.com',
        tripType: 'One Way',
        carCategory: car.category,
        pickup: 'Chandigarh',
        dropoff: 'Manali',
        pickupDate: futureDateStr(9),
        pickupTime: '06:30',
        passengerCount: 2,
        whatsappOptIn: true,
        paymentMethod: 'Cash'
      })
    })).json();
    const row2 = env.ctx.db.prepare('SELECT id FROM bookings WHERE reference = ?').get(b2.reference);
    await env.ctx.notificationEngine.processPendingJobs();
    sentWa.length = 0;

    const rejRes = await fetch(`${baseUrl}/api/admin/bookings/${row2.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ status: 'Rejected', reason: 'Vehicle unavailable' })
    });
    assert.equal(rejRes.status, 200);
    await env.ctx.notificationEngine.processPendingJobs();
    const confirmJobsForRow2 = env.ctx.db.prepare("SELECT * FROM notification_jobs WHERE booking_id = ? AND event_type = 'customer_booking_confirmed'").all(row2.id);
    assert.equal(confirmJobsForRow2.length, 0, 'Rejected booking must never send confirmation');
    if (sentWa.length > 0) {
      assert.equal(sentWa[0].templateName, 'northride_booking_update_v1');
      assert.equal(sentWa[0].parameters.length, 5);
    }
  } finally {
    await env.cleanup(server);
  }
});

test('TEST 3: Admin notification recipient CRUD, international E.164, per-recipient test, auth & CSRF', async () => {
  const env = setupTestServer({
    mockEmail: {
      ...emailReal,
      async sendEmail() { return { ok: true, provider: 'resend', messageId: 're_test_ok' }; }
    },
    mockWa: {
      ...waReal,
      async sendTemplateMessage() { return { ok: true, provider: 'meta_whatsapp_cloud', messageId: 'wamid.TEST_OK' }; }
    }
  });
  const server = env.ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Unauth blocked
    assert.equal((await fetch(`${baseUrl}/api/admin/notification-recipients`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/admin/metrics`)).status, 401);

    const { cookie, csrfToken } = await loginAdmin(baseUrl);

    // Missing CSRF blocked
    const noCsrf = await fetch(`${baseUrl}/api/admin/notification-recipients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ channel: 'email', address: 'x@example.com' })
    });
    assert.equal(noCsrf.status, 403);

    // Add international WhatsApp (+447911123456)
    const addWa = await fetch(`${baseUrl}/api/admin/notification-recipients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ channel: 'whatsapp', address: '+447911123456', label: 'UK Owner', enabled: true, is_primary: true })
    });
    assert.equal(addWa.status, 201);
    const waRec = (await addWa.json()).recipient;
    assert.equal(waRec.address, '+447911123456');
    assert.equal(waRec.is_primary, true);

    // Test per-recipient delivery updates status
    const testRes = await fetch(`${baseUrl}/api/admin/notification-recipients/${waRec.id}/test`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken }
    });
    assert.equal(testRes.status, 200);
    const testData = await testRes.json();
    assert.equal(testData.ok, true);

    // Toggle disabled
    const togRes = await fetch(`${baseUrl}/api/admin/notification-recipients/${waRec.id}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(togRes.status, 200);
    assert.equal((await togRes.json()).recipient.enabled, false);

    // Delete recipient
    const delRes = await fetch(`${baseUrl}/api/admin/notification-recipients/${waRec.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken }
    });
    assert.equal(delRes.status, 200);
    const list = await (await fetch(`${baseUrl}/api/admin/notification-recipients`, { headers: { Cookie: cookie } })).json();
    assert.ok(!list.whatsappRecipients.some(r => r.id === waRec.id));
  } finally {
    await env.cleanup(server);
  }
});

test('TEST 4: Validation rules, SMS fallback on customer WA failure, and admin failed alert email', async () => {
  const smsSent = [];
  const emailSent = [];

  const env = setupTestServer({
    mockEmail: {
      ...emailReal,
      async sendEmail(args) {
        emailSent.push(args);
        return { ok: true, provider: 'resend', messageId: `re_alert_${emailSent.length}` };
      }
    },
    mockWa: {
      ...waReal,
      async sendTemplateMessage() {
        return { ok: false, provider: 'meta_whatsapp_cloud', retryable: false, errorCode: '132001', errorMessage: 'Template not approved' };
      }
    },
    mockSms: {
      isConfigured: () => true,
      async sendSms(to, body) {
        smsSent.push({ to, body });
        return { ok: true, provider: 'twilio', messageId: 'SM_FALLBACK_1' };
      }
    }
  });

  const server = env.ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Bad Indian phone starting with 5 rejected
    const badPhone = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Phone', phone: '5123456789', tripType: 'One Way', carCategory: 'Sedan',
        pickup: 'Chandigarh', dropoff: 'Delhi', pickupDate: futureDateStr(4), pickupTime: '10:00', passengerCount: 2
      })
    });
    assert.equal(badPhone.status, 400);

    // Return date before pickup date rejected
    const badReturn = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Date', phone: '9876543210', tripType: 'Round Trip', carCategory: 'Sedan',
        pickup: 'Chandigarh', dropoff: 'Delhi', pickupDate: futureDateStr(6), returnDate: futureDateStr(4), pickupTime: '10:00', passengerCount: 2
      })
    });
    assert.equal(badReturn.status, 400);

    // Valid international E.164 booking accepted
    const intlRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'NRI Guest', phone: '+447911123456', email: 'guest@example.com',
        tripType: 'One Way', carCategory: 'Sedan', pickup: 'Chandigarh Airport', dropoff: 'Ludhiana',
        pickupDate: futureDateStr(4), pickupTime: '11:00', passengerCount: 2, whatsappOptIn: true, paymentMethod: 'UPI'
      })
    });
    assert.equal(intlRes.status, 201);
    const intlData = await intlRes.json();
    const row = env.ctx.db.prepare('SELECT id FROM bookings WHERE reference = ?').get(intlData.reference);

    const { cookie, csrfToken } = await loginAdmin(baseUrl);
    await fetch(`${baseUrl}/api/admin/bookings/${row.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ status: 'Confirmed', confirmed_fare: 2100 })
    });

    // Pass 1 processes WA (fails permanently -> enqueues SMS fallback + admin failed alert)
    await env.ctx.notificationEngine.processPendingJobs();
    // Pass 2 processes SMS fallback + admin failed alert
    await env.ctx.notificationEngine.processPendingJobs();

    const waConfirmJob = env.ctx.db.prepare("SELECT status FROM notification_jobs WHERE booking_id = ? AND channel = 'whatsapp' AND event_type = 'customer_booking_confirmed'").get(row.id);
    assert.equal(waConfirmJob.status, 'Permanently Failed', 'Failed WA must stay honestly Permanently Failed');
    assert.equal(smsSent.length, 1, 'SMS fallback must run when customer WA confirmation fails');
    assert.equal(smsSent[0].to, '+447911123456');

    const failedAlertJob = env.ctx.db.prepare("SELECT status FROM notification_jobs WHERE event_type = 'admin_failed_alert'").get();
    assert.ok(failedAlertJob, 'Admin failed alert email job must be queued');
    assert.equal(failedAlertJob.status, 'Accepted By Provider');
  } finally {
    await env.cleanup(server);
  }
});

test('TEST 5: Instant 1-step booking DOM, duplicate route boxes removed, Royal Blue + Amber palette & SEO', async () => {
  const env = setupTestServer();
  const server = env.ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const home = await (await fetch(`${baseUrl}/`)).text();
    for (const marker of ['instant-booking-form', 'bookingScheduleGrid', 'instant-customer-grid', 'instantFleetStrip', 'bookingSuccessScreen', 'why-northride', 'application/ld+json', 'rel="canonical"', 'Chandigarh Taxi Service', '/styles.css?v=20260422', 'One Way', 'Round Trip', 'Local Rental', 'Airport Transfer', 'Outstation']) {
      assert.ok(home.includes(marker), `Homepage missing expected marker: ${marker}`);
    }
    assert.ok(!home.includes('quick-routes-wrap'), 'Duplicate Popular Routes box must be removed from #booking');
    assert.ok(!home.includes('wizard-stepper'), 'Multi-step stepper must be removed for instant 1-step booking');

    const appJs = await (await fetch(`${baseUrl}/app.js`)).text();
    assert.ok(!appJs.includes('Est. on route'), 'Stale "Est. on route" label must not appear in app.js');

    const admin = await (await fetch(`${baseUrl}/admin.html`)).text();
    for (const marker of ['admin-shell', 'admin-sidebar', 'confirmRideModal', 'emailSenderConfigForm', 'testAllEmailsBtn', 'emailRecipientsList', 'waRecipientsList', 'alarmStatusBtn', 'testSoundBtn', 'enablePushAlertsBtn', 'liveAlarmBanner', '/styles.css?v=20260422']) {
      assert.ok(admin.includes(marker), `Admin page missing expected marker: ${marker}`);
    }

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.ok((cssRes.headers.get('cache-control') || '').includes('no-cache'), '/styles.css must send no-cache header');
    const css = await cssRes.text();
    assert.ok(css.includes('#1D4ED8'), 'CSS must include Royal Blue #1D4ED8');
    assert.ok(css.includes('#F59E0B'), 'CSS must include Amber Gold #F59E0B');
    assert.ok(css.includes('#059669'), 'CSS must include Emerald #059669');
    assert.ok(css.includes('.instant-car-tile'), 'CSS must style instant cab selector tiles');
    assert.ok(css.includes('.booking-schedule-grid.has-return'), 'CSS must switch schedule grid to 3 cols only on Round Trip');
    assert.ok(css.includes('.field-error:empty'), 'CSS must collapse empty error slots');
    assert.ok(css.includes('input[type="hidden"]'), 'CSS must explicitly hide hidden inputs');
    assert.ok(css.includes('.admin-login-shell[hidden]'), 'CSS must hide login panel when [hidden]');
    assert.ok(!css.toLowerCase().includes('#6d3b5e'), 'Old Cardinal Plum #6D3B5E must not remain in CSS');
    assert.ok(css.includes('@media (max-width: 700px)'), 'CSS must include mobile breakpoint');

    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200, '/sw.js must return 200');
    assert.ok((swRes.headers.get('cache-control') || '').includes('no-cache'), '/sw.js must disable aggressive caching');

    for (const route of ['/about', '/contact', '/fare-policy', '/cancellation-policy', '/refund-policy', '/privacy-policy', '/terms', '/robots.txt', '/sitemap.xml']) {
      assert.equal((await fetch(`${baseUrl}${route}`)).status, 200, `${route} must return 200`);
    }
  } finally {
    await env.cleanup(server);
  }
});

test('TEST 6: Zero-key Web Push VAPID + RFC 8291 encryption & 1-key Resend default sender', async () => {
  const crypto = require('node:crypto');
  const webPush = require('../lib/webPushProvider');
  const pushedRequests = [];

  // Create a valid fake subscriber EC P-256 keypair + 16-byte auth secret
  const clientEcdh = crypto.createECDH('prime256v1');
  clientEcdh.generateKeys();
  const p256dh = clientEcdh.getPublicKey().toString('base64url');
  const auth = crypto.randomBytes(16).toString('base64url');

  const env = setupTestServer();
  const server = env.ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Unauth push endpoints blocked
    assert.equal((await fetch(`${baseUrl}/api/admin/push/status`)).status, 401);

    // 1-key Resend email defaults sender to onboarding@resend.dev when EMAIL_FROM_ADDRESS unset
    const prevFrom = process.env.EMAIL_FROM_ADDRESS;
    const prevKey = process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM_ADDRESS;
    process.env.RESEND_API_KEY = 're_single_key_check_12345';
    const emailCfg = emailReal.getEmailConfigStatus({ adminEmail: 'owner@example.com' });
    assert.equal(emailCfg.configured, true, 'Single RESEND_API_KEY must be enough to mark email configured');
    assert.ok(emailCfg.fromDisplay.includes('onboarding@resend.dev'));
    if (prevFrom === undefined) delete process.env.EMAIL_FROM_ADDRESS; else process.env.EMAIL_FROM_ADDRESS = prevFrom;
    if (prevKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = prevKey;

    const { cookie, csrfToken } = await loginAdmin(baseUrl);

    const status1 = await (await fetch(`${baseUrl}/api/admin/push/status`, { headers: { Cookie: cookie } })).json();
    assert.ok(status1.publicKey && status1.publicKey.length > 60, 'VAPID public key must be generated');

    // CRITICAL SECURITY CHECK: /api/public-data must NEVER expose vapid_jwk or vapid_jwk_v2!
    const pubData = await (await fetch(`${baseUrl}/api/public-data`)).json();
    const pubJson = JSON.stringify(pubData);
    assert.ok(!pubJson.includes('vapid_jwk'), '/api/public-data must NEVER leak VAPID private keys');
    assert.ok(!pubData.settings?.vapid_jwk && !pubData.settings?.vapid_jwk_v2);

    // Case-insensitive & legacy 'admin' username login works seamlessly
    const adminAliasLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Admin', password: 'Strong3StepPassword!42' })
    });
    assert.equal(adminAliasLogin.status, 200, 'Legacy/case-insensitive Admin username must log in');

    // /api/admin/payments returns inactive payment methods too
    env.ctx.db.prepare("INSERT INTO payments (name, details, active) VALUES ('Hidden Pay', 'Internal test', 0)").run();
    const payRes = await (await fetch(`${baseUrl}/api/admin/payments`, { headers: { Cookie: cookie } })).json();
    assert.ok(payRes.payments.some(p => p.name === 'Hidden Pay' && p.active === 0), 'Admin payments API must return hidden options');

    // Resend Sending-access restricted key is accepted by testEmailConnection()
    const origFetch = global.fetch;
    global.fetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ message: 'This API key is restricted to only send emails' })
    });
    try {
      const conn = await emailReal.testEmailConnection();
      assert.equal(conn.ok, true, 'Sending-access Resend key must report ok: true');
    } finally {
      global.fetch = origFetch;
    }

    const envRes = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        label: 'Test Android Phone',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/fake-endpoint-123',
          keys: { p256dh, auth }
        }
      })
    });
    assert.equal(envRes.status, 201);
    assert.equal((await envRes.json()).subscriptionCount, 1);

    // TEST 7: Email delivery fixes — Gmail from auto-switch, Resend unverified domain retry,
    // write-only /api/admin/email-config masking & omitted paymentMethod default on booking
    const gmEnv = emailReal.getEmailEnv({ resendApiKey: 're_test_123', fromAddress: 'owner@gmail.com' });
    assert.equal(gmEnv.fromAddress, 'onboarding@resend.dev', 'Gmail from must auto-switch to onboarding@resend.dev on Resend');
    assert.equal(gmEnv.replyTo, 'owner@gmail.com', 'Gmail from must be preserved as reply_to');

    const sentPayloads = [];
    const origFetchEmail = global.fetch;
    global.fetch = async (url, init) => {
      sentPayloads.push(JSON.parse(init.body));
      if (sentPayloads.length === 1) {
        return { ok: false, status: 403, json: async () => ({ message: 'The domain northridecab.in is not verified.' }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: 're_fallback_ok' }) };
    };
    try {
      const fbRes = await emailReal.sendViaResend({
        env: { apiKey: 're_test_123', fromName: 'NorthRide Cabs', fromAddress: 'bookings@northridecab.in', replyTo: '' },
        to: 'owner@example.com',
        subject: 'Test',
        html: '<p>Hi</p>',
        text: 'Hi',
        idempotencyKey: 'idem_fb_1'
      });
      assert.equal(fbRes.ok, true, 'Unverified custom domain must auto-retry with onboarding@resend.dev');
      assert.equal(sentPayloads.length, 2);
      assert.ok(sentPayloads[1].from.includes('onboarding@resend.dev'));
    } finally {
      global.fetch = origFetchEmail;
    }

    // Write-only email-config never leaks password or API key
    const saveCfg = await fetch(`${baseUrl}/api/admin/email-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ mode: 'smtp', smtpUser: 'sender@gmail.com', smtpPass: 'abcd efgh ijkl mnop' })
    });
    assert.equal(saveCfg.status, 200);
    const getCfgText = await (await fetch(`${baseUrl}/api/admin/email-config`, { headers: { Cookie: cookie } })).text();
    assert.ok(!getCfgText.includes('abcdefghijklmnop'), 'SMTP app password must never be exposed by GET /api/admin/email-config');
    assert.equal(JSON.parse(getCfgText).hasSmtpPass, true);

    const pubAfterCfg = await (await fetch(`${baseUrl}/api/public-data`)).text();
    assert.ok(!pubAfterCfg.includes('email_provider_config') && !pubAfterCfg.includes('abcdefghijklmnop'));

    // Fast booking omitting paymentMethod still succeeds using first active payment option
    env.ctx.db.prepare("INSERT INTO payments (name, details, active) VALUES ('Cash', 'Pay driver', 1)").run();
    const fastBookingRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Fast Rider',
        phone: '9876501234',
        tripType: 'Local Rental',
        carCategory: 'Sedan',
        pickup: 'Chandigarh',
        pickupDate: futureDateStr(3),
        pickupTime: '11:00',
        passengerCount: 2,
        whatsappOptIn: true
      })
    });
    assert.equal(fastBookingRes.status, 201, 'Local Rental with omitted dropoff & paymentMethod must succeed');

    // Verify RFC 8291 encryption & VAPID sendPushToAll directly with mock fetch
    const sendRes = await webPush.sendPushToAll(
      env.ctx.db,
      { title: 'New Booking NRC-999', body: 'Chandigarh to Delhi' },
      async (url, init) => {
        pushedRequests.push({ url, init });
        return { ok: true, status: 201 };
      }
    );
    assert.equal(sendRes.sent, 1);
    assert.equal(pushedRequests.length, 1);
    assert.equal(pushedRequests[0].init.headers['Content-Encoding'], 'aes128gcm');
    assert.ok(pushedRequests[0].init.headers['Authorization'].startsWith('vapid t='));
    assert.ok(Buffer.isBuffer(pushedRequests[0].init.body) && pushedRequests[0].init.body.length > 86);
  } finally {
    await env.cleanup(server);
  }
});

test('TEST 8: Permanent admin login across restart (remember cookie), logout revocation & Resend sandbox owner fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northride-perm-'));
  const dbPath = path.join(dir, 'perm.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  const prevPass = process.env.ADMIN_PASSWORD;
  const prevUser = process.env.ADMIN_USERNAME;
  const prevSec = process.env.SESSION_SECRET;
  process.env.ADMIN_USERNAME = 'owner';
  process.env.ADMIN_PASSWORD = 'PermanentLoginPass!2026';
  delete process.env.SESSION_SECRET;

  const mockResendFallback = {
    ...emailReal,
    async sendEmail({ to }) {
      if (to === 'other-owner@example.com') {
        return {
          ok: false,
          provider: 'resend',
          retryable: false,
          errorCode: 'RESEND_SANDBOX_RESTRICTED',
          sandboxOwnerEmail: 'signup-owner@example.com',
          errorMessage: 'Resend sandbox mode only delivers to signup-owner@example.com'
        };
      }
      return { ok: true, provider: 'resend', messageId: 're_sandbox_delivered' };
    }
  };

  let s1, s2;
  const ctx1 = createApp({
    dbPath, reviewsFile, useMemorySessionStore: true, disableRateLimit: true, disableAutoDispatch: true, skipSeed: true,
    emailProvider: mockResendFallback
  });
  let ctx2;

  try {
    s1 = ctx1.app.listen(0);
    await new Promise(r => s1.once('listening', r));
    const url1 = `http://127.0.0.1:${s1.address().port}`;

    // 1. Admin logs in -> receives northride.remember cookie
    const loginRes = await fetch(`${url1}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'PermanentLoginPass!2026' })
    });
    assert.equal(loginRes.status, 200);
    const setCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie')];
    const rememberPair = setCookies.find(c => c && c.startsWith('northride.remember='))?.split(';')[0];
    assert.ok(rememberPair, 'Login must issue northride.remember cookie');

    // 2. Test Resend sandbox owner fallback: original job honestly Permanently Failed, fallback job Accepted By Provider
    ctx1.notificationEngine.enqueueJob({
      idempotencyKey: 'sandbox_test:owner_new_booking:1',
      bookingId: 1,
      bookingReference: 'NRC-SBX-1',
      channel: 'email',
      recipient: 'other-owner@example.com',
      eventType: 'owner_new_booking',
      payload: { subject: 'New Booking', text: 'Details', html: '<p>Details</p>' },
      maxAttempts: 1
    });
    await ctx1.notificationEngine.processPendingJobs();
    const origJob = ctx1.db.prepare("SELECT status, last_error_code FROM notification_jobs WHERE recipient = 'other-owner@example.com'").get();
    const fbJob = ctx1.db.prepare("SELECT status, provider_message_id FROM notification_jobs WHERE recipient = 'signup-owner@example.com'").get();
    assert.equal(origJob.status, 'Permanently Failed');
    assert.equal(origJob.last_error_code, 'RESEND_SANDBOX_RESTRICTED');
    assert.ok(fbJob && fbJob.status === 'Accepted By Provider', 'Fallback email must be delivered to Resend signup owner email');

    // 3. Simulate full server restart (brand new memory session store, same DB & ADMIN_PASSWORD)
    s1.closeAllConnections?.();
    await new Promise(r => s1.close(() => r()));
    s1 = null;
    ctx1.db.close();

    ctx2 = createApp({
      dbPath, reviewsFile, useMemorySessionStore: true, disableRateLimit: true, disableAutoDispatch: true, skipSeed: true,
      emailProvider: mockResendFallback
    });
    s2 = ctx2.app.listen(0);
    await new Promise(r => s2.once('listening', r));
    const url2 = `http://127.0.0.1:${s2.address().port}`;

    // Send ONLY northride.remember cookie (no northride.sid!) -> MUST stay logged in!
    const meRes = await (await fetch(`${url2}/api/admin/me`, { headers: { Cookie: rememberPair } })).json();
    assert.equal(meRes.loggedIn, true, 'Admin must stay logged in across server restarts via remember cookie');
    assert.ok(meRes.csrfToken);

    const bookingsRes = await fetch(`${url2}/api/admin/bookings`, { headers: { Cookie: rememberPair } });
    assert.equal(bookingsRes.status, 200);

    // 4. Explicit Sign Out revokes the remember cookie permanently
    const logoutRes = await fetch(`${url2}/api/admin/logout`, {
      method: 'POST',
      headers: { Cookie: rememberPair, 'X-CSRF-Token': meRes.csrfToken }
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutMe = await (await fetch(`${url2}/api/admin/me`, { headers: { Cookie: rememberPair } })).json();
    assert.equal(afterLogoutMe.loggedIn, false, 'Old remember cookie must NOT work after explicit sign out');
  } finally {
    if (s1) { s1.closeAllConnections?.(); await new Promise(r => s1.close(() => r())); }
    if (s2) { s2.closeAllConnections?.(); await new Promise(r => s2.close(() => r())); }
    try { ctx1.db.close(); } catch {}
    try { ctx2?.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = prevPass;
    if (prevUser === undefined) delete process.env.ADMIN_USERNAME; else process.env.ADMIN_USERNAME = prevUser;
    if (prevSec === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSec;
  }
});

test('Phone/WhatsApp replacement: defaults to +91 99887 58566, /contact updated, legacy +916280556037 migrated', async () => {
  const { initDatabase } = require('../lib/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northride-phone-mig-'));
  const dbPath = path.join(dir, 'mig.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  const prevSupportWa = process.env.SUPPORT_WHATSAPP_NUMBER;
  const prevAdminWa = process.env.WHATSAPP_ADMIN_NUMBER;
  delete process.env.SUPPORT_WHATSAPP_NUMBER;
  delete process.env.WHATSAPP_ADMIN_NUMBER;

  let server;
  let db;
  try {
    // 1. Seed a legacy DB containing +916280556037 and reset migration marker
    const seedDb = initDatabase(dbPath);
    const now = new Date().toISOString();
    seedDb.prepare("DELETE FROM settings WHERE key = 'migrated_wa_9988758566_v1'").run();
    seedDb.prepare("INSERT INTO notification_recipients (channel, address, label, enabled, is_primary, events_json, created_at, updated_at) VALUES ('whatsapp', '+916280556037', 'Legacy Owner', 1, 1, '[\"new_booking\"]', ?, ?)").run(now, now);
    seedDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('notification_settings', ?)").run(JSON.stringify({ adminWhatsApp: '+916280556037' }));
    seedDb.close();

    // 2. Re-open via createApp -> triggers migration and serves /api/public-data + /contact
    const ctx = createApp({ dbPath, reviewsFile, useMemorySessionStore: true, disableRateLimit: true, disableAutoDispatch: true, skipSeed: true });
    db = ctx.db;
    server = ctx.app.listen(0);
    await new Promise(r => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const pub = await (await fetch(`${baseUrl}/api/public-data`)).json();
    assert.equal(pub.support.whatsappNumber, '+91 99887 58566');
    assert.equal(pub.support.whatsappUrl, 'https://wa.me/919988758566');
    assert.equal(pub.support.secondaryPhone, '+91 99887 58566');
    assert.ok(!JSON.stringify(pub).includes('6280556037'));

    const contactRes = await fetch(`${baseUrl}/contact`);
    assert.equal(contactRes.status, 200);
    const contactHtml = await contactRes.text();
    assert.ok(contactHtml.includes('https://wa.me/919988758566'));
    assert.ok(contactHtml.includes('+91 99887 58566'));
    assert.ok(!contactHtml.includes('6280556037'));

    const waRows = db.prepare("SELECT address, is_primary FROM notification_recipients WHERE channel = 'whatsapp'").all();
    assert.deepEqual(waRows, [{ address: '+919988758566', is_primary: 1 }]);
    const savedNotif = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'notification_settings'").get().value);
    assert.equal(savedNotif.adminWhatsApp, '+919988758566');
  } finally {
    if (server) { server.closeAllConnections?.(); await new Promise(r => server.close(() => r())); }
    try { db?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevSupportWa === undefined) delete process.env.SUPPORT_WHATSAPP_NUMBER; else process.env.SUPPORT_WHATSAPP_NUMBER = prevSupportWa;
    if (prevAdminWa === undefined) delete process.env.WHATSAPP_ADMIN_NUMBER; else process.env.WHATSAPP_ADMIN_NUMBER = prevAdminWa;
  }
});
