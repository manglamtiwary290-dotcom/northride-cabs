const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DEFAULT_DB_PATH = path.join(__dirname, '..', 'northride.sqlite');

function addColumnIfMissing(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  const exists = cols.some(c => c.name === column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function normalizeWaE164(raw) {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (trimmed.startsWith('+') && digits.length >= 8 && digits.length <= 15) {
    return '+' + digits;
  }
  if (digits.length === 10) return '+91' + digits;
  if (digits.length === 11 && digits.startsWith('0')) return '+91' + digits.slice(1);
  if (digits.length === 12 && digits.startsWith('91')) return '+' + digits;
  return '+' + digits;
}

function initDatabase(customDbPath) {
  const dbPath = customDbPath || process.env.DATABASE_PATH || DEFAULT_DB_PATH;
  const isMemory = dbPath === ':memory:';

  if (!isMemory) {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new Database(dbPath);
  if (!isMemory) {
    db.pragma('journal_mode = WAL');
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  // Preserve all existing tables untouched
  db.exec(`
  CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reference TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL,
    trip_type TEXT NOT NULL,
    car_category TEXT NOT NULL,
    pickup TEXT NOT NULL,
    dropoff TEXT NOT NULL,
    pickup_date TEXT NOT NULL,
    pickup_time TEXT NOT NULL,
    notes TEXT,
    payment_method TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Pending',
    created_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS cars (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    image_url TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    route TEXT,
    message TEXT NOT NULL,
    approved INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  `);

  // Strictly additive column migrations for existing tables
  addColumnIfMissing(db, 'bookings', 'customer_email', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'passenger_count', 'INTEGER DEFAULT 1');
  addColumnIfMissing(db, 'bookings', 'whatsapp_opt_in', 'INTEGER DEFAULT 0');
  addColumnIfMissing(db, 'bookings', 'whatsapp_opt_in_at', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'estimated_fare', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'confirmed_fare', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'estimated_distance_km', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'fare_breakdown_json', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'return_date', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'selected_car_id', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'selected_car_name', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'preferred_contact', "TEXT DEFAULT 'WhatsApp'");
  addColumnIfMissing(db, 'bookings', 'accepted_at', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'accepted_by', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'status_reason', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'internal_notes', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'updated_at', 'TEXT');

  addColumnIfMissing(db, 'cars', 'seating_capacity', 'INTEGER DEFAULT 4');
  addColumnIfMissing(db, 'cars', 'luggage_capacity', "TEXT DEFAULT '2 Large Bags'");
  addColumnIfMissing(db, 'cars', 'ac_details', "TEXT DEFAULT 'Full AC'");
  addColumnIfMissing(db, 'cars', 'starting_fare', 'INTEGER');
  addColumnIfMissing(db, 'cars', 'display_order', 'INTEGER DEFAULT 0');

  addColumnIfMissing(db, 'reviews', 'route', 'TEXT');

  // New additive tables for lifecycle history, multi-recipient alerts, durable outbox & webhooks
  db.exec(`
  CREATE TABLE IF NOT EXISTS booking_status_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id INTEGER NOT NULL,
    booking_reference TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(booking_id) REFERENCES bookings(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS notification_recipients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL CHECK (channel IN ('email', 'whatsapp')),
    address TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    is_primary INTEGER NOT NULL DEFAULT 0,
    events_json TEXT NOT NULL DEFAULT '["new_booking","failed_alert"]',
    last_status TEXT,
    last_sent_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(channel, address)
  );

  CREATE TABLE IF NOT EXISTS notification_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key TEXT UNIQUE NOT NULL,
    booking_id INTEGER,
    booking_reference TEXT,
    channel TEXT NOT NULL,
    recipient TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Queued',
    provider_name TEXT,
    provider_message_id TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    last_attempt_at TEXT,
    next_retry_at TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    delivered_at TEXT
  );

  CREATE TABLE IF NOT EXISTS notification_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    detail TEXT,
    provider_event_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(job_id) REFERENCES notification_jobs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS webhook_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    event_key TEXT UNIQUE NOT NULL,
    event_type TEXT,
    payload_summary TEXT,
    received_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT 'Admin Device',
    user_agent TEXT,
    last_status TEXT,
    last_sent_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
  CREATE INDEX IF NOT EXISTS idx_bookings_pickup_date ON bookings(pickup_date);
  CREATE INDEX IF NOT EXISTS idx_bookings_user_id ON bookings(user_id);
  CREATE INDEX IF NOT EXISTS idx_bookings_created_at ON bookings(created_at);

  CREATE INDEX IF NOT EXISTS idx_status_history_booking_id ON booking_status_history(booking_id);

  CREATE INDEX IF NOT EXISTS idx_notif_recipients_channel_enabled ON notification_recipients(channel, enabled);

  CREATE INDEX IF NOT EXISTS idx_notif_jobs_status_next_retry ON notification_jobs(status, next_retry_at);
  CREATE INDEX IF NOT EXISTS idx_notif_jobs_booking_id ON notification_jobs(booking_id);
  CREATE INDEX IF NOT EXISTS idx_notif_jobs_provider_msg_id ON notification_jobs(provider_message_id);
  CREATE INDEX IF NOT EXISTS idx_notif_jobs_channel ON notification_jobs(channel);

  CREATE INDEX IF NOT EXISTS idx_notif_events_job_id ON notification_events(job_id);
  `);

  // Seed default notification settings (no hardcoded real PII or secrets)
  const defaultNotificationSettings = {
    adminEmail: '',
    adminWhatsApp: '',
    ownerEmailEnabled: true,
    ownerWhatsAppEnabled: true,
    ownerSmsEnabled: false,
    customerEmailEnabled: true,
    customerWhatsAppEnabled: true,
    customerSmsEnabled: false,
    newBookingEmail: true,
    newBookingWhatsApp: true,
    confirmedRideEmail: true,
    confirmedRideWhatsApp: true,
    rejectedBookingEmail: true,
    rejectedBookingWhatsApp: false,
    cancelledBookingEmail: true,
    failedNotificationAlert: true
  };

  db.prepare(`
    INSERT OR IGNORE INTO settings(key, value)
    VALUES('notification_settings', ?)
  `).run(JSON.stringify(defaultNotificationSettings));

  // Non-destructive seed of notification_recipients from env/stored settings on every startup
  // (Supports comma/semicolon-separated ADMIN_NOTIFICATION_EMAIL / ADMIN_EMAIL / NOTIFICATION_EMAIL)
  try {
    const storedRow = db.prepare("SELECT value FROM settings WHERE key = 'notification_settings'").get();
    let stored = {};
    if (storedRow) {
      try { stored = JSON.parse(storedRow.value) || {}; } catch { stored = {}; }
    }
    const now = new Date().toISOString();

    const rawEnvEmails = [
      process.env.ADMIN_NOTIFICATION_EMAIL,
      process.env.ADMIN_EMAIL,
      process.env.NOTIFICATION_EMAIL,
      stored.adminEmail
    ].filter(Boolean).join(',');

    const parsedEnvEmails = Array.from(new Set(
      rawEnvEmails
        .split(/[,;\s]+/)
        .map(s => s.replace(/^["']+|["']+$/g, '').trim().toLowerCase())
        .filter(s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s))
    ));

    const existingEmailCount = db.prepare("SELECT COUNT(*) c FROM notification_recipients WHERE channel = 'email'").get().c;
    const insEmail = db.prepare(`
      INSERT OR IGNORE INTO notification_recipients (channel, address, label, enabled, is_primary, events_json, created_at, updated_at)
      VALUES ('email', ?, ?, 1, ?, '["new_booking","failed_alert"]', ?, ?)
    `);
    parsedEnvEmails.forEach((em, idx) => {
      const makePrimary = existingEmailCount === 0 && idx === 0 ? 1 : 0;
      insEmail.run(em, makePrimary ? 'Primary Owner' : 'Owner Email (Env)', makePrimary, now, now);
    });

    const waCount = db.prepare("SELECT COUNT(*) c FROM notification_recipients WHERE channel = 'whatsapp'").get().c;
    const initWaRaw = String(process.env.WHATSAPP_ADMIN_NUMBER || stored.adminWhatsApp || '').replace(/^["']+|["']+$/g, '').trim();
    const initWa = normalizeWaE164(initWaRaw);
    if (waCount === 0 && initWa) {
      db.prepare(`
        INSERT OR IGNORE INTO notification_recipients (channel, address, label, enabled, is_primary, events_json, created_at, updated_at)
        VALUES ('whatsapp', ?, 'Primary Owner', 1, 1, '["new_booking","failed_alert"]', ?, ?)
      `).run(initWa, now, now);
    }

    // One-time migration: replace legacy +916280556037 with +919988758566
    const migRow = db.prepare("SELECT value FROM settings WHERE key = 'migrated_wa_9988758566_v1'").get();
    if (!migRow) {
      const legacyWaRows = db.prepare("SELECT id, is_primary FROM notification_recipients WHERE channel = 'whatsapp' AND address LIKE '%6280556037%'").all();
      const targetWaRow = db.prepare("SELECT id FROM notification_recipients WHERE channel = 'whatsapp' AND address = '+919988758566'").get();
      if (legacyWaRows.length > 0) {
        if (targetWaRow) {
          for (const lr of legacyWaRows) {
            if (lr.is_primary) {
              db.prepare("UPDATE notification_recipients SET is_primary = 1, updated_at = ? WHERE id = ?").run(now, targetWaRow.id);
            }
            db.prepare("DELETE FROM notification_recipients WHERE id = ?").run(lr.id);
          }
        } else {
          const first = legacyWaRows[0];
          db.prepare("UPDATE notification_recipients SET address = '+919988758566', updated_at = ? WHERE id = ?").run(now, first.id);
          for (let i = 1; i < legacyWaRows.length; i++) {
            db.prepare("DELETE FROM notification_recipients WHERE id = ?").run(legacyWaRows[i].id);
          }
        }
      }
      if (stored && typeof stored.adminWhatsApp === 'string' && stored.adminWhatsApp.replace(/\D/g, '').includes('6280556037')) {
        stored.adminWhatsApp = '+919988758566';
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('notification_settings', ?)").run(JSON.stringify(stored));
      }
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('migrated_wa_9988758566_v1', '1')").run();
    }
  } catch (e) {
    console.warn('Notification recipients seed note:', e.message);
  }

  return db;
}

function parseRecipientRow(row) {
  let events = ['new_booking', 'failed_alert'];
  try {
    const parsed = JSON.parse(row.events_json || '[]');
    if (Array.isArray(parsed)) events = parsed;
  } catch {}
  return {
    id: row.id,
    channel: row.channel,
    address: row.address,
    label: row.label || '',
    enabled: Boolean(row.enabled),
    is_primary: Boolean(row.is_primary),
    events,
    last_status: row.last_status || null,
    last_sent_at: row.last_sent_at || null,
    last_error: row.last_error || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function getNotificationRecipients(db, channel = null) {
  const rows = channel
    ? db.prepare('SELECT * FROM notification_recipients WHERE channel = ? ORDER BY is_primary DESC, id ASC').all(channel)
    : db.prepare('SELECT * FROM notification_recipients ORDER BY channel ASC, is_primary DESC, id ASC').all();
  return rows.map(parseRecipientRow);
}

function getNotificationSettings(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'notification_settings'").get();
  let stored = {};
  if (row) {
    try {
      stored = JSON.parse(row.value) || {};
    } catch {
      stored = {};
    }
  }

  const emailRecipients = getNotificationRecipients(db, 'email');
  const whatsappRecipients = getNotificationRecipients(db, 'whatsapp');

  const primaryEmailRow = emailRecipients.find(r => r.enabled && r.is_primary) || emailRecipients.find(r => r.enabled);
  const primaryWaRow = whatsappRecipients.find(r => r.enabled && r.is_primary) || whatsappRecipients.find(r => r.enabled);

  const newBookingEmail = stored.newBookingEmail !== undefined
    ? Boolean(stored.newBookingEmail)
    : stored.ownerEmailEnabled !== false;
  const newBookingWhatsApp = stored.newBookingWhatsApp !== undefined
    ? Boolean(stored.newBookingWhatsApp)
    : stored.ownerWhatsAppEnabled !== false;
  const confirmedRideEmail = stored.confirmedRideEmail !== undefined
    ? Boolean(stored.confirmedRideEmail)
    : stored.customerEmailEnabled !== false;
  const confirmedRideWhatsApp = stored.confirmedRideWhatsApp !== undefined
    ? Boolean(stored.confirmedRideWhatsApp)
    : stored.customerWhatsAppEnabled !== false;
  const rejectedBookingEmail = stored.rejectedBookingEmail !== undefined
    ? Boolean(stored.rejectedBookingEmail)
    : confirmedRideEmail;
  const rejectedBookingWhatsApp = stored.rejectedBookingWhatsApp !== undefined
    ? Boolean(stored.rejectedBookingWhatsApp)
    : false;
  const cancelledBookingEmail = stored.cancelledBookingEmail !== undefined
    ? Boolean(stored.cancelledBookingEmail)
    : confirmedRideEmail;
  const failedNotificationAlert = stored.failedNotificationAlert !== undefined
    ? Boolean(stored.failedNotificationAlert)
    : true;

  return {
    adminEmail: (primaryEmailRow?.address || process.env.ADMIN_NOTIFICATION_EMAIL || stored.adminEmail || '').trim(),
    adminWhatsApp: (primaryWaRow?.address || process.env.WHATSAPP_ADMIN_NUMBER || stored.adminWhatsApp || '').trim(),
    storedAdminEmail: (stored.adminEmail || '').trim(),
    storedAdminWhatsApp: (stored.adminWhatsApp || '').trim(),
    emailRecipients,
    whatsappRecipients,
    // Backward-compatible legacy flag names
    ownerEmailEnabled: newBookingEmail,
    ownerWhatsAppEnabled: newBookingWhatsApp,
    ownerSmsEnabled: Boolean(stored.ownerSmsEnabled),
    customerEmailEnabled: confirmedRideEmail,
    customerWhatsAppEnabled: confirmedRideWhatsApp,
    customerSmsEnabled: Boolean(stored.customerSmsEnabled),
    // 8 granular switches
    newBookingEmail,
    newBookingWhatsApp,
    confirmedRideEmail,
    confirmedRideWhatsApp,
    rejectedBookingEmail,
    rejectedBookingWhatsApp,
    cancelledBookingEmail,
    failedNotificationAlert
  };
}

module.exports = {
  initDatabase,
  addColumnIfMissing,
  getNotificationSettings,
  getNotificationRecipients,
  parseRecipientRow,
  DEFAULT_DB_PATH
};
