const crypto = require('crypto');

const VAPID_SETTING_KEY = 'vapid_jwk_v2';

function getOrCreateVapidKeys(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(VAPID_SETTING_KEY);
  if (row?.value) {
    try {
      const parsed = JSON.parse(row.value);
      if (parsed.publicKey && parsed.jwk && parsed.jwk.d && parsed.jwk.x && parsed.jwk.y) {
        return parsed;
      }
    } catch {}
  }

  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const xBuf = Buffer.from(jwk.x, 'base64url');
  const yBuf = Buffer.from(jwk.y, 'base64url');
  const publicKey = Buffer.concat([Buffer.from([0x04]), xBuf, yBuf]).toString('base64url');
  const record = { publicKey, jwk };

  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(VAPID_SETTING_KEY, JSON.stringify(record));

  return record;
}

function buildVapidAuthHeader(endpoint, vapidKeys, subject = 'mailto:support@northridecab.in') {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ aud, exp, sub: subject })).toString('base64url');
  const signingInput = `${header}.${payload}`;

  const privateKeyObj = crypto.createPrivateKey({ key: vapidKeys.jwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKeyObj,
    dsaEncoding: 'ieee-p1363'
  });

  const jwt = `${signingInput}.${sig.toString('base64url')}`;
  return `vapid t=${jwt}, k=${vapidKeys.publicKey}`;
}

function encryptRFC8291(payloadString, p256dhBase64Url, authBase64Url) {
  const uaPublic = Buffer.from(String(p256dhBase64Url || ''), 'base64url');
  const authSecret = Buffer.from(String(authBase64Url || ''), 'base64url');

  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid push subscription p256dh public key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid push subscription auth secret');
  }

  const asEcdh = crypto.createECDH('prime256v1');
  asEcdh.generateKeys();
  const asPublic = asEcdh.getPublicKey();
  const ecdhSecret = asEcdh.computeSecret(uaPublic);

  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'ascii'),
    uaPublic,
    asPublic
  ]);

  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const padded = Buffer.concat([Buffer.from(String(payloadString || ''), 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);

  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

function maskEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    const tail = u.pathname.length > 10 ? '…' + u.pathname.slice(-8) : u.pathname;
    return `${u.origin}${tail}`;
  } catch {
    return '***';
  }
}

async function sendPushToAll(db, payloadObj, fetchImpl = global.fetch) {
  const subs = db.prepare('SELECT * FROM push_subscriptions ORDER BY id DESC').all();
  if (!subs.length) {
    return { total: 0, sent: 0, failed: 0, removed: 0 };
  }

  const vapidKeys = getOrCreateVapidKeys(db);
  const payloadStr = JSON.stringify(payloadObj || {});
  const subject = process.env.VAPID_SUBJECT || 'mailto:support@northridecab.in';

  let sent = 0;
  let failed = 0;
  let removed = 0;

  for (const sub of subs) {
    const now = new Date().toISOString();
    try {
      const body = encryptRFC8291(payloadStr, sub.p256dh, sub.auth);
      const authHeader = buildVapidAuthHeader(sub.endpoint, vapidKeys, subject);

      const res = await fetchImpl(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'TTL': '86400',
          'Urgency': 'high',
          'Authorization': authHeader
        },
        body
      });

      if (res.status === 404 || res.status === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
        removed++;
        failed++;
      } else if (res.ok || (res.status >= 200 && res.status < 300)) {
        db.prepare('UPDATE push_subscriptions SET last_status = ?, last_sent_at = ? WHERE id = ?')
          .run('Delivered', now, sub.id);
        sent++;
      } else {
        db.prepare('UPDATE push_subscriptions SET last_status = ?, last_sent_at = ? WHERE id = ?')
          .run(`HTTP_${res.status}`, now, sub.id);
        failed++;
      }
    } catch (err) {
      db.prepare('UPDATE push_subscriptions SET last_status = ?, last_sent_at = ? WHERE id = ?')
        .run('ERROR', now, sub.id);
      failed++;
    }
  }

  return { total: subs.length, sent, failed, removed };
}

module.exports = {
  getOrCreateVapidKeys,
  buildVapidAuthHeader,
  encryptRFC8291,
  maskEndpoint,
  sendPushToAll
};
