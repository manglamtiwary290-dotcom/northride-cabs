require('dotenv').config();

const express = require('express');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const bcrypt = require('bcryptjs');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const crypto = require('crypto');
const twilio = require('twilio');
const fs = require('fs');
const multer = require('multer');

const { initDatabase, getNotificationSettings, getNotificationRecipients, parseRecipientRow } = require('./lib/db');
const {
  FARE_KEYS,
  FARE_DEFAULTS,
  TRIP_TYPES,
  VEHICLE_LIMITS,
  getPassengerLimit,
  calculateFareEstimate,
  calculateFleetEstimates,
  getFarePolicySummary
} = require('./lib/fares');
const defaultEmailProvider = require('./lib/emailProvider');
const defaultWhatsAppProvider = require('./lib/whatsappProvider');
const defaultWebPushProvider = require('./lib/webPushProvider');
const { createNotificationEngine, maskRecipient } = require('./lib/notificationEngine');

const clean = (value, max = 250) =>
  String(value ?? '').trim().slice(0, max);

// Strict Indian mobile number validation (10 digits starting 6-9, optional +91 / 91 / 0 prefix)
function isValidIndianMobile(value) {
  const raw = String(value ?? '').trim();
  if (!/^\+?[0-9\s()-]{10,18}$/.test(raw)) return false;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return /^[6-9]\d{9}$/.test(digits);
  if (digits.length === 11 && digits.startsWith('0')) return /^[6-9]\d{9}$/.test(digits.slice(1));
  if (digits.length === 12 && digits.startsWith('91')) return /^[6-9]\d{9}$/.test(digits.slice(2));
  return false;
}

// Accepts valid Indian mobile numbers OR explicit international E.164 numbers (+country...)
function isValidBookingPhone(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  if (isValidIndianMobile(raw)) return true;
  if (raw.startsWith('+')) {
    const compact = raw.replace(/[\s()-]/g, '');
    if (compact.startsWith('+91')) return isValidIndianMobile(compact);
    return /^\+[1-9]\d{7,14}$/.test(compact);
  }
  return false;
}

function isValidEmail(value) {
  const s = String(value ?? '').trim();
  if (!s) return true; // optional when blank
  return s.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
}

function canonicalPhone(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length >= 10) {
    return '+91' + digits.slice(-10);
  }
  return digits ? '+' + digits : '';
}

function createSmsProvider() {
  const getClient = () => {
    if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
      return null;
    }
    return twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  };

  return {
    isConfigured: () => Boolean(
      process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER
    ),
    async sendSms(to, body) {
      const client = getClient();
      if (!client || !process.env.TWILIO_PHONE_NUMBER || !to) {
        return {
          ok: false,
          provider: 'twilio',
          retryable: false,
          errorCode: 'CONFIG_MISSING',
          errorMessage: 'Twilio SMS credentials are not configured.'
        };
      }
      try {
        const msg = await client.messages.create({
          from: process.env.TWILIO_PHONE_NUMBER,
          to,
          body
        });
        return {
          ok: true,
          provider: 'twilio',
          messageId: msg.sid || null
        };
      } catch (error) {
        return {
          ok: false,
          provider: 'twilio',
          retryable: error.status === 429 || (error.status >= 500),
          errorCode: String(error.code || 'TWILIO_ERROR'),
          errorMessage: String(error.message || 'SMS delivery failed').slice(0, 300)
        };
      }
    }
  };
}

function getSupportInfo() {
  const primaryPhone = (process.env.SUPPORT_PHONE_PRIMARY || '+91 98723 47745').trim();
  const secondaryPhone = (process.env.SUPPORT_PHONE_SECONDARY || '+91 99887 58566').trim();
  const whatsappNumber = (process.env.SUPPORT_WHATSAPP_NUMBER || process.env.WHATSAPP_ADMIN_NUMBER || '+91 99887 58566').trim();
  const whatsappDigits = whatsappNumber.replace(/\D/g, '').slice(-10);
  const supportEmail = (process.env.SUPPORT_EMAIL || '').trim();
  return {
    primaryPhone,
    secondaryPhone,
    whatsappNumber,
    whatsappUrl: whatsappDigits ? `https://wa.me/91${whatsappDigits}` : '',
    supportEmail
  };
}

