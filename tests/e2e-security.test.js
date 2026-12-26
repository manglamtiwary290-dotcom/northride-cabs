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

test('End-to-end lifecycle + security (auth, CSRF, secret redaction, legal pages, SEO)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northride-e2e-'));
  const dbPath = path.join(dir, 'e2e.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  const sentEmails = [];
  const sentWa = [];

  const prev = {
    ADMIN_USERNAME: process.env.ADMIN_USERNAME,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_NOTIFICATION_EMAIL: process.env.ADMIN_NOTIFICATION_EMAIL,
    WHATSAPP_ADMIN_NUMBER: process.env.WHATSAPP_ADMIN_NUMBER,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM_ADDRESS: process.env.EMAIL_FROM_ADDRESS,
    WHATSAPP_ACCESS_TOKEN: process.env.WHATSAPP_ACCESS_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: process.env.WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED: process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED
  };

  process.env.ADMIN_USERNAME = 'owner';
  process.env.ADMIN_PASSWORD = 'E2eStrongPassword!99';
  process.env.ADMIN_NOTIFICATION_EMAIL = 'owner@example.com';
  process.env.WHATSAPP_ADMIN_NUMBER = '+919988758566';
  process.env.RESEND_API_KEY = 're_super_secret_should_never_leak';
  process.env.EMAIL_FROM_ADDRESS = 'bookings@northridecab.in';
  process.env.WHATSAPP_ACCESS_TOKEN = 'EAA_SUPER_SECRET_TOKEN_SHOULD_NOT_LEAK';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '999888777';
  process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED = 'northride_confirmed_v1';

  const ctx = createApp({
    dbPath,
    reviewsFile,
    useMemorySessionStore: true,
    disableRateLimit: true,
    disableAutoDispatch: true,
    skipSeed: true,
    emailProvider: {
      ...emailReal,
      async sendEmail(args) {
        sentEmails.push(args);
        return { ok: true, provider: 'resend', messageId: `re_${sentEmails.length}` };
      }
    },
    whatsappProvider: {
      ...waReal,
      async sendTemplateMessage(args) {
        sentWa.push(args);
        return { ok: true, provider: 'meta_whatsapp_cloud', messageId: `wamid.${sentWa.length}` };
      }
    }
  });

  const server = ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Unauthenticated admin access is blocked
    assert.equal((await fetch(`${baseUrl}/api/admin/bookings`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/admin/notifications`)).status, 401);

    // 2. Public endpoints & SEO/legal pages are accessible and leak zero secrets
    const pubData = await (await fetch(`${baseUrl}/api/public-data`)).json();
    const pubStr = JSON.stringify(pubData);
    assert.ok(!pubStr.includes('re_super_secret_should_never_leak'));
    assert.ok(!pubStr.includes('EAA_SUPER_SECRET_TOKEN_SHOULD_NOT_LEAK'));

    for (const route of ['/', '/about', '/contact', '/fare-policy', '/cancellation-policy', '/refund-policy', '/privacy-policy', '/terms', '/robots.txt', '/sitemap.xml']) {
      const r = await fetch(`${baseUrl}${route}`);
      assert.equal(r.status, 200, `Expected 200 for ${route}`);
    }

    // 3. Customer submits booking with email & WhatsApp opt-in
    const bRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Priya Verma',
        phone: '+91 98765 11223',
        email: 'priya@example.com',
        tripType: 'One-way',
        carCategory: 'Sedan',
        pickup: 'Chandigarh',
        dropoff: 'Noida',
        pickupDate: futureDateStr(6),
        pickupTime: '07:30',
        passengerCount: 2,
        whatsappOptIn: true,
        notes: 'Need <script>alert(1)</script> safe handling',
        paymentMethod: 'UPI'
      })
    });
    assert.equal(bRes.status, 201);
    const bData = await bRes.json();
    assert.equal(bData.status, 'Pending');

    // Dispatch owner notifications
    await ctx.notificationEngine.processPendingJobs();
    assert.equal(sentEmails.length, 1);
    assert.ok(sentEmails[0].subject.includes(bData.reference));
    assert.ok(sentEmails[0].html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'XSS must be escaped in email HTML');
    assert.equal(sentWa.length, 1);
    assert.equal(sentWa[0].parameters.length, 11);

    // 4. Admin signs in
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'E2eStrongPassword!99' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const { csrfToken } = await loginRes.json();
    assert.ok(csrfToken);

    // 5. Missing CSRF token on admin POST is rejected with 403
    const bookingRow = ctx.db.prepare('SELECT id FROM bookings WHERE reference = ?').get(bData.reference);
    const noCsrf = await fetch(`${baseUrl}/api/admin/bookings/${bookingRow.id}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ internal_notes: 'test' })
    });
    assert.equal(noCsrf.status, 403);

    // 6. Admin saves internal note & checks secrets are never exposed in notification settings
    const noteRes = await fetch(`${baseUrl}/api/admin/bookings/${bookingRow.id}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ internal_notes: 'Assign Dzire HR-01-AB-1234' })
    });
    assert.equal(noteRes.status, 200);

    const nsRes = await (await fetch(`${baseUrl}/api/admin/notification-settings`, { headers: { Cookie: cookie } })).json();
    const nsStr = JSON.stringify(nsRes);
    assert.ok(!nsStr.includes('re_super_secret_should_never_leak'));
    assert.ok(!nsStr.includes('EAA_SUPER_SECRET_TOKEN_SHOULD_NOT_LEAK'));
    assert.equal(nsRes.providers.email.configured, true);
    assert.equal(nsRes.providers.whatsapp.configured, true);

    // 7. Admin accepts booking -> status Confirmed, accepted_by/at recorded, customer confirmation email+WA queued & sent
    const acceptRes = await fetch(`${baseUrl}/api/admin/bookings/${bookingRow.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ status: 'Confirmed', reason: 'Driver confirmed' })
    });
    assert.equal(acceptRes.status, 200);
    const acceptData = await acceptRes.json();
    assert.equal(acceptData.notificationsQueued, 2);

    await ctx.notificationEngine.processPendingJobs();
    assert.equal(sentEmails.length, 2, 'Customer confirmation email should be sent');
    assert.equal(sentWa.length, 2, 'Customer opted-in confirmation WhatsApp should be sent');

    // 8. Admin booking details include full status history & masked notification history
    const details = await (await fetch(`${baseUrl}/api/admin/bookings/${bookingRow.id}/details`, { headers: { Cookie: cookie } })).json();
    assert.equal(details.booking.status, 'Confirmed');
    assert.equal(details.booking.accepted_by, 'owner');
    assert.ok(details.booking.accepted_at);
    assert.equal(details.booking.internal_notes, 'Assign Dzire HR-01-AB-1234');
    assert.equal(details.statusHistory.length, 2);
    assert.equal(details.notifications.length, 4);
    assert.ok(details.notifications.every(n => n.recipient === undefined && Boolean(n.recipient_masked)));
  } finally {
    ctx.notificationEngine.stopWorker();
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
