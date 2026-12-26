const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDatabase } = require('../lib/db');
const { createNotificationEngine } = require('../lib/notificationEngine');
const emailReal = require('../lib/emailProvider');
const waReal = require('../lib/whatsappProvider');
const { createApp } = require('../server');

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northride-notif-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const db = initDatabase(dbPath);
  return { dir, dbPath, db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('Notification engine: email & WhatsApp run independently, retry on transient errors, and stay idempotent', async () => {
  const { db, cleanup } = makeTempDb();
  try {
    let emailCalls = 0;
    let waCalls = 0;

    const mockEmail = {
      ...emailReal,
      async sendEmail() {
        emailCalls++;
        if (emailCalls === 1) {
          return { ok: false, provider: 'resend', retryable: true, errorCode: 'HTTP_503', errorMessage: 'Temporary outage' };
        }
        return { ok: true, provider: 'resend', messageId: 're_msg_123' };
      }
    };

    const mockWa = {
      ...waReal,
      async sendTemplateMessage() {
        waCalls++;
        return { ok: true, provider: 'meta_whatsapp_cloud', messageId: 'wamid.TEST123' };
      }
    };

    const engine = createNotificationEngine({
      db,
      emailProvider: mockEmail,
      whatsappProvider: mockWa,
      retryDelaysMs: [10, 20, 30],
      getNotificationSettings: () => ({
        adminEmail: 'owner@example.com',
        adminWhatsApp: '+916280556037',
        ownerEmailEnabled: true,
        ownerWhatsAppEnabled: true,
        ownerSmsEnabled: false,
        customerEmailEnabled: false,
        customerWhatsAppEnabled: false,
        customerSmsEnabled: false
      })
    });

    const booking = {
      id: 1,
      reference: 'NRC-TEST-A1B2',
      name: 'Test Rider',
      phone: '+919876543210',
      customer_email: null,
      trip_type: 'One-way',
      car_category: 'Sedan',
      pickup: 'Chandigarh',
      dropoff: 'Delhi',
      pickup_date: '2026-12-31',
      pickup_time: '09:30',
      passenger_count: 2,
      estimated_fare: 3199,
      estimated_distance_km: 250,
      payment_method: 'Cash',
      notes: 'Test note',
      created_at: new Date().toISOString()
    };

    const e1 = engine.enqueueBookingCreatedNotifications(booking, null, 'https://northridecab.in');
    const e2 = engine.enqueueBookingCreatedNotifications(booking, null, 'https://northridecab.in');
    assert.equal(e1.filter(r => r.created).length, 2);
    assert.equal(e2.filter(r => r.created).length, 0, 'Duplicate enqueue must be ignored by idempotency_key');

    // First pass: email fails transiently -> Retry Scheduled, WhatsApp succeeds independently -> Accepted By Provider
    await engine.processPendingJobs();
    const emailJobAfter1 = db.prepare("SELECT * FROM notification_jobs WHERE channel = 'email'").get();
    const waJobAfter1 = db.prepare("SELECT * FROM notification_jobs WHERE channel = 'whatsapp'").get();
    assert.equal(emailJobAfter1.status, 'Retry Scheduled');
    assert.equal(emailJobAfter1.attempt_count, 1);
    assert.equal(waJobAfter1.status, 'Accepted By Provider');
    assert.equal(waJobAfter1.provider_message_id, 'wamid.TEST123');
    assert.equal(waJobAfter1.delivered_at, null, 'Provider acceptance must remain distinct from Delivered');

    // Wait for backoff delay and retry
    await new Promise(r => setTimeout(r, 30));
    await engine.processPendingJobs();
    const emailJobAfter2 = db.prepare("SELECT * FROM notification_jobs WHERE channel = 'email'").get();
    assert.equal(emailJobAfter2.status, 'Accepted By Provider');
    assert.equal(emailJobAfter2.attempt_count, 2);
    assert.equal(emailJobAfter2.provider_message_id, 're_msg_123');
    assert.equal(waCalls, 1, 'Already accepted WhatsApp job must not re-send');
  } finally {
    cleanup();
  }
});

test('WhatsApp provider maps E.164, 11 template params, token expiry (190), and template rejection (132001)', async () => {
  assert.equal(waReal.formatE164('6280556037'), '+916280556037');
  assert.equal(waReal.formatE164('09872347745'), '+919872347745');
  assert.equal(waReal.toWhatsAppDigits('+91 62805 56037'), '916280556037');

  const params = waReal.buildNewBookingTemplateParams({
    reference: 'NRC-101',
    name: 'Aarav\nKumar',
    phone: '+919876543210',
    pickup: 'Chandigarh\tSec 17',
    dropoff: 'Delhi Airport',
    pickup_date: '2026-12-30',
    pickup_time: '06:00',
    trip_type: 'Airport',
    car_category: 'Sedan',
    estimated_fare: 3199,
    payment_method: 'UPI'
  });
  assert.equal(params.length, 11);
  assert.ok(!params[1].includes('\n'), 'Newlines must be stripped for Meta templates');
  assert.ok(!params[3].includes('\t'), 'Tabs must be stripped for Meta templates');

  // Missing credentials return CONFIG_MISSING without leaking secrets
  const prevTok = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevPid = process.env.WHATSAPP_PHONE_NUMBER_ID;
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  const missingRes = await waReal.sendTemplateMessage({ to: '6280556037', parameters: params });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.errorCode, 'CONFIG_MISSING');
  assert.equal(missingRes.retryable, false);

  // Mock fetch for Meta error 190 & 132001
  const origFetch = global.fetch;
  process.env.WHATSAPP_ACCESS_TOKEN = 'EAATESTSECRET123456';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
  try {
    global.fetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: 190, message: 'Invalid OAuth access token EAATESTSECRET123456' } })
    });
    const exp = await waReal.sendTemplateMessage({ to: '6280556037', parameters: params });
    assert.equal(exp.errorCode, 'TOKEN_EXPIRED');
    assert.equal(exp.retryable, false);
    assert.ok(!exp.errorMessage.includes('EAATESTSECRET123456'), 'Token must be redacted from error messages');

    global.fetch = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { code: 132001, message: 'Template name does not exist in the translation' } })
    });
    const tpl = await waReal.sendTemplateMessage({ to: '6280556037', parameters: params });
    assert.equal(tpl.errorCode, 'TEMPLATE_ERROR');
    assert.equal(tpl.retryable, false);
  } finally {
    global.fetch = origFetch;
    if (prevTok === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN; else process.env.WHATSAPP_ACCESS_TOKEN = prevTok;
    if (prevPid === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID; else process.env.WHATSAPP_PHONE_NUMBER_ID = prevPid;
  }
});

