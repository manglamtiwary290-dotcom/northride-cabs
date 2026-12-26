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
  addColumnIfMissing(db, 'bookings', 'estimated_fare', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'estimated_distance_km', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'fare_breakdown_json', 'TEXT');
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

  // New additive tables for lifecycle history, durable notification outbox & webhooks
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

  CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
  CREATE INDEX IF NOT EXISTS idx_bookings_pickup_date ON bookings(pickup_date);
  CREATE INDEX IF NOT EXISTS idx_bookings_user_id ON bookings(user_id);
  CREATE INDEX IF NOT EXISTS idx_bookings_created_at ON bookings(created_at);

  CREATE INDEX IF NOT EXISTS idx_status_history_booking_id ON booking_status_history(booking_id);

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
    customerSmsEnabled: false
  };

  db.prepare(`
    INSERT OR IGNORE INTO settings(key, value)
    VALUES('notification_settings', ?)
  `).run(JSON.stringify(defaultNotificationSettings));

  return db;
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
  return {
    adminEmail: (process.env.ADMIN_NOTIFICATION_EMAIL || stored.adminEmail || '').trim(),
    adminWhatsApp: (process.env.WHATSAPP_ADMIN_NUMBER || stored.adminWhatsApp || '').trim(),
    storedAdminEmail: (stored.adminEmail || '').trim(),
    storedAdminWhatsApp: (stored.adminWhatsApp || '').trim(),
    ownerEmailEnabled: stored.ownerEmailEnabled !== false,
    ownerWhatsAppEnabled: stored.ownerWhatsAppEnabled !== false,
    ownerSmsEnabled: Boolean(stored.ownerSmsEnabled),
    customerEmailEnabled: stored.customerEmailEnabled !== false,
    customerWhatsAppEnabled: stored.customerWhatsAppEnabled !== false,
    customerSmsEnabled: Boolean(stored.customerSmsEnabled)
  };
}

module.exports = {
  initDatabase,
  addColumnIfMissing,
  getNotificationSettings,
  DEFAULT_DB_PATH
};
