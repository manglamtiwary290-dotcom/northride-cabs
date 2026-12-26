const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { calculateFareEstimate } = require('../lib/fares');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'northride-bookings-'));
}

function futureDateStr(daysAhead = 5) {
  const d = new Date(Date.now() + daysAhead * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

async function startTestApp(overrides = {}) {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'test.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  const prevAdminPass = process.env.ADMIN_PASSWORD;
  const prevAdminUser = process.env.ADMIN_USERNAME;
  const prevNotifEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
  const prevWaAdmin = process.env.WHATSAPP_ADMIN_NUMBER;

  process.env.ADMIN_USERNAME = 'owner';
  process.env.ADMIN_PASSWORD = 'TestStrongPassword!123';
  process.env.ADMIN_NOTIFICATION_EMAIL = 'owner-test@example.com';
  process.env.WHATSAPP_ADMIN_NUMBER = '+919876543210';

  const ctx = createApp({
    dbPath,
    reviewsFile,
    useMemorySessionStore: true,
    disableRateLimit: true,
    disableAutoDispatch: true,
    skipSeed: true,
    ...overrides
  });

  const server = ctx.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const cleanup = async () => {
    ctx.notificationEngine.stopWorker();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    try { ctx.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    process.env.ADMIN_PASSWORD = prevAdminPass;
    process.env.ADMIN_USERNAME = prevAdminUser;
    process.env.ADMIN_NOTIFICATION_EMAIL = prevNotifEmail;
    process.env.WHATSAPP_ADMIN_NUMBER = prevWaAdmin;
  };

  return { ...ctx, server, baseUrl, cleanup };
}

test('Booking creation succeeds, calculates fare snapshot, hides internal DB ID, and creates outbox jobs', async () => {
  const t = await startTestApp();
  try {
    const payload = {
      name: 'Rajesh Test',
      phone: '+91 98111 22334',
      email: 'rajesh@example.com',
      tripType: 'One-way',
      carCategory: 'Sedan',
      pickup: 'Chandigarh',
      dropoff: 'Delhi Airport',
      pickupDate: futureDateStr(4),
      pickupTime: '10:30',
      passengerCount: 3,
      whatsappOptIn: true,
      notes: 'Terminal 3 pickup',
      paymentMethod: 'Cash'
    };

    const res = await fetch(`${t.baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    assert.equal(res.status, 201);
    assert.match(data.reference, /^NRC-[A-Z0-9]+-[A-F0-9]{4}$/);
    assert.equal(data.status, 'Pending');
    assert.equal(data.id, undefined, 'Internal numeric DB ID must never be exposed');
    assert.equal(data.estimatedFare, 3199);

    const expected = calculateFareEstimate({
      pickup: payload.pickup,
      dropoff: payload.dropoff,
      tripType: payload.tripType,
      carCategory: payload.carCategory
    });
    assert.equal(data.estimatedFare, expected.estimatedFare);

    // Verify DB record & status history & outbox jobs
    const row = t.db.prepare('SELECT * FROM bookings WHERE reference = ?').get(data.reference);
    assert.ok(row);
    assert.equal(row.customer_email, 'rajesh@example.com');
    assert.equal(row.passenger_count, 3);
    assert.equal(row.whatsapp_opt_in, 1);
    assert.equal(row.estimated_fare, 3199);

    const history = t.db.prepare('SELECT * FROM booking_status_history WHERE booking_id = ?').all(row.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].to_status, 'Pending');

    const jobs = t.db.prepare('SELECT channel, event_type FROM notification_jobs WHERE booking_id = ?').all(row.id);
    assert.equal(jobs.length, 2);
    assert.ok(jobs.some(j => j.channel === 'email' && j.event_type === 'owner_new_booking'));
    assert.ok(jobs.some(j => j.channel === 'whatsapp' && j.event_type === 'owner_new_booking'));
  } finally {
    await t.cleanup();
  }
});

test('Booking validation rejects invalid phone, email, date, past time, missing fields, and excess passengers', async () => {
  const t = await startTestApp();
  try {
    const valid = {
      name: 'Anita Sharma',
      phone: '9876543210',
      email: 'anita@example.com',
      tripType: 'One-way',
      carCategory: 'Sedan',
      pickup: 'Chandigarh',
      dropoff: 'Ludhiana',
      pickupDate: futureDateStr(2),
      pickupTime: '11:00',
      passengerCount: 2,
      paymentMethod: 'Cash'
    };

    const cases = [
      { label: 'invalid phone', patch: { phone: '12345' } },
      { label: 'non-Indian mobile prefix', patch: { phone: '5123456789' } },
      { label: 'invalid email', patch: { email: 'not-an-email' } },
      { label: 'bad date format', patch: { pickupDate: '26-12-2026' } },
      { label: 'past date', patch: { pickupDate: '2020-01-01' } },
      { label: 'missing dropoff', patch: { dropoff: '' } },
      { label: 'excess passengers for Sedan', patch: { carCategory: 'Sedan', passengerCount: 6 } }
    ];

    for (const c of cases) {
      const res = await fetch(`${t.baseUrl}/api/bookings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...valid, ...c.patch })
      });
      assert.equal(res.status, 400, `Expected 400 for ${c.label}`);
    }
  } finally {
    await t.cleanup();
  }
});