test('Restart recovery recovers stuck Processing jobs and admin manual retry succeeds', async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const engine = createNotificationEngine({
      db,
      emailProvider: {
        ...emailReal,
        async sendEmail() { return { ok: true, provider: 'resend', messageId: 're_recovered_1' }; }
      },
      whatsappProvider: waReal,
      getNotificationSettings: () => ({ adminEmail: 'owner@example.com', ownerEmailEnabled: true })
    });

    const oldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO notification_jobs (idempotency_key, channel, recipient, event_type, payload_json, status, attempt_count, max_attempts, last_attempt_at, created_at, updated_at)
      VALUES ('stuck-1', 'email', 'owner@example.com', 'owner_new_booking', '{"subject":"S","html":"H","text":"T"}', 'Processing', 0, 5, ?, ?, ?)
    `).run(oldTime, oldTime, oldTime);

    const recovered = engine.recoverStuckJobs();
    assert.equal(recovered, 1);
    await engine.processPendingJobs();

    const job = db.prepare("SELECT * FROM notification_jobs WHERE idempotency_key = 'stuck-1'").get();
    assert.equal(job.status, 'Accepted By Provider');
    assert.equal(job.provider_message_id, 're_recovered_1');

    // Permanently failed job can be manually retried by admin
    db.prepare(`
      INSERT INTO notification_jobs (idempotency_key, channel, recipient, event_type, payload_json, status, attempt_count, max_attempts, created_at, updated_at)
      VALUES ('failed-1', 'email', 'owner@example.com', 'owner_new_booking', '{"subject":"S","html":"H","text":"T"}', 'Permanently Failed', 5, 5, ?, ?)
    `).run(oldTime, oldTime);
    const failedJob = db.prepare("SELECT id FROM notification_jobs WHERE idempotency_key = 'failed-1'").get();
    const retryRes = await engine.retryJob(failedJob.id, 'owner');
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.outcome.status, 'Accepted By Provider');
  } finally {
    cleanup();
  }
});

test('Webhook verification rejects invalid signatures, ignores duplicates, and updates delivery status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'northride-wh-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  const prevWaSecret = process.env.WHATSAPP_APP_SECRET;
  const prevWaVerify = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  const prevResendSecret = process.env.RESEND_WEBHOOK_SECRET;

  process.env.WHATSAPP_APP_SECRET = 'test_meta_app_secret';
  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'test_verify_token_123';
  const resendRawSecret = Buffer.from('supersecretresendkey123456789012');
  process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + resendRawSecret.toString('base64');

  const ctx = createApp({ dbPath, reviewsFile, useMemorySessionStore: true, disableRateLimit: true, skipSeed: true, disableAutoDispatch: true });
  const server = ctx.app.listen(0);
  await new Promise(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Seed accepted WA + Email jobs
    const now = new Date().toISOString();
    ctx.db.prepare(`
      INSERT INTO notification_jobs (idempotency_key, channel, recipient, event_type, payload_json, status, provider_message_id, created_at, updated_at)
      VALUES ('wa-wh-1', 'whatsapp', '+916280556037', 'owner_new_booking', '{}', 'Accepted By Provider', 'wamid.WH001', ?, ?),
             ('em-wh-1', 'email', 'owner@example.com', 'owner_new_booking', '{}', 'Accepted By Provider', 're_WH001', ?, ?)
    `).run(now, now, now, now);

    // 1. WhatsApp GET challenge verification
    const badChallenge = await fetch(`${baseUrl}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc`);
    assert.equal(badChallenge.status, 403);
    const goodChallenge = await fetch(`${baseUrl}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test_verify_token_123&hub.challenge=challenge_ok`);
    assert.equal(goodChallenge.status, 200);
    assert.equal(await goodChallenge.text(), 'challenge_ok');

    // 2. WhatsApp POST invalid signature rejected
    const waPayload = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.WH001', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }]
    });
    const badWa = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=deadbeef' },
      body: waPayload
    });
    assert.equal(badWa.status, 401);

    // 3. WhatsApp POST valid signature updates status to Delivered & duplicate is ignored
    const validWaSig = 'sha256=' + crypto.createHmac('sha256', 'test_meta_app_secret').update(waPayload).digest('hex');
    const okWa1 = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': validWaSig },
      body: waPayload
    });
    assert.equal(okWa1.status, 200);
    const waJob = ctx.db.prepare("SELECT * FROM notification_jobs WHERE provider_message_id = 'wamid.WH001'").get();
    assert.equal(waJob.status, 'Delivered');
    assert.ok(waJob.delivered_at);

    const okWa2 = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': validWaSig },
      body: waPayload
    });
    assert.equal(okWa2.status, 200);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) c FROM webhook_events').get().c, 1);

    // 4. Resend webhook signature verification & email.delivered update
    const resendPayload = JSON.stringify({
      type: 'email.delivered',
      created_at: new Date().toISOString(),
      data: { email_id: 're_WH001' }
    });
    const svixId = 'msg_test_001';
    const svixTs = String(Math.floor(Date.now() / 1000));
    const svixSig = 'v1,' + crypto.createHmac('sha256', resendRawSecret).update(`${svixId}.${svixTs}.${resendPayload}`).digest('base64');

    const badResend = await fetch(`${baseUrl}/api/webhooks/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'svix-id': svixId, 'svix-timestamp': svixTs, 'svix-signature': 'v1,invalid' },
      body: resendPayload
    });
    assert.equal(badResend.status, 401);

    const okResend = await fetch(`${baseUrl}/api/webhooks/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'svix-id': svixId, 'svix-timestamp': svixTs, 'svix-signature': svixSig },
      body: resendPayload
    });
    assert.equal(okResend.status, 200);
    const emJob = ctx.db.prepare("SELECT * FROM notification_jobs WHERE provider_message_id = 're_WH001'").get();
    assert.equal(emJob.status, 'Delivered');
    assert.ok(emJob.delivered_at);
  } finally {
    ctx.notificationEngine.stopWorker();
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevWaSecret === undefined) delete process.env.WHATSAPP_APP_SECRET; else process.env.WHATSAPP_APP_SECRET = prevWaSecret;
    if (prevWaVerify === undefined) delete process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN; else process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = prevWaVerify;
    if (prevResendSecret === undefined) delete process.env.RESEND_WEBHOOK_SECRET; else process.env.RESEND_WEBHOOK_SECRET = prevResendSecret;
  }
});