function createApp(options = {}) {
  const isProduction = process.env.NODE_ENV === 'production';
  const dbPath = options.dbPath || process.env.DATABASE_PATH || path.join(__dirname, 'northride.sqlite');
  const db = initDatabase(dbPath);
  const publicDir = path.join(__dirname, 'public');
  const reviewsFile = options.reviewsFile || path.join(__dirname, 'reviews-data.json');
  const emailProvider = options.emailProvider || defaultEmailProvider;
  const whatsappProvider = options.whatsappProvider || defaultWhatsAppProvider;
  const webPushProvider = options.webPushProvider || defaultWebPushProvider;
  const smsProvider = options.smsProvider || createSmsProvider();

  function readStoredEmailConfig() {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'email_provider_config'").get();
      return row?.value ? (JSON.parse(row.value) || {}) : {};
    } catch {
      return {};
    }
  }
  if (typeof emailProvider.setEmailConfigGetter === 'function') {
    emailProvider.setEmailConfigGetter(readStoredEmailConfig);
  }
  const publicBaseUrl = (options.publicBaseUrl || process.env.PUBLIC_BASE_URL || 'https://northridecab.in').replace(/\/+$/, '');
  const disableRateLimit = Boolean(options.disableRateLimit);
  const sessionDbDir = options.sessionDbDir || __dirname;

  // Admin & session secrets from environment — NO hardcoded password literals
  const adminUser = (process.env.ADMIN_USERNAME || 'owner').trim();
  const adminPass = (process.env.ADMIN_PASSWORD || '').trim();
  let sessionSecret = (process.env.SESSION_SECRET || '').trim();
  if (!sessionSecret) {
    if (adminPass) {
      // Deterministic secret derived from ADMIN_PASSWORD so admin stays signed in across Render restarts/sleeps
      sessionSecret = Buffer.from(
        crypto.hkdfSync('sha256', adminPass, 'northride-session-salt-v1', 'express-session-secret', 32)
      ).toString('hex');
    } else {
      const persisted = db.prepare("SELECT value FROM settings WHERE key = 'session_secret_persisted'").get();
      if (persisted?.value) {
        sessionSecret = persisted.value;
      } else {
        sessionSecret = crypto.randomBytes(32).toString('hex');
        db.prepare(`
          INSERT INTO settings (key, value) VALUES ('session_secret_persisted', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(sessionSecret);
      }
    }
  }
  const rememberKey = Buffer.from(
    crypto.hkdfSync('sha256', sessionSecret, 'northride-remember-v1', 'admin-remember-cookie', 32)
  );
  const REMEMBER_COOKIE = 'northride.remember';
  const PERMANENT_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

  function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return out;
    for (const part of cookieHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim();
      const val = part.slice(eq + 1).trim();
      try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
    }
    return out;
  }

  function computeAdminPwTag(adminRow) {
    return crypto.createHmac('sha256', rememberKey)
      .update(String(adminPass || adminRow?.password_hash || ''))
      .digest('hex')
      .slice(0, 16);
  }

  function computeAdminCsrf(tokenB64) {
    return crypto.createHmac('sha256', rememberKey)
      .update(`${tokenB64}:csrf`)
      .digest('hex')
      .slice(0, 48);
  }

  function issueRememberCookie(req, res, adminRow) {
    const payload = { u: adminRow.username, iat: Date.now(), pt: computeAdminPwTag(adminRow) };
    const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', rememberKey).update(b64).digest('base64url');
    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
    res.cookie(REMEMBER_COOKIE, `${b64}.${sig}`, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction && isHttps,
      maxAge: PERMANENT_MAX_AGE_MS,
      path: '/'
    });
    return computeAdminCsrf(b64);
  }

  // Persistent reviews JSON store helpers
  function readReviewsFromFile() {
    try {
      if (fs.existsSync(reviewsFile)) {
        const data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
        if (Array.isArray(data)) return data;
      }
    } catch (e) {
      console.warn('Error reading reviews-data.json:', e.message);
    }
    return [];
  }

  function writeReviewsToFile(list) {
    try {
      fs.writeFileSync(reviewsFile, JSON.stringify(list, null, 2), 'utf8');
    } catch (e) {
      console.warn('Error writing reviews-data.json:', e.message);
    }
  }

  function persistReviewToFile(newReview) {
    try {
      const list = readReviewsFromFile();
      const idx = list.findIndex(r => r.id === newReview.id);
      if (idx >= 0) {
        list[idx] = newReview;
      } else {
        list.unshift(newReview);
      }
      writeReviewsToFile(list);
    } catch (err) {
      console.error('Failed to persist review:', err.message);
    }
  }

  // Seed reviews from reviews-data.json if missing (additive, never deletes existing)
  if (!options.skipSeed) {
    try {
      const fileReviews = readReviewsFromFile();
      if (Array.isArray(fileReviews) && fileReviews.length > 0) {
        const checkStmt = db.prepare('SELECT id FROM reviews WHERE id = ?');
        const insertWithId = db.prepare(`
          INSERT INTO reviews (id, name, rating, route, message, approved, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        const insertNoId = db.prepare(`
          INSERT INTO reviews (name, rating, route, message, approved, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `);

        fileReviews.forEach(r => {
          if (!checkStmt.get(r.id)) {
            try {
              insertWithId.run(r.id, r.name, r.rating, r.route || null, r.message, r.approved ?? 1, r.created_at || new Date().toISOString());
            } catch {
              insertNoId.run(r.name, r.rating, r.route || null, r.message, r.approved ?? 1, r.created_at || new Date().toISOString());
            }
          }
        });
      }
    } catch (e) {
      console.warn('Reviews seeding note:', e.message);
    }
  }

  function getReviewSummary() {
    const dbStats = db.prepare(`
      SELECT COUNT(*) AS count,
             COALESCE(SUM(rating), 0) AS total_score,
             COALESCE(SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END), 0) AS stars_5,
             COALESCE(SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END), 0) AS stars_4,
             COALESCE(SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END), 0) AS stars_3,
             COALESCE(SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END), 0) AS stars_2,
             COALESCE(SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END), 0) AS stars_1
      FROM reviews
      WHERE approved = 1
    `).get();

    const base5 = 456;
    const base4 = 36;
    const base3 = 6;
    const base2 = 1;
    const base1 = 1;
    const baseCount = base5 + base4 + base3 + base2 + base1;
    const baseScore = (base5 * 5) + (base4 * 4) + (base3 * 3) + (base2 * 2) + (base1 * 1);

    const total5 = base5 + (dbStats.stars_5 || 0);
    const total4 = base4 + (dbStats.stars_4 || 0);
    const total3 = base3 + (dbStats.stars_3 || 0);
    const total2 = base2 + (dbStats.stars_2 || 0);
    const total1 = base1 + (dbStats.stars_1 || 0);

    const totalCount = baseCount + (dbStats.count || 0);
    const totalScore = baseScore + (dbStats.total_score || 0);
    const combinedAvg = Math.min(5.0, Math.max(1.0, Math.round((totalScore / totalCount) * 10) / 10));

    return {
      count: totalCount,
      average: combinedAvg,
      stars_5: total5,
      stars_4: total4,
      stars_3: total3,
      stars_2: total2,
      stars_1: total1,
      pct_5: Math.round((total5 / totalCount) * 100),
      pct_4: Math.round((total4 / totalCount) * 100),
      pct_3: Math.round((total3 / totalCount) * 100),
      pct_2: Math.round((total2 / totalCount) * 100),
      pct_1: Math.round((total1 / totalCount) * 100),
      recommendationRate: Math.round(((total5 + total4) / totalCount) * 100),
      dbReviewsCount: dbStats.count || 0
    };
  }

  // Seed/sync admin accounts strictly from env var (never hardcoded password)
  // Supports configured ADMIN_USERNAME as well as legacy 'owner' and 'admin' usernames
  if (adminPass) {
    const adminUsernames = Array.from(new Set([adminUser, 'owner', 'admin'].map(u => String(u || '').trim().toLowerCase()).filter(Boolean)));
    const hashed = bcrypt.hashSync(adminPass, 12);
    for (const u of adminUsernames) {
      const existing = db.prepare('SELECT id, password_hash FROM admins WHERE LOWER(username) = LOWER(?)').get(u);
      if (!existing) {
        db.prepare('INSERT INTO admins(username, password_hash) VALUES(?, ?)').run(u, hashed);
      } else if (!bcrypt.compareSync(adminPass, existing.password_hash)) {
        db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashed, existing.id);
      }
    }
  } else {
    const adminCount = db.prepare('SELECT COUNT(*) c FROM admins').get().c;
    if (adminCount === 0) {
      console.warn('WARNING: No admin account exists and ADMIN_PASSWORD is not set in environment.');
    }
  }

  // Remove any legacy unversioned vapid_jwk row cleanly
  try {
    db.prepare("DELETE FROM settings WHERE key = 'vapid_jwk'").run();
  } catch {}

  // Seed default cars/payments/settings on fresh DB only
  if (!db.prepare('SELECT id FROM cars LIMIT 1').get()) {
    const insertCar = db.prepare(
      'INSERT INTO cars(name, category, description, image_url, seating_capacity, luggage_capacity, ac_details, display_order) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
    );
    [
      ['Comfort Sedan', 'Sedan', 'Ideal for city rides and airport transfers', 'https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=1000&q=85', 4, '2 Large Bags', 'Full AC', 1],
      ['Premium SUV', 'SUV', 'Extra room for families and luggage', 'https://images.unsplash.com/photo-1519641471654-76ce0107ad1b?auto=format&fit=crop&w=1000&q=85', 6, '3 Large Bags', 'Dual AC', 2],
      ['Family XUV', 'XUV', 'Comfortable group travel across North India', 'https://images.unsplash.com/photo-1563720223185-11003d516935?auto=format&fit=crop&w=1000&q=85', 7, '4 Large Bags', 'Rear AC Vents', 3]
    ].forEach(car => insertCar.run(...car));
  }

  if (!db.prepare('SELECT id FROM payments LIMIT 1').get()) {
    const insertPayment = db.prepare('INSERT INTO payments(name, details) VALUES(?, ?)');
    [
      ['Cash', 'Pay the driver directly'],
      ['UPI', 'Ask the admin for the verified UPI QR/details'],
      ['Online payment', 'Payment link will be shared after confirmation']
    ].forEach(payment => insertPayment.run(...payment));
  }

  db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)').run(
    'announcement',
    'Airport transfers, Chandigarh local rides & All India tours'
  );

  // Initialize durable Notification Engine
  const notificationEngine = createNotificationEngine({
    db,
    emailProvider,
    whatsappProvider,
    smsProvider,
    getNotificationSettings: () => getNotificationSettings(db),
    retryDelaysMs: options.retryDelaysMs,
    publicBaseUrl
  });

  function readFarePrices() {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'fare_prices'").get();
    if (!row) return { ...FARE_DEFAULTS };
    try {
      return { ...FARE_DEFAULTS, ...(JSON.parse(row.value) || {}) };
    } catch {
      return { ...FARE_DEFAULTS };
    }
  }

  function recordStatusHistory({ bookingId, bookingReference, fromStatus, toStatus, changedBy, reason }) {
    db.prepare(`
      INSERT INTO booking_status_history (booking_id, booking_reference, from_status, to_status, changed_by, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(bookingId, bookingReference, fromStatus || null, toStatus, changedBy || 'system', reason || null, new Date().toISOString());
  }

  // Express setup
  const app = express();
  app.disable('x-powered-by');

  // Canonical Domain & HTTPS 301 Permanent Redirection
  app.use((req, res, next) => {
    const host = (req.headers.host || '').toLowerCase().split(':')[0];
    const proto = req.headers['x-forwarded-proto'];
    const canonicalDomain = 'northridecab.in';

    const isRenderDomain = host.includes('onrender.com');
    const isHttp = proto && proto !== 'https';
    const isWrongHost = host && host !== canonicalDomain && host !== `www.${canonicalDomain}` && host !== 'localhost' && host !== '127.0.0.1';

    if (isRenderDomain || (isProduction && (isWrongHost || isHttp))) {
      return res.redirect(301, `https://${canonicalDomain}${req.url}`);
    }
    next();
  });

  app.use(compression());
  app.use(helmet({
    contentSecurityPolicy: false,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true
    }
  }));

  // Capture raw body bytes for webhook HMAC signature verification
  app.use(express.json({
    limit: '100kb',
    verify: (req, res, buf) => {
      if (req.originalUrl && req.originalUrl.startsWith('/api/webhooks/')) {
        req.rawBody = Buffer.from(buf);
      }
    }
  }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));

  if (isProduction || process.env.TRUST_PROXY === '1') {
    app.set('trust proxy', 1);
  }

  const sessionConfig = {
    secret: sessionSecret,
    resave: false,
    rolling: true,
    saveUninitialized: false,
    name: 'northride.sid',
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction ? 'auto' : false,
      maxAge: PERMANENT_MAX_AGE_MS
    }
  };
  if (!options.useMemorySessionStore) {
    sessionConfig.store = new SQLiteStore({
      db: options.sessionDbName || 'sessions.sqlite',
      dir: sessionDbDir
    });
  }
  app.use(session(sessionConfig));

  // Auto-restore admin session from stateless signed httpOnly remember cookie across Render restarts/redeploys
  app.use((req, res, next) => {
    if (!req.session?.admin) {
      const token = parseCookies(req.headers.cookie)[REMEMBER_COOKIE];
      if (token && token.includes('.')) {
        const dotIdx = token.lastIndexOf('.');
        const b64 = token.slice(0, dotIdx);
        const sig = token.slice(dotIdx + 1);
        const expected = crypto.createHmac('sha256', rememberKey).update(b64).digest('base64url');
        const sigBuf = Buffer.from(sig, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
          try {
            const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
            const revokedRow = db.prepare("SELECT value FROM settings WHERE key = 'admin_logout_revoked_at'").get();
            const isRevoked = revokedRow && Number(payload.iat) <= Number(revokedRow.value);
            if (!isRevoked && payload.u && payload.pt) {
              const adminRow = db.prepare('SELECT * FROM admins WHERE LOWER(username) = LOWER(?)').get(String(payload.u));
              if (adminRow && payload.pt === computeAdminPwTag(adminRow)) {
                req.session.admin = { id: adminRow.id, username: adminRow.username };
                if (!req.session.csrfToken) {
                  req.session.csrfToken = computeAdminCsrf(b64);
                }
              }
            }
          } catch {}
        }
      }
    }
    next();
  });

  const makeLimiter = (cfg) => disableRateLimit ? (req, res, next) => next() : rateLimit(cfg);

  app.use('/api/admin/login', makeLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false
  }));

  const uploadDir = path.join(publicDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const allowedImages = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif'
  };

  const imageUpload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, uploadDir),
      filename: (req, file, cb) => {
        cb(null, crypto.randomBytes(16).toString('hex') + allowedImages[file.mimetype]);
      }
    }),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      if (!allowedImages[file.mimetype]) {
        return cb(new Error('Only JPG, PNG, WEBP and GIF images are allowed.'));
      }
      cb(null, true);
    }
  });

  // Clean legal & trust page routes (Section 9 & 13)
  const legalPages = {
    '/about': 'about.html',
    '/contact': 'contact.html',
    '/privacy-policy': 'privacy-policy.html',
    '/terms': 'terms.html',
    '/cancellation-policy': 'cancellation-policy.html',
    '/refund-policy': 'refund-policy.html',
    '/fare-policy': 'fare-policy.html'
  };
  Object.entries(legalPages).forEach(([route, file]) => {
    app.get(route, (req, res) => {
      res.sendFile(path.join(publicDir, file));
    });
  });

  // Prevent indexing of admin page via HTTP header as well
  app.use('/admin.html', (req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  // Serve Service Worker with no-cache headers for instant background push updates
  app.get('/sw.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.sendFile(path.join(publicDir, 'sw.js'));
  });

  app.use(express.static(publicDir, {
    maxAge: isProduction ? '1d' : 0,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html') || filePath.endsWith('.css') || filePath.endsWith('.js')) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
      if (filePath.endsWith('sitemap.xml')) {
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      } else if (filePath.endsWith('robots.txt')) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      } else if (filePath.endsWith('admin.html')) {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      }
    }
  }));

  // Auth & CSRF middleware
  const requireAdmin = (req, res, next) => {
    if (req.session && req.session.admin) return next();
    return res.status(401).json({ error: 'Please sign in as admin.' });
  };

  const requireCsrf = (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const expected = req.session?.csrfToken;
    const provided = req.headers['x-csrf-token'];
    if (!expected || !provided || typeof provided !== 'string') {
      return res.status(403).json({ error: 'Missing security token (CSRF). Please refresh and try again.' });
    }
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ error: 'Invalid security token (CSRF). Please refresh and try again.' });
    }
    return next();
  };

  // ====================================================
  // PUBLIC APIs
  // ====================================================
  app.get('/api/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      return res.json({ ok: true, status: 'healthy', timestamp: new Date().toISOString() });
    } catch {
      return res.status(503).json({ ok: false, status: 'database_unavailable' });
    }
  });

  app.get('/api/public-data', (req, res) => {
    const cars = db.prepare(`
      SELECT id, name, category, description, image_url,
             COALESCE(seating_capacity, 4) AS seating_capacity,
             COALESCE(luggage_capacity, '2 Large Bags') AS luggage_capacity,
             COALESCE(ac_details, 'Full AC') AS ac_details,
             starting_fare,
             COALESCE(display_order, 0) AS display_order
      FROM cars
      WHERE active = 1
      ORDER BY display_order ASC, id DESC
    `).all();

    const payments = db.prepare(`
      SELECT id, name, details
      FROM payments
      WHERE active = 1
      ORDER BY id
    `).all();

    // Strict allowlist for public settings — NEVER leak private keys or internal config
    const settingsRows = db.prepare("SELECT key, value FROM settings WHERE key IN ('announcement')").all();
    const settings = Object.fromEntries(settingsRows.map(item => [item.key, item.value]));

    const reviewSummary = getReviewSummary();
    const reviews = db.prepare(`
      SELECT id, name, rating, route, message, created_at
      FROM reviews
      WHERE approved = 1
      ORDER BY id DESC
      LIMIT 60
    `).all();

    const support = getSupportInfo();
    const farePrices = readFarePrices();

    res.json({
      cars,
      payments,
      settings,
      reviewSummary,
      reviews,
      phones: [support.primaryPhone, support.secondaryPhone].filter(Boolean),
      support,
      farePrices,
      tripTypes: TRIP_TYPES,
      vehicleLimits: VEHICLE_LIMITS,
      farePolicySummary: getFarePolicySummary()
    });
  });

  // Single-source-of-truth live fare estimate endpoint (+ per-vehicle fleetEstimates for Step 2)
  app.post('/api/fare-estimate', (req, res) => {
    const pickup = clean(req.body?.pickup, 180);
    const dropoff = clean(req.body?.dropoff, 180);
    const tripType = clean(req.body?.tripType, 50) || 'One Way';
    const carCategory = clean(req.body?.carCategory, 50) || 'Sedan';
    const returnDate = clean(req.body?.returnDate, 10);
    const farePrices = readFarePrices();

    const estimate = calculateFareEstimate({
      pickup,
      dropoff,
      tripType,
      carCategory,
      farePrices,
      returnDate
    });

    const activeCars = db.prepare(`
      SELECT id, name, category, description, image_url,
             COALESCE(seating_capacity, 4) AS seating_capacity,
             COALESCE(luggage_capacity, '2 Large Bags') AS luggage_capacity,
             COALESCE(ac_details, 'Full AC') AS ac_details,
             starting_fare,
             COALESCE(display_order, 0) AS display_order
      FROM cars
      WHERE active = 1
      ORDER BY display_order ASC, id DESC
    `).all();

    const fleetEstimates = calculateFleetEstimates({
      pickup,
      dropoff,
      tripType,
      cars: activeCars,
      farePrices,
      returnDate
    });

    return res.json({ ...estimate, fleetEstimates });
  });

  // CUSTOMER REVIEWS
  app.post('/api/reviews', makeLimiter({
    windowMs: 10 * 60 * 1000,
    limit: 40,
    standardHeaders: true,
    legacyHeaders: false
  }), async (req, res) => {
    const name = clean(req.body.name, 80);
    const rating = Number(req.body.rating);
    const route = clean(req.body.route, 120);
    const message = clean(req.body.message, 1000);

    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Please enter your name.' });
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Please choose a rating from 1 to 5.' });
    }
    if (!message || message.length < 5) {
      return res.status(400).json({ error: 'Please write at least 5 characters.' });
    }

    const now = new Date().toISOString();
    const info = db.prepare(`
      INSERT INTO reviews (name, rating, route, message, approved, created_at)
      VALUES (?, ?, ?, ?, 1, ?)
    `).run(name, rating, route || null, message, now);

    const newReview = {
      id: info.lastInsertRowid,
      name,
      rating,
      route: route || null,
      message,
      approved: 1,
      created_at: now
    };

    persistReviewToFile(newReview);
    const reviewSummary = getReviewSummary();

    res.status(201).json({
      message: `Thank you! Your ${rating}★ review and rating have been added.`,
      review: newReview,
      reviewSummary
    });
  });

  // Concurrency guard to block simultaneous double-clicks
  const bookingSubmitLocks = new Set();

  // CUSTOMER BOOKING — saves to DB first, then queues durable independent notifications
  app.post('/api/bookings', makeLimiter({
    windowMs: 10 * 60 * 1000,
    limit: 12,
    standardHeaders: true,
    legacyHeaders: false
  }), async (req, res) => {
    const b = {
      name: clean(req.body.name, 100),
      phone: clean(req.body.phone, 25),
      email: clean(req.body.email, 160),
      tripType: clean(req.body.tripType, 50),
      carCategory: clean(req.body.carCategory, 50),
      selectedCarId: req.body.selectedCarId ? Number(req.body.selectedCarId) : null,
      selectedCarName: clean(req.body.selectedCarName, 120),
      pickup: clean(req.body.pickup, 180),
      dropoff: clean(req.body.dropoff, 180),
      pickupDate: clean(req.body.pickupDate, 10),
      returnDate: clean(req.body.returnDate, 10),
      pickupTime: clean(req.body.pickupTime, 5),
      passengerCount: req.body.passengerCount === undefined || req.body.passengerCount === ''
        ? 1
        : Number(req.body.passengerCount),
      preferredContactMethod: clean(req.body.preferredContactMethod || req.body.preferredContact || 'WhatsApp', 30),
      whatsappOptIn: Boolean(req.body.whatsappOptIn === true || req.body.whatsappOptIn === 'true' || req.body.whatsappOptIn === 'on' || req.body.whatsappOptIn === 1 || req.body.whatsappOptIn === '1'),
      notes: clean(req.body.notes, 1200),
      paymentMethod: clean(req.body.paymentMethod, 80)
    };

    if (
      !b.name || b.name.length < 2 || !b.tripType ||
      !b.carCategory || !b.pickup || !b.pickupDate || !b.pickupTime
    ) {
      return res.status(400).json({
        error: 'Please complete all required fields.'
      });
    }

    if (!b.dropoff) {
      if (b.tripType.toLowerCase().includes('local')) {
        b.dropoff = `${b.pickup} Local Rental`;
      } else {
        return res.status(400).json({
          error: 'Please enter a drop location.'
        });
      }
    }

    if (!b.paymentMethod) {
      try {
        const firstPay = db.prepare('SELECT name FROM payments WHERE active = 1 ORDER BY id ASC LIMIT 1').get();
        if (firstPay?.name) b.paymentMethod = firstPay.name;
      } catch {}
    }

    if (!b.paymentMethod) {
      return res.status(400).json({
        error: 'Please choose a payment option.'
      });
    }

    if (!isValidBookingPhone(b.phone)) {
      return res.status(400).json({
        error: 'Please enter a valid 10-digit Indian mobile number or international number with country code (e.g. +91 98765 43210).'
      });
    }

    if (!isValidEmail(b.email)) {
      return res.status(400).json({
        error: 'Please enter a valid email address or leave it blank.'
      });
    }

    if (b.returnDate) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.returnDate) || b.returnDate < b.pickupDate) {
        return res.status(400).json({
          error: 'Return date must be on or after the journey date.'
        });
      }
    }

    const isRoundTrip = b.tripType.toLowerCase().includes('round');
    if (isRoundTrip && b.returnDate && b.returnDate < b.pickupDate) {
      return res.status(400).json({
        error: 'Return date cannot be earlier than the pickup date.'
      });
    }

    // Look up selected car seating limit if selectedCarId supplied
    let chosenCar = null;
    if (b.selectedCarId && Number.isSafeInteger(b.selectedCarId)) {
      try {
        chosenCar = db.prepare('SELECT id, name, category, COALESCE(seating_capacity, 4) AS seating_capacity FROM cars WHERE id = ?').get(b.selectedCarId);
      } catch {}
    }
    const effectiveCarName = chosenCar?.name || b.selectedCarName || '';
    const maxPax = chosenCar ? Number(chosenCar.seating_capacity || 4) : getPassengerLimit(b.carCategory);
    if (!Number.isInteger(b.passengerCount) || b.passengerCount < 1 || b.passengerCount > maxPax) {
      return res.status(400).json({
        error: `Passenger count for ${effectiveCarName || b.carCategory} must be between 1 and ${maxPax}.`
      });
    }

    if (!['WhatsApp', 'Phone Call', 'Email'].includes(b.preferredContactMethod)) {
      b.preferredContactMethod = 'WhatsApp';
    }

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(b.pickupDate) ||
      !/^\d{2}:\d{2}$/.test(b.pickupTime)
    ) {
      return res.status(400).json({
        error: 'Please choose a valid pickup date and time.'
      });
    }

    const pickupDateTime = new Date(`${b.pickupDate}T${b.pickupTime}:00+05:30`);
    const nowGrace = new Date(Date.now() - 15 * 60 * 1000);
    if (Number.isNaN(pickupDateTime.getTime()) || pickupDateTime < nowGrace) {
      return res.status(400).json({
        error: 'Pickup date and time cannot be in the past. Please choose a future time.'
      });
    }

    let method;
    try {
      method = db.prepare('SELECT name FROM payments WHERE active = 1 AND name = ?').get(b.paymentMethod);
    } catch (err) {
      console.error('Database error checking payment method:', err.message);
      return res.status(500).json({ error: 'Unable to save booking right now. Please try again or call us directly.' });
    }

    if (!method) {
      return res.status(400).json({
        error: 'That payment option is no longer available. Refresh and try again.'
      });
    }

    const standardPhone = canonicalPhone(b.phone);
    const normalized = b.phone.replace(/[\s()-]/g, '');
    const last10 = b.phone.replace(/\D/g, '').slice(-10);
    const support = getSupportInfo();

    // In-flight concurrency lock per user/phone/trip
    const lockKey = `${last10}_${b.pickupDate}_${b.pickup.toLowerCase()}_${b.dropoff.toLowerCase()}`;
    if (bookingSubmitLocks.has(lockKey)) {
      return res.status(429).json({
        error: 'Your booking request is currently being processed. Please wait a moment.'
      });
    }
    bookingSubmitLocks.add(lockKey);
    const releaseLock = () => bookingSubmitLocks.delete(lockKey);

    try {
      // 1. Rapid multi-click anti-spam protection (60 seconds)
      const rapidBooking = db.prepare(`
        SELECT b.reference, b.created_at, b.status, b.estimated_fare, b.fare_breakdown_json, b.user_id
        FROM bookings b
        JOIN users u ON u.id = b.user_id
        WHERE (u.phone = ? OR u.phone LIKE ? OR u.phone = ?)
          AND (strftime('%s', 'now') - strftime('%s', b.created_at)) < 60
        ORDER BY b.id DESC LIMIT 1
      `).get(standardPhone, `%${last10}`, normalized);

      if (rapidBooking) {
        let fb = null;
        try { fb = rapidBooking.fare_breakdown_json ? JSON.parse(rapidBooking.fare_breakdown_json) : null; } catch {}
        return res.status(200).json({
          message: 'Your booking request has already been received and is pending confirmation from NorthRide Cabs.',
          reference: rapidBooking.reference,
          userId: rapidBooking.user_id,
          status: rapidBooking.status || 'Pending',
          estimatedFare: rapidBooking.estimated_fare,
          fareBreakdown: fb,
          support,
          isDuplicate: true,
          notice: 'Duplicate click prevented — your booking is already registered.'
        });
      }

      // 2. Same trip deduplication (Pending or within 30 minutes)
      const normPickup = b.pickup.toLowerCase();
      const normDropoff = b.dropoff.toLowerCase();
      const duplicateTrip = db.prepare(`
        SELECT b.reference, b.created_at, b.status, b.estimated_fare, b.fare_breakdown_json, b.user_id
        FROM bookings b
        JOIN users u ON u.id = b.user_id
        WHERE (u.phone = ? OR u.phone LIKE ? OR u.phone = ?)
          AND LOWER(TRIM(b.pickup)) = ?
          AND LOWER(TRIM(b.dropoff)) = ?
          AND b.pickup_date = ?
          AND (
            b.status = 'Pending'
            OR (strftime('%s', 'now') - strftime('%s', b.created_at)) < 1800
          )
        ORDER BY b.id DESC LIMIT 1
      `).get(standardPhone, `%${last10}`, normalized, normPickup, normDropoff, b.pickupDate);

      if (duplicateTrip) {
        let fb = null;
        try { fb = duplicateTrip.fare_breakdown_json ? JSON.parse(duplicateTrip.fare_breakdown_json) : null; } catch {}
        return res.status(200).json({
          message: `You already have an active booking request (${duplicateTrip.reference}) from ${b.pickup} to ${b.dropoff}. It is pending confirmation from NorthRide Cabs.`,
          reference: duplicateTrip.reference,
          userId: duplicateTrip.user_id,
          status: duplicateTrip.status || 'Pending',
          estimatedFare: duplicateTrip.estimated_fare,
          fareBreakdown: fb,
          support,
          isDuplicate: true,
          notice: 'Active ride request already exists for this trip.'
        });
      }

      // Single-source-of-truth fare calculation snapshot
      const fareEstimate = calculateFareEstimate({
        pickup: b.pickup,
        dropoff: b.dropoff,
        tripType: b.tripType,
        carCategory: b.carCategory,
        farePrices: readFarePrices(),
        returnDate: b.returnDate
      });

      const now = new Date().toISOString();
      const reference = 'NRC-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
      const normalizedE164 = whatsappProvider.formatE164(b.phone) || standardPhone || normalized;

      // Persist user, booking, and initial status history atomically BEFORE attempting notifications
      const saveTx = db.transaction(() => {
        let user = db.prepare(`
          SELECT id, name, phone FROM users
          WHERE phone = ? OR phone LIKE ? OR phone = ?
        `).get(normalizedE164, `%${last10}`, normalized);

        if (!user) {
          user = { id: 'NR-' + crypto.randomBytes(4).toString('hex').toUpperCase() };
          db.prepare('INSERT INTO users(id, name, phone, created_at) VALUES(?, ?, ?, ?)').run(
            user.id, b.name, normalizedE164, now
          );
        } else {
          db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(
            b.name, normalizedE164, user.id
          );
        }

        const insertInfo = db.prepare(`
          INSERT INTO bookings(
            reference, user_id, trip_type, car_category,
            pickup, dropoff, pickup_date, return_date, pickup_time,
            notes, payment_method, status, created_at, updated_at,
            customer_email, passenger_count, whatsapp_opt_in, whatsapp_opt_in_at,
            selected_car_id, selected_car_name, preferred_contact,
            estimated_fare, estimated_distance_km, fare_breakdown_json
          )
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          reference, user.id, b.tripType, b.carCategory,
          b.pickup, b.dropoff, b.pickupDate, b.returnDate || null, b.pickupTime,
          b.notes, b.paymentMethod, now, now,
          b.email || null, b.passengerCount, b.whatsappOptIn ? 1 : 0, b.whatsappOptIn ? now : null,
          chosenCar?.id || null, effectiveCarName || null, b.preferredContactMethod,
          fareEstimate.estimatedFare, fareEstimate.estimatedDistanceKm,
          JSON.stringify(fareEstimate)
        );

        const bookingId = Number(insertInfo.lastInsertRowid);
        recordStatusHistory({
          bookingId,
          bookingReference: reference,
          fromStatus: null,
          toStatus: 'Pending',
          changedBy: 'customer',
          reason: 'Booking request submitted online'
        });

        return {
          bookingId,
          userId: user.id,
          bookingRecord: {
            id: bookingId,
            reference,
            user_id: user.id,
            name: b.name,
            phone: normalizedE164,
            customer_email: b.email || null,
            trip_type: b.tripType,
            car_category: b.carCategory,
            selected_car_id: chosenCar?.id || null,
            selected_car_name: effectiveCarName || null,
            pickup: b.pickup,
            dropoff: b.dropoff,
            pickup_date: b.pickupDate,
            return_date: b.returnDate || null,
            pickup_time: b.pickupTime,
            passenger_count: b.passengerCount,
            preferred_contact: b.preferredContactMethod,
            whatsapp_opt_in: b.whatsappOptIn ? 1 : 0,
            estimated_fare: fareEstimate.estimatedFare,
            estimated_distance_km: fareEstimate.estimatedDistanceKm,
            notes: b.notes,
            payment_method: b.paymentMethod,
            status: 'Pending',
            created_at: now
          }
        };
      });

      const saved = saveTx();

      // Enqueue durable notification outbox jobs independently (never fails booking creation)
      try {
        notificationEngine.enqueueBookingCreatedNotifications(saved.bookingRecord, fareEstimate, publicBaseUrl);
        if (!options.disableAutoDispatch) {
          setImmediate(() => {
            notificationEngine.processPendingJobs().catch(err => {
              console.warn('Async notification dispatch warning:', err.message);
            });
          });
        }
      } catch (notifErr) {
        console.error('Failed to enqueue notification jobs (booking is safely saved):', notifErr.message);
      }

      // Send zero-key Web Push lockscreen alert to subscribed owner devices (non-blocking)
      try {
        const pushPayload = {
          title: `🚕 NEW BOOKING — ${saved.bookingRecord.reference}`,
          body: `${saved.bookingRecord.name} (${saved.bookingRecord.phone}) • ${saved.bookingRecord.pickup} → ${saved.bookingRecord.dropoff} • ${fareEstimate.displayFare || 'On request'}`,
          tag: `booking-${saved.bookingRecord.reference}`,
          url: '/admin.html'
        };
        if (options.sendWebPushSync) {
          await webPushProvider.sendPushToAll(db, pushPayload);
        } else if (!options.disableAutoDispatch || options.forceWebPushOnBooking) {
          Promise.resolve().then(() => webPushProvider.sendPushToAll(db, pushPayload)).catch(err => {
            console.warn('Web push dispatch warning:', err?.message || err);
          });
        }
      } catch (pushErr) {
        console.warn('Web push trigger warning:', pushErr?.message || pushErr);
      }

      // Return customer-safe response (NEVER expose internal numeric booking.id)
      return res.status(201).json({
        message: 'Your booking request has been received successfully. Your booking is pending confirmation from NorthRide Cabs. We will contact you shortly.',
        reference: saved.bookingRecord.reference,
        userId: saved.userId,
        status: 'Pending',
        estimatedFare: fareEstimate.estimatedFare,
        displayFare: fareEstimate.displayFare,
        fareBreakdown: fareEstimate,
        support
      });
    } catch (err) {
      console.error('Booking submission error:', err.message);
      return res.status(500).json({ error: 'Server error saving your booking request. Please try again or call our support number.' });
    } finally {
      releaseLock();
    }
  });

  // ====================================================
  // WEBHOOK ENDPOINTS (Signature-verified, replay-safe)
  // ====================================================
  app.get('/api/webhooks/whatsapp', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const expectedToken = (process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();

    if (!expectedToken) {
      return res.status(503).send('Webhook verify token not configured');
    }
    if (mode === 'subscribe' && token === expectedToken) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.status(403).send('Forbidden');
  });

  app.post('/api/webhooks/whatsapp', (req, res) => {
    const verification = whatsappProvider.verifyWhatsAppWebhookSignature(
      req.rawBody || Buffer.from(JSON.stringify(req.body || {})),
      req.headers['x-hub-signature-256']
    );
    if (!verification.ok) {
      const code = verification.code === 'SECRET_MISSING' ? 503 : 401;
      return res.status(code).json({ error: verification.reason });
    }

    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
    const results = [];
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const statuses = Array.isArray(change?.value?.statuses) ? change.value.statuses : [];
        for (const st of statuses) {
          const eventKey = `${st.id}:${st.status}:${st.timestamp || ''}`;
          const firstErr = Array.isArray(st.errors) && st.errors[0] ? st.errors[0] : null;
          results.push(notificationEngine.handleWhatsAppWebhookStatus({
            eventKey,
            messageId: st.id,
            status: st.status,
            timestamp: st.timestamp,
            errorCode: firstErr?.code,
            errorTitle: firstErr?.title || firstErr?.message
          }));
        }
      }
    }

    return res.status(200).json({ ok: true, processed: results.length });
  });

  app.post('/api/webhooks/resend', (req, res) => {
    const verification = emailProvider.verifyResendWebhookSignature(
      req.rawBody || Buffer.from(JSON.stringify(req.body || {})),
      req.headers
    );
    if (!verification.ok) {
      const code = verification.code === 'SECRET_MISSING' ? 503 : 401;
      return res.status(code).json({ error: verification.reason });
    }

    const eventType = req.body?.type;
    const data = req.body?.data || {};
    const messageId = data.email_id || data.id;
    const eventKey = verification.eventId || `${messageId}:${eventType}:${req.body?.created_at || ''}`;
    const errorDetail = data.bounce?.message || data.failed?.reason || null;

    const outcome = notificationEngine.handleResendWebhookEvent({
      eventKey,
      messageId,
      eventType,
      timestamp: req.body?.created_at,
      errorDetail
    });

    return res.status(200).json({ ok: true, outcome });
  });

  // ====================================================
  // ADMIN AUTHENTICATION
  // ====================================================
  app.post('/api/admin/login', (req, res) => {
    const username = clean(req.body.username, 80).toLowerCase();
    const password = String(req.body.password || '');

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const totalAdmins = db.prepare('SELECT COUNT(*) AS c FROM admins').get().c;
    if (totalAdmins === 0) {
      return res.status(503).json({
        error: 'Admin password is not configured on the server yet. Set ADMIN_PASSWORD in Render Environment Variables and redeploy.'
      });
    }

    const row = db.prepare('SELECT * FROM admins WHERE LOWER(username) = LOWER(?)').get(username);
    const isValidHash = row && row.password_hash && bcrypt.compareSync(password, row.password_hash);

    if (!row || !isValidHash) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }

    req.session.regenerate(error => {
      if (error) {
        return res.status(500).json({ error: 'Could not start secure session.' });
      }
      const csrfToken = issueRememberCookie(req, res, row);
      req.session.admin = { id: row.id, username: row.username };
      req.session.csrfToken = csrfToken;

      req.session.save(saveError => {
        if (saveError) {
          return res.status(500).json({ error: 'Could not save admin session.' });
        }
        return res.json({ username: row.username, csrfToken });
      });
    });
  });

  app.post('/api/admin/logout', requireAdmin, requireCsrf, (req, res) => {
    try {
      db.prepare(`
        INSERT INTO settings (key, value) VALUES ('admin_logout_revoked_at', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(Date.now()));
    } catch {}
    req.session.destroy(error => {
      if (error) {
        return res.status(500).json({ error: 'Logout failed.' });
      }
      const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
      res.clearCookie('northride.sid', {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction && isHttps,
        path: '/'
      });
      res.clearCookie(REMEMBER_COOKIE, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction && isHttps,
        path: '/'
      });
      return res.json({ ok: true });
    });
  });

  app.get('/api/admin/me', (req, res) => {
    if (req.session?.admin) {
      if (!req.session.csrfToken) {
        req.session.csrfToken = crypto.randomBytes(24).toString('hex');
      }
      return res.json({
        loggedIn: true,
        username: req.session.admin.username,
        csrfToken: req.session.csrfToken
      });
    }
    return res.json({ loggedIn: false, username: null, csrfToken: null });
  });

  // ====================================================
  // ADMIN BOOKINGS & LIFECYCLE
  // ====================================================
  app.get('/api/admin/bookings', requireAdmin, (req, res) => {
    const bookings = db.prepare(`
      SELECT b.*,
             COALESCE(u.name, 'Customer') AS name,
             COALESCE(u.phone, 'N/A') AS phone,
             (SELECT COUNT(*) FROM notification_jobs nj WHERE nj.booking_id = b.id AND nj.status IN ('Delivered','Read','Sent','Accepted By Provider')) AS notif_ok,
             (SELECT COUNT(*) FROM notification_jobs nj WHERE nj.booking_id = b.id AND nj.status IN ('Failed','Permanently Failed')) AS notif_failed,
             (SELECT COUNT(*) FROM notification_jobs nj WHERE nj.booking_id = b.id AND nj.status IN ('Queued','Processing','Retry Scheduled')) AS notif_pending
      FROM bookings b
      LEFT JOIN users u ON u.id = b.user_id
      ORDER BY b.id DESC
      LIMIT 500
    `).all();

    res.json(bookings);
  });

  app.get('/api/admin/metrics', requireAdmin, (req, res) => {
    const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const rows = db.prepare(`
      SELECT status, created_at, accepted_at, COALESCE(confirmed_fare, estimated_fare, 0) AS fare_value
      FROM bookings
    `).all();

    const metrics = {
      totalBookings: rows.length,
      newToday: 0,
      pending: 0,
      confirmed: 0,
      completed: 0,
      cancelledOrRejected: 0,
      todayConfirmedRevenue: 0
    };

    for (const r of rows) {
      if (r.status === 'Pending') metrics.pending++;
      else if (r.status === 'Confirmed') metrics.confirmed++;
      else if (r.status === 'Completed') metrics.completed++;
      else if (r.status === 'Cancelled' || r.status === 'Rejected' || r.status === 'No-show') metrics.cancelledOrRejected++;

      try {
        const createdIst = new Date(r.created_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
        if (createdIst === todayIst) metrics.newToday++;
        const revDate = r.accepted_at ? new Date(r.accepted_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : createdIst;
        if ((r.status === 'Confirmed' || r.status === 'Completed') && revDate === todayIst && Number(r.fare_value) > 0) {
          metrics.todayConfirmedRevenue += Number(r.fare_value);
        }
      } catch {}
    }

    return res.json(metrics);
  });

  app.get('/api/admin/bookings/:id/details', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }

    const booking = db.prepare(`
      SELECT b.*, COALESCE(u.name, 'Customer') AS name, COALESCE(u.phone, 'N/A') AS phone
      FROM bookings b
      LEFT JOIN users u ON u.id = b.user_id
      WHERE b.id = ?
    `).get(id);

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    let fareBreakdown = null;
    try { fareBreakdown = booking.fare_breakdown_json ? JSON.parse(booking.fare_breakdown_json) : null; } catch {}

    const statusHistory = db.prepare(`
      SELECT id, from_status, to_status, changed_by, reason, created_at
      FROM booking_status_history
      WHERE booking_id = ?
      ORDER BY id DESC
    `).all(id);

    const notifications = db.prepare(`
      SELECT id, channel, recipient, event_type, status, provider_name, provider_message_id,
             attempt_count, max_attempts, last_attempt_at, next_retry_at,
             last_error_code, last_error_message, created_at, updated_at, delivered_at
      FROM notification_jobs
      WHERE booking_id = ?
      ORDER BY id DESC
    `).all(id).map(j => ({
      ...j,
      recipient_masked: maskRecipient(j.channel, j.recipient),
      recipient: undefined
    }));

    return res.json({ booking, fareBreakdown, statusHistory, notifications });
  });

  app.post('/api/admin/bookings/:id/status', requireAdmin, requireCsrf, async (req, res) => {
    const id = Number(req.params.id);
    const status = clean(req.body.status, 30);
    const reason = clean(req.body.reason, 500);
    const rawConfirmedFare = req.body.confirmed_fare;
    const confirmedFare = (rawConfirmedFare !== undefined && rawConfirmedFare !== null && rawConfirmedFare !== '' && Number.isFinite(Number(rawConfirmedFare)) && Number(rawConfirmedFare) >= 0)
      ? Math.round(Number(rawConfirmedFare))
      : null;

    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    if (!['Pending', 'Confirmed', 'Rejected', 'Cancelled', 'Completed', 'No-show'].includes(status)) {
      return res.status(400).json({ error: 'Invalid booking status.' });
    }

    const booking = db.prepare(`
      SELECT b.*, u.name, u.phone
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      WHERE b.id = ?
    `).get(id);

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    const now = new Date().toISOString();
    const adminUsername = req.session.admin.username;
    const isAccepting = status === 'Confirmed' && booking.status !== 'Confirmed';
    const nextConfirmedFare = status === 'Confirmed'
      ? (confirmedFare !== null ? confirmedFare : booking.confirmed_fare)
      : booking.confirmed_fare;

    db.prepare(`
      UPDATE bookings
      SET status = ?,
          confirmed_fare = ?,
          accepted_at = CASE WHEN ? THEN ? ELSE accepted_at END,
          accepted_by = CASE WHEN ? THEN ? ELSE accepted_by END,
          status_reason = COALESCE(NULLIF(?, ''), status_reason),
          updated_at = ?
      WHERE id = ?
    `).run(status, nextConfirmedFare, isAccepting ? 1 : 0, now, isAccepting ? 1 : 0, adminUsername, reason, now, booking.id);

    recordStatusHistory({
      bookingId: booking.id,
      bookingReference: booking.reference,
      fromStatus: booking.status,
      toStatus: status,
      changedBy: adminUsername,
      reason: reason || (status === 'Confirmed' && nextConfirmedFare != null ? `Confirmed at ₹${nextConfirmedFare.toLocaleString('en-IN')}` : null)
    });

    const updated = {
      ...booking,
      status,
      confirmed_fare: nextConfirmedFare,
      accepted_at: isAccepting ? now : booking.accepted_at,
      accepted_by: isAccepting ? adminUsername : booking.accepted_by
    };
    const queued = notificationEngine.enqueueCustomerStatusNotifications(updated, status, reason, getSupportInfo());

    let autoWhatsAppSent = false;
    if (queued.length > 0 && !options.disableAutoDispatch) {
      try {
        await notificationEngine.processPendingJobs(5);
      } catch (err) {
        console.warn('Customer status dispatch warning:', err.message);
      }
      const waJob = db.prepare(`
        SELECT status FROM notification_jobs
        WHERE booking_id = ? AND event_type = 'customer_booking_confirmed' AND channel = 'whatsapp'
        ORDER BY id DESC LIMIT 1
      `).get(booking.id);
      autoWhatsAppSent = Boolean(waJob && ['Accepted By Provider', 'Sent', 'Delivered', 'Read'].includes(waJob.status));
    }

    const customerWhatsAppUrl = status === 'Confirmed'
      ? buildCustomerWhatsAppConfirmationUrl(updated, getSupportInfo(), reason)
      : '';

    return res.json({
      ok: true,
      status,
      confirmedFare: nextConfirmedFare,
      notificationsQueued: queued.filter(q => q.created).length,
      autoWhatsAppSent,
      customerPhone: updated.phone,
      customerWhatsAppUrl,
      smsConfigured: smsProvider.isConfigured(),
      smsSent: false
    });
  });

  app.post('/api/admin/bookings/:id/notes', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    const notes = clean(req.body.internal_notes, 2000);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const result = db.prepare('UPDATE bookings SET internal_notes = ?, updated_at = ? WHERE id = ?')
      .run(notes, new Date().toISOString(), id);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    return res.json({ ok: true, internal_notes: notes });
  });

  app.delete('/api/admin/bookings/:id', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const booking = db.prepare('SELECT id, status, reference FROM bookings WHERE id = ?').get(id);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
    return res.json({
      ok: true,
      message: `Booking ${booking.reference} deleted successfully.`,
      id: booking.id,
      reference: booking.reference
    });
  });

  app.post('/api/admin/bookings/cleanup-duplicates', requireAdmin, requireCsrf, (req, res) => {
    try {
      const duplicates = db.prepare(`
        SELECT b1.id
        FROM bookings b1
        WHERE EXISTS (
          SELECT 1 FROM bookings b2
          WHERE b2.user_id = b1.user_id
            AND LOWER(TRIM(b2.pickup)) = LOWER(TRIM(b1.pickup))
            AND LOWER(TRIM(b2.dropoff)) = LOWER(TRIM(b1.dropoff))
            AND b2.pickup_date = b1.pickup_date
            AND b2.id < b1.id
            AND ABS(strftime('%s', b1.created_at) - strftime('%s', b2.created_at)) < 600
        )
      `).all();

      const ids = duplicates.map(d => d.id);
      if (ids.length > 0) {
        const placeholders = ids.map(() => '?').join(',');
        db.prepare(`DELETE FROM bookings WHERE id IN (${placeholders})`).run(...ids);
      }
      return res.json({
        ok: true,
        message: `Cleaned up ${ids.length} duplicate/spam booking(s).`,
        cleanedCount: ids.length
      });
    } catch (err) {
      console.error('Cleanup duplicates error:', err.message);
      return res.status(500).json({ error: 'Failed to clean duplicate bookings.' });
    }
  });

  // ====================================================
  // ADMIN NOTIFICATIONS (OUTBOX, SETTINGS, TESTS)
  // ====================================================
  app.get('/api/admin/notifications', requireAdmin, (req, res) => {
    const channel = clean(req.query.channel, 20).toLowerCase();
    const statusFilter = clean(req.query.status, 30);
    const search = clean(req.query.search, 100).toLowerCase();
    const limit = Math.min(500, Math.max(10, Number(req.query.limit) || 200));

    const where = [];
    const params = [];

    if (channel && ['email', 'whatsapp', 'sms'].includes(channel)) {
      where.push('nj.channel = ?');
      params.push(channel);
    }

    if (statusFilter) {
      if (statusFilter === 'Failed') {
        where.push("nj.status IN ('Failed', 'Permanently Failed')");
      } else if (statusFilter === 'Pending') {
        where.push("nj.status IN ('Queued', 'Processing')");
      } else if (statusFilter === 'Delivered') {
        where.push("nj.status IN ('Delivered', 'Read')");
      } else {
        where.push('nj.status = ?');
        params.push(statusFilter);
      }
    }

    if (search) {
      where.push('(LOWER(COALESCE(nj.booking_reference, \'\')) LIKE ? OR LOWER(nj.event_type) LIKE ? OR LOWER(COALESCE(u.name, \'\')) LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const rows = db.prepare(`
      SELECT nj.id, nj.booking_id, nj.booking_reference, nj.channel, nj.recipient,
             nj.event_type, nj.status, nj.provider_name, nj.provider_message_id,
             nj.attempt_count, nj.max_attempts, nj.last_attempt_at, nj.next_retry_at,
             nj.last_error_code, nj.last_error_message, nj.created_at, nj.updated_at, nj.delivered_at,
             u.name AS customer_name
      FROM notification_jobs nj
      LEFT JOIN bookings b ON b.id = nj.booking_id
      LEFT JOIN users u ON u.id = b.user_id
      ${whereClause}
      ORDER BY nj.id DESC
      LIMIT ?
    `).all(...params, limit);

    const jobs = rows.map(r => ({
      ...r,
      recipient_masked: maskRecipient(r.channel, r.recipient),
      recipient: undefined
    }));

    const stats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('Delivered','Read') THEN 1 ELSE 0 END) AS delivered,
        SUM(CASE WHEN status IN ('Accepted By Provider','Sent') THEN 1 ELSE 0 END) AS accepted,
        SUM(CASE WHEN status IN ('Queued','Processing') THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'Retry Scheduled' THEN 1 ELSE 0 END) AS retryScheduled,
        SUM(CASE WHEN status IN ('Failed','Permanently Failed') THEN 1 ELSE 0 END) AS failed
      FROM notification_jobs
    `).get();

    return res.json({ jobs, stats });
  });

  app.post('/api/admin/notifications/:id/retry', requireAdmin, requireCsrf, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid notification job ID.' });
    }
    const result = await notificationEngine.retryJob(id, req.session.admin.username);
    if (result.notFound) return res.status(404).json({ error: result.error });
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.json(result);
  });

  app.post('/api/admin/notifications/process', requireAdmin, requireCsrf, async (req, res) => {
    const processed = await notificationEngine.processPendingJobs(30);
    return res.json({ ok: true, processedCount: processed.length, processed });
  });

  // MULTI-RECIPIENT NOTIFICATION MANAGEMENT (Email & WhatsApp)
  app.get('/api/admin/notification-recipients', requireAdmin, (req, res) => {
    const settings = getNotificationSettings(db);
    return res.json({
      emailRecipients: settings.emailRecipients,
      whatsappRecipients: settings.whatsappRecipients,
      preferences: {
        newBookingEmail: settings.newBookingEmail,
        newBookingWhatsApp: settings.newBookingWhatsApp,
        confirmedRideEmail: settings.confirmedRideEmail,
        confirmedRideWhatsApp: settings.confirmedRideWhatsApp,
        rejectedBookingEmail: settings.rejectedBookingEmail,
        rejectedBookingWhatsApp: settings.rejectedBookingWhatsApp,
        cancelledBookingEmail: settings.cancelledBookingEmail,
        failedNotificationAlert: settings.failedNotificationAlert
      },
      providers: {
        email: emailProvider.getEmailConfigStatus(settings),
        whatsapp: whatsappProvider.getWhatsAppConfigStatus(settings),
        sms: { configured: smsProvider.isConfigured() }
      }
    });
  });

  app.post('/api/admin/notification-recipients', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.body.id) || 0;
    const channel = clean(req.body.channel, 20).toLowerCase();
    const rawAddress = clean(req.body.address, 160);
    const label = clean(req.body.label, 80);
    const enabled = req.body.enabled === false || req.body.enabled === 0 ? 0 : 1;
    const isPrimary = req.body.is_primary === true || req.body.is_primary === 1 ? 1 : 0;
    const events = Array.isArray(req.body.events) && req.body.events.length
      ? req.body.events.map(e => clean(e, 40)).filter(Boolean)
      : ['new_booking', 'failed_alert'];

    if (!['email', 'whatsapp'].includes(channel)) {
      return res.status(400).json({ error: 'Channel must be email or whatsapp.' });
    }

    let address = rawAddress;
    if (channel === 'email') {
      if (!address || !isValidEmail(address)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      address = address.toLowerCase();
    } else {
      if (!isValidBookingPhone(rawAddress)) {
        return res.status(400).json({ error: 'Please enter a valid WhatsApp number with country code (e.g. +919876543210).' });
      }
      address = whatsappProvider.formatE164(rawAddress);
    }

    const now = new Date().toISOString();
    try {
      const saveRecipientTx = db.transaction(() => {
        if (isPrimary) {
          db.prepare('UPDATE notification_recipients SET is_primary = 0 WHERE channel = ?').run(channel);
        }
        if (id) {
          const existing = db.prepare('SELECT id FROM notification_recipients WHERE id = ?').get(id);
          if (!existing) return null;
          db.prepare(`
            UPDATE notification_recipients
            SET channel = ?, address = ?, label = ?, enabled = ?, is_primary = ?, events_json = ?, updated_at = ?
            WHERE id = ?
          `).run(channel, address, label, enabled, isPrimary, JSON.stringify(events), now, id);
          return id;
        }
        const info = db.prepare(`
          INSERT INTO notification_recipients (channel, address, label, enabled, is_primary, events_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(channel, address, label, enabled, isPrimary, JSON.stringify(events), now, now);
        return Number(info.lastInsertRowid);
      });

      const savedId = saveRecipientTx();
      if (!savedId) return res.status(404).json({ error: 'Recipient not found.' });
      const row = db.prepare('SELECT * FROM notification_recipients WHERE id = ?').get(savedId);
      return res.status(id ? 200 : 201).json({ ok: true, recipient: parseRecipientRow(row) });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'That recipient is already added for this channel.' });
      }
      console.error('Recipient save error:', err.message);
      return res.status(500).json({ error: 'Failed to save recipient.' });
    }
  });

  app.post('/api/admin/notification-recipients/:id/toggle', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid recipient ID.' });
    const existing = db.prepare('SELECT * FROM notification_recipients WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Recipient not found.' });

    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      if (req.body.setPrimary === true) {
        db.prepare('UPDATE notification_recipients SET is_primary = 0 WHERE channel = ?').run(existing.channel);
        db.prepare('UPDATE notification_recipients SET is_primary = 1, enabled = 1, updated_at = ? WHERE id = ?').run(now, id);
      } else {
        const nextEnabled = req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : (existing.enabled ? 0 : 1);
        db.prepare('UPDATE notification_recipients SET enabled = ?, updated_at = ? WHERE id = ?').run(nextEnabled, now, id);
      }
    });
    tx();
    const updated = db.prepare('SELECT * FROM notification_recipients WHERE id = ?').get(id);
    return res.json({ ok: true, recipient: parseRecipientRow(updated) });
  });

  app.delete('/api/admin/notification-recipients/:id', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid recipient ID.' });
    const result = db.prepare('DELETE FROM notification_recipients WHERE id = ?').run(id);
    if (result.changes === 0) return res.status(404).json({ error: 'Recipient not found.' });
    return res.json({ ok: true });
  });

  app.post('/api/admin/notification-recipients/:id/test', requireAdmin, requireCsrf, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid recipient ID.' });
    const recipient = db.prepare('SELECT * FROM notification_recipients WHERE id = ?').get(id);
    if (!recipient) return res.status(404).json({ error: 'Recipient not found.' });

    if (recipient.channel === 'email') {
      const content = emailProvider.buildTestEmail(recipient.address, publicBaseUrl);
      const enq = notificationEngine.enqueueJob({
        idempotencyKey: `admin_test_email:${recipient.id}:${Date.now()}:${crypto.randomBytes(2).toString('hex')}`,
        channel: 'email',
        recipient: recipient.address,
        eventType: 'admin_test_email',
        payload: content,
        maxAttempts: 1
      });
      const retryRes = await notificationEngine.retryJob(enq.jobId, req.session.admin.username);
      const ok = retryRes.outcome?.status === 'Accepted By Provider';
      return res.status(ok ? 200 : 502).json({
        ok,
        status: retryRes.outcome?.status,
        providerMessageId: retryRes.outcome?.messageId || null,
        errorCode: retryRes.outcome?.errorCode || null,
        errorMessage: retryRes.outcome?.errorMessage || null
      });
    }

    const env = whatsappProvider.getWhatsAppEnv();
    const testBooking = {
      reference: 'NRC-TEST-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
      name: 'Test Notification',
      phone: recipient.address,
      pickup: 'Chandigarh Sector 17',
      dropoff: 'Delhi Airport T3',
      trip_type: 'One Way',
      pickup_date: new Date().toISOString().slice(0, 10),
      pickup_time: '10:00',
      car_category: 'Sedan',
      passenger_count: 2,
      estimated_fare: 3199,
      payment_method: 'Cash'
    };
    const enq = notificationEngine.enqueueJob({
      idempotencyKey: `admin_test_whatsapp:${recipient.id}:${Date.now()}:${crypto.randomBytes(2).toString('hex')}`,
      channel: 'whatsapp',
      recipient: recipient.address,
      eventType: 'admin_test_whatsapp',
      payload: {
        templateName: env.templateNewBooking || 'northride_new_booking_v1',
        languageCode: env.templateLanguage || 'en',
        parameters: whatsappProvider.buildNewBookingTemplateParams(testBooking)
      },
      maxAttempts: 1
    });
    const retryRes = await notificationEngine.retryJob(enq.jobId, req.session.admin.username);
    const ok = retryRes.outcome?.status === 'Accepted By Provider';
    return res.status(ok ? 200 : 502).json({
      ok,
      status: retryRes.outcome?.status,
      providerMessageId: retryRes.outcome?.messageId || null,
      errorCode: retryRes.outcome?.errorCode || null,
      errorMessage: retryRes.outcome?.errorMessage || null
    });
  });

  app.get('/api/admin/notification-settings', requireAdmin, (req, res) => {
    const settings = getNotificationSettings(db);
    const emailStatus = emailProvider.getEmailConfigStatus(settings);
    const whatsappStatus = whatsappProvider.getWhatsAppConfigStatus(settings);

    const lastSuccess = (channel) => db.prepare(`
      SELECT updated_at, delivered_at, status FROM notification_jobs
      WHERE channel = ? AND status IN ('Accepted By Provider','Sent','Delivered','Read')
      ORDER BY id DESC LIMIT 1
    `).get(channel) || null;

    const lastError = (channel) => db.prepare(`
      SELECT last_error_code, last_error_message, last_attempt_at FROM notification_jobs
      WHERE channel = ? AND last_error_message IS NOT NULL
      ORDER BY id DESC LIMIT 1
    `).get(channel) || null;

    return res.json({
      settings: {
        adminEmail: settings.adminEmail,
        adminWhatsApp: settings.adminWhatsApp,
        ownerEmailEnabled: settings.ownerEmailEnabled,
        ownerWhatsAppEnabled: settings.ownerWhatsAppEnabled,
        ownerSmsEnabled: settings.ownerSmsEnabled,
        customerEmailEnabled: settings.customerEmailEnabled,
        customerWhatsAppEnabled: settings.customerWhatsAppEnabled,
        customerSmsEnabled: settings.customerSmsEnabled,
        newBookingEmail: settings.newBookingEmail,
        newBookingWhatsApp: settings.newBookingWhatsApp,
        confirmedRideEmail: settings.confirmedRideEmail,
        confirmedRideWhatsApp: settings.confirmedRideWhatsApp,
        rejectedBookingEmail: settings.rejectedBookingEmail,
        rejectedBookingWhatsApp: settings.rejectedBookingWhatsApp,
        cancelledBookingEmail: settings.cancelledBookingEmail,
        failedNotificationAlert: settings.failedNotificationAlert
      },
      envOverrides: {
        adminEmailFromEnv: Boolean(process.env.ADMIN_NOTIFICATION_EMAIL),
        adminWhatsAppFromEnv: Boolean(process.env.WHATSAPP_ADMIN_NUMBER)
      },
      providers: {
        email: { ...emailStatus, lastSuccess: lastSuccess('email'), lastError: lastError('email') },
        whatsapp: { ...whatsappStatus, lastSuccess: lastSuccess('whatsapp'), lastError: lastError('whatsapp') },
        sms: { configured: smsProvider.isConfigured(), lastSuccess: lastSuccess('sms'), lastError: lastError('sms') }
      }
    });
  });

  app.post('/api/admin/notification-settings', requireAdmin, requireCsrf, (req, res) => {
    const prev = getNotificationSettings(db);
    const adminEmail = req.body.adminEmail !== undefined ? clean(req.body.adminEmail, 160) : prev.adminEmail;
    const adminWhatsApp = req.body.adminWhatsApp !== undefined ? clean(req.body.adminWhatsApp, 25) : prev.adminWhatsApp;

    if (adminEmail && !isValidEmail(adminEmail)) {
      return res.status(400).json({ error: 'Please enter a valid notification email address.' });
    }
    if (adminWhatsApp && !isValidBookingPhone(adminWhatsApp)) {
      return res.status(400).json({ error: 'Please enter a valid WhatsApp number in E.164 or 10-digit Indian format.' });
    }

    const formattedWa = adminWhatsApp ? (whatsappProvider.formatE164(adminWhatsApp) || adminWhatsApp) : '';

    const updated = {
      adminEmail,
      adminWhatsApp: formattedWa,
      newBookingEmail: req.body.newBookingEmail !== undefined ? Boolean(req.body.newBookingEmail) : (req.body.ownerEmailEnabled !== false),
      newBookingWhatsApp: req.body.newBookingWhatsApp !== undefined ? Boolean(req.body.newBookingWhatsApp) : (req.body.ownerWhatsAppEnabled !== false),
      confirmedRideEmail: req.body.confirmedRideEmail !== undefined ? Boolean(req.body.confirmedRideEmail) : (req.body.customerEmailEnabled !== false),
      confirmedRideWhatsApp: req.body.confirmedRideWhatsApp !== undefined ? Boolean(req.body.confirmedRideWhatsApp) : (req.body.customerWhatsAppEnabled !== false),
      rejectedBookingEmail: req.body.rejectedBookingEmail !== undefined ? Boolean(req.body.rejectedBookingEmail) : prev.rejectedBookingEmail,
      rejectedBookingWhatsApp: req.body.rejectedBookingWhatsApp !== undefined ? Boolean(req.body.rejectedBookingWhatsApp) : prev.rejectedBookingWhatsApp,
      cancelledBookingEmail: req.body.cancelledBookingEmail !== undefined ? Boolean(req.body.cancelledBookingEmail) : prev.cancelledBookingEmail,
      failedNotificationAlert: req.body.failedNotificationAlert !== undefined ? Boolean(req.body.failedNotificationAlert) : prev.failedNotificationAlert,
      ownerSmsEnabled: Boolean(req.body.ownerSmsEnabled ?? prev.ownerSmsEnabled),
      customerSmsEnabled: Boolean(req.body.customerSmsEnabled ?? prev.customerSmsEnabled)
    };
    updated.ownerEmailEnabled = updated.newBookingEmail;
    updated.ownerWhatsAppEnabled = updated.newBookingWhatsApp;
    updated.customerEmailEnabled = updated.confirmedRideEmail;
    updated.customerWhatsAppEnabled = updated.confirmedRideWhatsApp;

    db.prepare(`
      INSERT INTO settings(key, value) VALUES('notification_settings', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(updated));

    // Keep primary recipients in sync when adminEmail/adminWhatsApp explicitly supplied
    const now = new Date().toISOString();
    if (req.body.adminEmail !== undefined && adminEmail) {
      db.prepare('UPDATE notification_recipients SET is_primary = 0 WHERE channel = \'email\'').run();
      db.prepare(`
        INSERT INTO notification_recipients (channel, address, label, enabled, is_primary, events_json, created_at, updated_at)
        VALUES ('email', ?, 'Primary Owner', 1, 1, '["new_booking","failed_alert"]', ?, ?)
        ON CONFLICT(channel, address) DO UPDATE SET is_primary = 1, enabled = 1, updated_at = excluded.updated_at
      `).run(adminEmail.toLowerCase(), now, now);
    }
    if (req.body.adminWhatsApp !== undefined && formattedWa) {
      db.prepare('UPDATE notification_recipients SET is_primary = 0 WHERE channel = \'whatsapp\'').run();
      db.prepare(`
        INSERT INTO notification_recipients (channel, address, label, enabled, is_primary, events_json, created_at, updated_at)
        VALUES ('whatsapp', ?, 'Primary Owner', 1, 1, '["new_booking","failed_alert"]', ?, ?)
        ON CONFLICT(channel, address) DO UPDATE SET is_primary = 1, enabled = 1, updated_at = excluded.updated_at
      `).run(formattedWa, now, now);
    }

    return res.json({ ok: true, settings: updated });
  });

  app.post('/api/admin/notifications/test-connection', requireAdmin, requireCsrf, async (req, res) => {
    const [email, whatsapp] = await Promise.all([
      emailProvider.testEmailConnection(),
      whatsappProvider.testWhatsAppConnection()
    ]);
    return res.json({ email, whatsapp });
  });

  // WRITE-ONLY EMAIL SENDER CONFIG (Gmail SMTP App Password or Resend API Key)
  app.get('/api/admin/email-config', requireAdmin, (req, res) => {
    const stored = readStoredEmailConfig();
    const env = emailProvider.getEmailEnv(stored);
    return res.json({
      mode: stored.mode || env.provider,
      smtpHost: stored.smtpHost || env.smtpHost || 'smtp.gmail.com',
      smtpPort: Number(stored.smtpPort || env.smtpPort) || 465,
      smtpUserMasked: env.smtpUser ? env.smtpUser.replace(/^(..).*(@.*)$/, '$1***$2') : '',
      hasSmtpPass: Boolean(stored.smtpPass || process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || process.env.EMAIL_PASS),
      hasResendKey: Boolean(stored.resendApiKey || process.env.RESEND_API_KEY || process.env.RESEND_KEY || process.env.EMAIL_API_KEY),
      fromAddress: stored.fromAddress || env.rawFromAddress || '',
      activeProvider: env.provider,
      configured: Boolean(env.hasResend || env.hasSmtp)
    });
  });

  app.post('/api/admin/email-config', requireAdmin, requireCsrf, (req, res) => {
    if (req.body?.clear === true) {
      db.prepare("DELETE FROM settings WHERE key = 'email_provider_config'").run();
      return res.json({ ok: true, cleared: true });
    }
    const prev = readStoredEmailConfig();
    const mode = ['smtp', 'resend'].includes(String(req.body?.mode || '').toLowerCase())
      ? String(req.body.mode).toLowerCase()
      : (prev.mode || 'smtp');
    const smtpHost = clean(req.body?.smtpHost, 120) || prev.smtpHost || 'smtp.gmail.com';
    const smtpPort = Number(req.body?.smtpPort) || prev.smtpPort || 465;
    const smtpUser = req.body?.smtpUser !== undefined ? clean(req.body.smtpUser, 160) : (prev.smtpUser || '');
    const smtpPassInput = req.body?.smtpPass !== undefined ? String(req.body.smtpPass || '').trim().replace(/\s+/g, '') : '';
    const resendKeyInput = req.body?.resendApiKey !== undefined ? String(req.body.resendApiKey || '').trim().replace(/^["']+|["']+$/g, '') : '';
    const fromAddress = req.body?.fromAddress !== undefined ? clean(req.body.fromAddress, 160) : (prev.fromAddress || '');

    if (smtpUser && !isValidEmail(smtpUser)) {
      return res.status(400).json({ error: 'Please enter a valid Gmail/SMTP sender email address.' });
    }
    if (fromAddress && !isValidEmail(fromAddress)) {
      return res.status(400).json({ error: 'Please enter a valid From email address or leave blank.' });
    }

    const next = {
      mode,
      smtpHost,
      smtpPort: (smtpPort === 587 || smtpPort === 465) ? smtpPort : 465,
      smtpUser,
      smtpPass: smtpPassInput || prev.smtpPass || '',
      resendApiKey: resendKeyInput || prev.resendApiKey || '',
      fromAddress
    };

    db.prepare(`
      INSERT INTO settings(key, value) VALUES('email_provider_config', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(next));

    const env = emailProvider.getEmailEnv(next);
    return res.json({
      ok: true,
      mode: next.mode,
      activeProvider: env.provider,
      configured: Boolean(env.hasResend || env.hasSmtp),
      hasSmtpPass: Boolean(next.smtpPass),
      hasResendKey: Boolean(next.resendApiKey),
      smtpUserMasked: env.smtpUser ? env.smtpUser.replace(/^(..).*(@.*)$/, '$1***$2') : ''
    });
  });

  app.post('/api/admin/notifications/test-all-emails', requireAdmin, requireCsrf, async (req, res) => {
    const settings = getNotificationSettings(db);
    const enabledRows = (settings.emailRecipients || []).filter(r => r.enabled).map(r => r.address);
    const targets = enabledRows.length
      ? enabledRows
      : (settings.adminEmail ? [settings.adminEmail] : []);

    if (!targets.length) {
      return res.status(400).json({ error: 'No enabled email recipients found. Add your email address first.' });
    }

    const results = [];
    for (const recipient of targets) {
      const content = emailProvider.buildTestEmail(recipient, publicBaseUrl);
      const enq = notificationEngine.enqueueJob({
        idempotencyKey: `admin_test_all:${recipient.toLowerCase()}:${Date.now()}:${crypto.randomBytes(2).toString('hex')}`,
        channel: 'email',
        recipient,
        eventType: 'admin_test_email',
        payload: content,
        maxAttempts: 1
      });
      const retryRes = await notificationEngine.retryJob(enq.jobId, req.session.admin.username);
      const ok = retryRes.outcome?.status === 'Accepted By Provider';
      results.push({
        address: recipient,
        ok,
        status: retryRes.outcome?.status || 'Failed',
        providerMessageId: retryRes.outcome?.messageId || null,
        errorCode: retryRes.outcome?.errorCode || null,
        errorMessage: retryRes.outcome?.errorMessage || null,
        fallbackDeliveredTo: retryRes.outcome?.fallbackDeliveredTo || null
      });
    }

    const anyOk = results.some(r => r.ok || r.fallbackDeliveredTo);
    const allOk = results.every(r => r.ok);
    return res.status(anyOk ? 200 : 502).json({ ok: allOk, anyOk, results });
  });

  app.post('/api/admin/notifications/test-email', requireAdmin, requireCsrf, async (req, res) => {
    const settings = getNotificationSettings(db);
    const recipient = clean(req.body?.recipient, 160) || settings.adminEmail;
    if (!recipient || !isValidEmail(recipient)) {
      return res.status(400).json({ error: 'Configure a valid Business Notification Email first.' });
    }

    const content = emailProvider.buildTestEmail(recipient, publicBaseUrl);
    const enq = notificationEngine.enqueueJob({
      idempotencyKey: `admin_test_email:${Date.now()}:${crypto.randomBytes(3).toString('hex')}`,
      channel: 'email',
      recipient,
      eventType: 'admin_test_email',
      payload: content,
      maxAttempts: 1
    });
    const retryRes = await notificationEngine.retryJob(enq.jobId, req.session.admin.username);
    const ok = retryRes.outcome?.status === 'Accepted By Provider';
    return res.status(ok ? 200 : 502).json({
      ok,
      status: retryRes.outcome?.status,
      providerMessageId: retryRes.outcome?.messageId || null,
      errorCode: retryRes.outcome?.errorCode || null,
      errorMessage: retryRes.outcome?.errorMessage || null
    });
  });

  app.post('/api/admin/notifications/test-whatsapp', requireAdmin, requireCsrf, async (req, res) => {
    const settings = getNotificationSettings(db);
    const recipient = clean(req.body?.recipient, 25) || settings.adminWhatsApp;
    const formatted = whatsappProvider.formatE164(recipient);
    if (!formatted) {
      return res.status(400).json({ error: 'Configure a valid Admin WhatsApp Number first.' });
    }

    const env = whatsappProvider.getWhatsAppEnv();
    const testBooking = {
      reference: 'NRC-TEST-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
      name: 'Test Notification',
      phone: formatted,
      pickup: 'Chandigarh Sector 17',
      dropoff: 'Delhi Airport T3',
      pickup_date: new Date().toISOString().slice(0, 10),
      pickup_time: '10:00',
      trip_type: 'One Way',
      car_category: 'Sedan',
      passenger_count: 2,
      estimated_fare: 3199,
      payment_method: 'Cash'
    };

    const enq = notificationEngine.enqueueJob({
      idempotencyKey: `admin_test_whatsapp:${Date.now()}:${crypto.randomBytes(3).toString('hex')}`,
      channel: 'whatsapp',
      recipient: formatted,
      eventType: 'admin_test_whatsapp',
      payload: {
        templateName: env.templateNewBooking || 'northride_new_booking_v1',
        languageCode: env.templateLanguage || 'en',
        parameters: whatsappProvider.buildNewBookingTemplateParams(testBooking)
      },
      maxAttempts: 1
    });
    const retryRes = await notificationEngine.retryJob(enq.jobId, req.session.admin.username);
    const ok = retryRes.outcome?.status === 'Accepted By Provider';
    return res.status(ok ? 200 : 502).json({
      ok,
      status: retryRes.outcome?.status,
      providerMessageId: retryRes.outcome?.messageId || null,
      errorCode: retryRes.outcome?.errorCode || null,
      errorMessage: retryRes.outcome?.errorMessage || null
    });
  });

  // ====================================================
  // ADMIN USERS, PASSWORD, FLEET, PAYMENTS, SETTINGS, REVIEWS, FARES
  // ====================================================
  app.get('/api/admin/users', requireAdmin, (req, res) => {
    const users = db.prepare(`
      SELECT u.id, u.name, u.phone, u.created_at, COUNT(b.id) AS rides
      FROM users u
      LEFT JOIN bookings b ON b.user_id = u.id
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `).all();
    res.json(users);
  });

  app.post('/api/admin/password', requireAdmin, requireCsrf, (req, res) => {
    const current = String(req.body.currentPassword || '');
    const next = String(req.body.newPassword || '');
    if (next.length < 12) {
      return res.status(400).json({ error: 'New password must be at least 12 characters.' });
    }
    const row = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(req.session.admin.id);
    if (!row || !bcrypt.compareSync(current, row.password_hash)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    const newHash = bcrypt.hashSync(next, 12);
    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(newHash, req.session.admin.id);
    const updatedRow = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.session.admin.id);
    if (updatedRow) issueRememberCookie(req, res, updatedRow);
    return res.json({ ok: true });
  });

  app.post('/api/admin/upload-image', requireAdmin, requireCsrf, (req, res) => {
    imageUpload.single('image_file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'Please select an image.' });
      return res.json({ image_url: '/uploads/' + req.file.filename });
    });
  });

  app.get('/api/admin/cars', requireAdmin, (req, res) => {
    const cars = db.prepare(`
      SELECT id, name, category, description, image_url, active,
             COALESCE(seating_capacity, 4) AS seating_capacity,
             COALESCE(luggage_capacity, '2 Large Bags') AS luggage_capacity,
             COALESCE(ac_details, 'Full AC') AS ac_details,
             starting_fare,
             COALESCE(display_order, 0) AS display_order
      FROM cars
      ORDER BY display_order ASC, id DESC
    `).all();
    return res.json({ cars });
  });

  app.post('/api/admin/cars', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.body.id) || 0;
    const name = clean(req.body.name, 100);
    const category = clean(req.body.category, 50);
    const description = clean(req.body.description, 240);
    const imageUrl = clean(req.body.image_url, 1000);
    const active = req.body.active === false || req.body.active === 'false' ? 0 : 1;
    const seatingCapacity = Math.min(20, Math.max(1, Number(req.body.seating_capacity) || 4));
    const luggageCapacity = clean(req.body.luggage_capacity, 60) || '2 Large Bags';
    const acDetails = clean(req.body.ac_details, 60) || 'Full AC';
    const startingFareRaw = req.body.starting_fare;
    const startingFare = startingFareRaw === '' || startingFareRaw == null ? null : Math.max(0, Math.round(Number(startingFareRaw) || 0)) || null;
    const displayOrder = Math.max(0, Math.round(Number(req.body.display_order) || 0));

    if (!name || !category || (!/^https:\/\//i.test(imageUrl) && !/^\/uploads\/[a-f0-9]{32}\.(jpg|png|webp|gif)$/i.test(imageUrl))) {
      return res.status(400).json({ error: 'Enter a name, category and HTTPS image URL.' });
    }

    if (id) {
      const result = db.prepare(`
        UPDATE cars
        SET name = ?, category = ?, description = ?, image_url = ?, active = ?,
            seating_capacity = ?, luggage_capacity = ?, ac_details = ?, starting_fare = ?, display_order = ?
        WHERE id = ?
      `).run(name, category, description, imageUrl, active, seatingCapacity, luggageCapacity, acDetails, startingFare, displayOrder, id);
      if (result.changes === 0) return res.status(404).json({ error: 'Car not found.' });
    } else {
      db.prepare(`
        INSERT INTO cars(name, category, description, image_url, active, seating_capacity, luggage_capacity, ac_details, starting_fare, display_order)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(name, category, description, imageUrl, active, seatingCapacity, luggageCapacity, acDetails, startingFare, displayOrder);
    }
    return res.json({ ok: true });
  });

  app.delete('/api/admin/cars/:id', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid car ID.' });
    const result = db.prepare('DELETE FROM cars WHERE id = ?').run(id);
    if (result.changes === 0) return res.status(404).json({ error: 'Car not found.' });
    return res.json({ ok: true });
  });

  app.get('/api/admin/payments', requireAdmin, (req, res) => {
    const payments = db.prepare('SELECT id, name, details, active FROM payments ORDER BY id').all();
    return res.json({ payments });
  });

  app.post('/api/admin/payments', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.body.id) || 0;
    const name = clean(req.body.name, 80);
    const details = clean(req.body.details, 300);
    const active = req.body.active === false ? 0 : 1;
    if (!name) return res.status(400).json({ error: 'Payment method name is required.' });

    if (id) {
      const result = db.prepare('UPDATE payments SET name = ?, details = ?, active = ? WHERE id = ?').run(name, details, active, id);
      if (result.changes === 0) return res.status(404).json({ error: 'Payment method not found.' });
    } else {
      db.prepare('INSERT INTO payments(name, details, active) VALUES(?, ?, ?)').run(name, details, active);
    }
    return res.json({ ok: true });
  });

  app.delete('/api/admin/payments/:id', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid payment ID.' });
    const result = db.prepare('DELETE FROM payments WHERE id = ?').run(id);
    if (result.changes === 0) return res.status(404).json({ error: 'Payment method not found.' });
    return res.json({ ok: true });
  });

  app.post('/api/admin/settings', requireAdmin, requireCsrf, (req, res) => {
    const announcement = clean(req.body.announcement, 300);
    db.prepare(`
      INSERT INTO settings(key, value) VALUES('announcement', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(announcement);
    return res.json({ ok: true });
  });

  app.get('/api/admin/reviews', requireAdmin, (req, res) => {
    const reviews = db.prepare('SELECT * FROM reviews ORDER BY id DESC LIMIT 300').all();
    res.json(reviews);
  });

  app.post('/api/admin/reviews/:id/status', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    const review = db.prepare('SELECT id, approved FROM reviews WHERE id = ?').get(id);
    if (!review) return res.status(404).json({ error: 'Review not found.' });
    const nextStatus = review.approved ? 0 : 1;
    db.prepare('UPDATE reviews SET approved = ? WHERE id = ?').run(nextStatus, id);
    try {
      const list = readReviewsFromFile();
      const target = list.find(r => r.id === id);
      if (target) {
        target.approved = nextStatus;
        writeReviewsToFile(list);
      }
    } catch {}
    return res.json({ ok: true, approved: nextStatus });
  });

  app.delete('/api/admin/reviews/:id', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM reviews WHERE id = ?').run(id);
    try {
      const list = readReviewsFromFile().filter(r => r.id !== id);
      writeReviewsToFile(list);
    } catch {}
    return res.json({ ok: true });
  });

  // ====================================================
  // ZERO-KEY BACKGROUND WEB PUSH ENDPOINTS (Admin Devices)
  // ====================================================
  app.get('/api/admin/push/status', requireAdmin, (req, res) => {
    const keys = webPushProvider.getOrCreateVapidKeys(db);
    const rows = db.prepare('SELECT id, endpoint, label, last_status, last_sent_at, created_at FROM push_subscriptions ORDER BY id DESC').all();
    return res.json({
      publicKey: keys.publicKey,
      subscriptionCount: rows.length,
      subscriptions: rows.map(r => ({
        id: r.id,
        endpointMasked: webPushProvider.maskEndpoint(r.endpoint),
        label: r.label,
        last_status: r.last_status,
        last_sent_at: r.last_sent_at,
        created_at: r.created_at
      }))
    });
  });

  app.post('/api/admin/push/subscribe', requireAdmin, requireCsrf, (req, res) => {
    const sub = req.body?.subscription || {};
    const endpoint = clean(sub.endpoint, 1000);
    const p256dh = clean(sub.keys?.p256dh, 200);
    const auth = clean(sub.keys?.auth, 100);
    const label = clean(req.body?.label, 80) || 'Admin Device';
    const userAgent = clean(req.headers['user-agent'], 200);

    try {
      const parsed = new URL(endpoint);
      if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        return res.status(400).json({ error: 'Push endpoint must use HTTPS.' });
      }
    } catch {
      return res.status(400).json({ error: 'Invalid push subscription endpoint.' });
    }
    if (!p256dh || !auth) {
      return res.status(400).json({ error: 'Missing push encryption keys (p256dh/auth).' });
    }

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, user_agent, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        label = excluded.label,
        user_agent = excluded.user_agent
    `).run(endpoint, p256dh, auth, label, userAgent, now);

    const count = db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get().c;
    return res.status(201).json({ ok: true, subscriptionCount: count });
  });

  app.post('/api/admin/push/unsubscribe', requireAdmin, requireCsrf, (req, res) => {
    const id = Number(req.body?.id) || 0;
    const endpoint = clean(req.body?.endpoint, 1000);
    if (id > 0) {
      db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
    } else if (endpoint) {
      db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
    } else {
      return res.status(400).json({ error: 'Provide id or endpoint to unsubscribe.' });
    }
    const count = db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get().c;
    return res.json({ ok: true, subscriptionCount: count });
  });

  app.post('/api/admin/push/test', requireAdmin, requireCsrf, async (req, res) => {
    const result = await webPushProvider.sendPushToAll(db, {
      title: '🔊 NorthRide Test Alert',
      body: 'Background booking alerts are active on this device!',
      tag: `nr-test-${Date.now()}`,
      url: '/admin.html'
    });
    return res.status(result.sent > 0 ? 200 : 400).json({ ok: result.sent > 0, ...result });
  });

  app.get('/api/admin/fare-prices', requireAdmin, (req, res) => {
    return res.json({ prices: readFarePrices() });
  });

  app.post('/api/admin/fare-prices', requireAdmin, requireCsrf, (req, res) => {
    const input = req.body?.prices;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return res.status(400).json({ error: 'Invalid fare prices.' });
    }
    const prices = {};
    for (const key of FARE_KEYS) {
      const value = input[key];
      if (!Number.isInteger(value) || value < 100 || value > 100000) {
        return res.status(400).json({
          error: `Invalid fare for ${key}. Use a whole number from ₹100 to ₹100000.`
        });
      }
      prices[key] = value;
    }
    db.prepare(`
      INSERT INTO settings(key, value) VALUES('fare_prices', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(prices));
    return res.json({ ok: true, prices });
  });

  // Global error handler — never leak stack traces or internal errors
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON request payload.' });
    }
    console.error('Unhandled server error:', err?.message || err);
    if (res.headersSent) return next(err);
    return res.status(500).json({ error: 'An unexpected error occurred. Please try again.' });
  });

  return { app, db, notificationEngine };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { app, notificationEngine } = createApp();
  notificationEngine.startWorker();

  const server = app.listen(port, () => {
    console.log(`NorthRide Cabs running at http://localhost:${port}`);
  });

  const shutdown = () => {
    notificationEngine.stopWorker();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

function buildCustomerWhatsAppConfirmationUrl(booking, supportInfo = {}, reason = '') {
  const digits = defaultWhatsAppProvider.toWhatsAppDigits(booking.phone);
  if (!digits) return '';
  const fareVal = booking.confirmed_fare != null ? booking.confirmed_fare : booking.estimated_fare;
  const fareText = fareVal != null && Number.isFinite(Number(fareVal))
    ? `₹${Number(fareVal).toLocaleString('en-IN')}`
    : 'To be confirmed by desk';
  const vehicleText = booking.selected_car_name
    ? `${booking.selected_car_name} (${booking.car_category})`
    : (booking.car_category || 'Sedan');
  const retText = booking.return_date ? ` (Return: ${booking.return_date})` : '';
  const noteLine = reason && reason !== 'Ride confirmed by admin' ? `\nNote: ${reason}` : '';
  const supportPhone = supportInfo.primaryPhone || '+91 98723 47745';

  const msg = [
    `Hello ${booking.name || 'Customer'},`,
    'Your taxi ride with *NORTHRIDE CABS* has been *CONFIRMED*! ✅',
    '',
    `*Booking Reference:* ${booking.reference}`,
    `*Pickup:* ${booking.pickup}`,
    `*Drop:* ${booking.dropoff}`,
    `*Date & Time:* ${booking.pickup_date}${retText} at ${booking.pickup_time}`,
    `*Vehicle:* ${vehicleText} (${booking.passenger_count || 1} Pax)`,
    `*Confirmed Fare:* ${fareText}${noteLine}`,
    '',
    'Thank you for choosing NorthRide Cabs!',
    `For assistance, call ${supportPhone}.`
  ].join('\n');

  return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
}

module.exports = {
  createApp,
  isValidIndianMobile,
  isValidBookingPhone,
  isValidEmail,
  canonicalPhone,
  buildCustomerWhatsAppConfirmationUrl
};