test('Duplicate & simultaneous bookings are safely deduplicated without duplicate notification jobs', async () => {
  const t = await startTestApp();
  try {
    const payload = {
      name: 'Vikram Singh',
      phone: '+919888877777',
      tripType: 'One-way',
      carCategory: 'SUV',
      pickup: 'Chandigarh',
      dropoff: 'Amritsar',
      pickupDate: futureDateStr(3),
      pickupTime: '09:00',
      passengerCount: 5,
      paymentMethod: 'UPI'
    };

    const [r1, r2] = await Promise.all([
      fetch(`${t.baseUrl}/api/bookings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
      fetch(`${t.baseUrl}/api/bookings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.ok(statuses.includes(201));

    const r3 = await fetch(`${t.baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const d3 = await r3.json();
    assert.equal(r3.status, 200);
    assert.equal(d3.isDuplicate, true);

    const count = t.db.prepare('SELECT COUNT(*) c FROM bookings').get().c;
    assert.equal(count, 1, 'Only 1 booking row should exist');
    const jobsCount = t.db.prepare('SELECT COUNT(*) c FROM notification_jobs').get().c;
    assert.equal(jobsCount, 2, 'Only 1 email + 1 whatsapp job should exist');
  } finally {
    await t.cleanup();
  }
});

test('Database failure never returns a fake booking success', async () => {
  const t = await startTestApp();
  try {
    // Force DB error by closing the underlying connection before submitting
    t.db.close();
    const res = await fetch(`${t.baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'DB Fail Test',
        phone: '9876543211',
        tripType: 'One-way',
        carCategory: 'Sedan',
        pickup: 'Chandigarh',
        dropoff: 'Patiala',
        pickupDate: futureDateStr(2),
        pickupTime: '12:00',
        paymentMethod: 'Cash'
      })
    });
    assert.equal(res.status, 500);
    const data = await res.json();
    assert.equal(data.reference, undefined);
    assert.ok(data.error);
  } finally {
    await t.cleanup();
  }
});

test('Existing booking records remain readable after additive migration', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'legacy.sqlite');
  const reviewsFile = path.join(dir, 'reviews.json');
  fs.writeFileSync(reviewsFile, '[]', 'utf8');

  // Create legacy-shaped DB before calling createApp
  const Database = require('better-sqlite3');
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, reference TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL,
      trip_type TEXT NOT NULL, car_category TEXT NOT NULL, pickup TEXT NOT NULL, dropoff TEXT NOT NULL,
      pickup_date TEXT NOT NULL, pickup_time TEXT NOT NULL, notes TEXT, payment_method TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending', created_at TEXT NOT NULL
    );
    INSERT INTO users VALUES ('NR-LEGACY1', 'Old Customer', '+919800000001', '2026-10-01T10:00:00.000Z');
    INSERT INTO bookings (reference, user_id, trip_type, car_category, pickup, dropoff, pickup_date, pickup_time, payment_method, status, created_at)
    VALUES ('NRC-LEGACY-001', 'NR-LEGACY1', 'One-way', 'Sedan', 'Chandigarh', 'Delhi', '2026-12-30', '08:00', 'Cash', 'Confirmed', '2026-10-01T10:00:00.000Z');
  `);
  legacy.close();

  process.env.ADMIN_USERNAME = 'owner';
  process.env.ADMIN_PASSWORD = 'TestStrongPassword!123';
  const ctx = createApp({ dbPath, reviewsFile, useMemorySessionStore: true, disableRateLimit: true, skipSeed: true });
  try {
    const row = ctx.db.prepare('SELECT * FROM bookings WHERE reference = ?').get('NRC-LEGACY-001');
    assert.ok(row);
    assert.equal(row.status, 'Confirmed');
    assert.equal(row.customer_email, null);
    assert.equal(row.passenger_count, 1);
  } finally {
    ctx.notificationEngine.stopWorker();
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
