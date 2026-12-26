const defaultEmailProvider = require('./emailProvider');
const defaultWhatsAppProvider = require('./whatsappProvider');

const DEFAULT_RETRY_DELAYS_MS = [
  30 * 1000,       // 30s
  2 * 60 * 1000,   // 2m
  10 * 60 * 1000,  // 10m
  30 * 60 * 1000,  // 30m
  2 * 60 * 60 * 1000 // 2h
];

function maskRecipient(channel, recipient) {
  const val = String(recipient || '').trim();
  if (!val) return '';
  if (channel === 'email' && val.includes('@')) {
    const [local, domain] = val.split('@');
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***@${domain}`;
  }
  const digits = val.replace(/\D/g, '');
  if (digits.length >= 6) {
    const last4 = digits.slice(-4);
    const prefix = val.startsWith('+') ? '+91' : '';
    return `${prefix}******${last4}`;
  }
  return '***';
}

function createNotificationEngine({
  db,
  emailProvider = defaultEmailProvider,
  whatsappProvider = defaultWhatsAppProvider,
  smsProvider = null,
  getNotificationSettings,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  publicBaseUrl = process.env.PUBLIC_BASE_URL || 'https://northridecab.in',
  pollIntervalMs = 15000
}) {
  let timer = null;
  let running = false;

  const insertEventStmt = db.prepare(`
    INSERT INTO notification_events (job_id, status, detail, provider_event_id, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  function logEvent(jobId, status, detail, providerEventId = null) {
    insertEventStmt.run(jobId, status, detail ? String(detail).slice(0, 400) : null, providerEventId, new Date().toISOString());
  }

  function recoverStuckJobs() {
    const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const now = new Date().toISOString();
    const stuck = db.prepare(`
      SELECT id FROM notification_jobs
      WHERE status = 'Processing' AND (last_attempt_at IS NULL OR last_attempt_at <= ?)
    `).all(cutoff);

    if (stuck.length > 0) {
      const upd = db.prepare(`
        UPDATE notification_jobs
        SET status = 'Retry Scheduled', next_retry_at = ?, updated_at = ?
        WHERE id = ?
      `);
      for (const row of stuck) {
        upd.run(now, now, row.id);
        logEvent(row.id, 'Retry Scheduled', 'Recovered stuck Processing job after restart');
      }
    }
    return stuck.length;
  }

  function enqueueJob({
    idempotencyKey,
    bookingId = null,
    bookingReference = null,
    channel,
    recipient,
    eventType,
    payload,
    maxAttempts = 5
  }) {
    const now = new Date().toISOString();
    const info = db.prepare(`
      INSERT OR IGNORE INTO notification_jobs (
        idempotency_key, booking_id, booking_reference, channel, recipient,
        event_type, payload_json, status, attempt_count, max_attempts,
        next_retry_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 'Queued', 0, ?, ?, ?, ?)
    `).run(
      idempotencyKey,
      bookingId,
      bookingReference,
      channel,
      String(recipient || ''),
      eventType,
      JSON.stringify(payload || {}),
      maxAttempts,
      now,
      now,
      now
    );

    if (info.changes === 1) {
      const jobId = Number(info.lastInsertRowid);
      logEvent(jobId, 'Queued', `Enqueued ${channel} job for ${eventType}`);
      return { created: true, jobId };
    }

    const existing = db.prepare('SELECT id, status FROM notification_jobs WHERE idempotency_key = ?').get(idempotencyKey);
    return { created: false, jobId: existing?.id || null, status: existing?.status || null };
  }

  function enqueueBookingCreatedNotifications(booking, fareBreakdown, adminUrl) {
    const settings = getNotificationSettings();
    const results = [];
    const base = adminUrl || publicBaseUrl;

    // 1. Owner Email notification
    if (settings.ownerEmailEnabled && settings.adminEmail) {
      const emailContent = emailProvider.buildOwnerNewBookingEmail(booking, fareBreakdown, base);
      results.push(enqueueJob({
        idempotencyKey: `booking:${booking.reference}:owner_new_booking:email`,
        bookingId: booking.id,
        bookingReference: booking.reference,
        channel: 'email',
        recipient: settings.adminEmail,
        eventType: 'owner_new_booking',
        payload: emailContent
      }));
    }

    // 2. Owner WhatsApp notification (Meta Cloud API template)
    if (settings.ownerWhatsAppEnabled && settings.adminWhatsApp) {
      const formattedPhone = whatsappProvider.formatE164(settings.adminWhatsApp) || settings.adminWhatsApp;
      const env = whatsappProvider.getWhatsAppEnv ? whatsappProvider.getWhatsAppEnv() : {};
      const parameters = whatsappProvider.buildNewBookingTemplateParams(booking);
      results.push(enqueueJob({
        idempotencyKey: `booking:${booking.reference}:owner_new_booking:whatsapp`,
        bookingId: booking.id,
        bookingReference: booking.reference,
        channel: 'whatsapp',
        recipient: formattedPhone,
        eventType: 'owner_new_booking',
        payload: {
          templateName: env.templateNewBooking || process.env.WHATSAPP_TEMPLATE_NEW_BOOKING || 'northride_new_booking_v1',
          languageCode: env.templateLanguage || process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
          parameters
        }
      }));
    }

    // 3. Optional Twilio SMS owner alert (legacy backward-compatibility)
    if (settings.ownerSmsEnabled && process.env.ADMIN_ALERT_PHONE && smsProvider) {
      const smsBody = `New NorthRide booking ${booking.reference}\n${booking.name} (${booking.phone})\n${booking.trip_type}: ${booking.pickup} to ${booking.dropoff}\n${booking.pickup_date} ${booking.pickup_time}\nCar: ${booking.car_category}`;
      results.push(enqueueJob({
        idempotencyKey: `booking:${booking.reference}:owner_new_booking:sms`,
        bookingId: booking.id,
        bookingReference: booking.reference,
        channel: 'sms',
        recipient: process.env.ADMIN_ALERT_PHONE,
        eventType: 'owner_new_booking',
        payload: { body: smsBody }
      }));
    }

    return results;
  }

  function enqueueCustomerStatusNotifications(booking, status, reason, supportInfo = {}) {
    if (!['Confirmed', 'Rejected', 'Cancelled'].includes(status)) return [];
    const settings = getNotificationSettings();
    const results = [];
    const eventType = `customer_booking_${status.toLowerCase()}`;

    // Customer Email (only if customer provided email)
    if (settings.customerEmailEnabled && booking.customer_email) {
      const emailContent = emailProvider.buildCustomerStatusEmail(booking, status, reason, supportInfo);
      results.push(enqueueJob({
        idempotencyKey: `booking:${booking.reference}:${eventType}:email`,
        bookingId: booking.id,
        bookingReference: booking.reference,
        channel: 'email',
        recipient: booking.customer_email,
        eventType,
        payload: emailContent
      }));
    }

    // Customer WhatsApp (ONLY if explicit opt-in AND template configured)
    const env = whatsappProvider.getWhatsAppEnv ? whatsappProvider.getWhatsAppEnv() : {};
    const templateName = status === 'Confirmed'
      ? (env.templateCustomerConfirmed || process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED || '')
      : (env.templateCustomerCancelled || process.env.WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED || '');

    if (settings.customerWhatsAppEnabled && Number(booking.whatsapp_opt_in) === 1 && templateName && booking.phone) {
      const formattedPhone = whatsappProvider.formatE164(booking.phone) || booking.phone;
      const fareText = booking.estimated_fare != null ? `₹${Number(booking.estimated_fare).toLocaleString('en-IN')}` : 'On request';
      const parameters = status === 'Confirmed'
        ? [booking.reference, booking.name, booking.pickup, booking.dropoff, booking.pickup_date, booking.pickup_time, booking.car_category, fareText]
        : [booking.reference, booking.name, status, reason || 'Contact support for details'];
      results.push(enqueueJob({
        idempotencyKey: `booking:${booking.reference}:${eventType}:whatsapp`,
        bookingId: booking.id,
        bookingReference: booking.reference,
        channel: 'whatsapp',
        recipient: formattedPhone,
        eventType,
        payload: {
          templateName,
          languageCode: env.templateLanguage || process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
          parameters
        }
      }));
    }

    // Optional SMS (legacy Twilio)
    if (settings.customerSmsEnabled && smsProvider && status === 'Confirmed' && booking.phone) {
      const supportPhone = supportInfo.primaryPhone || process.env.SUPPORT_PHONE_PRIMARY || '+91 98723 47745';
      results.push(enqueueJob({
        idempotencyKey: `booking:${booking.reference}:${eventType}:sms`,
        bookingId: booking.id,
        bookingReference: booking.reference,
        channel: 'sms',
        recipient: booking.phone,
        eventType,
        payload: {
          body: `Your NorthRide Cabs booking ${booking.reference} is CONFIRMED. Pickup: ${booking.pickup}, ${booking.pickup_date} at ${booking.pickup_time}. For help call ${supportPhone}.`
        }
      }));
    }

    return results;
  }

  async function dispatchSingleJob(job) {
    let payload = {};
    try {
      payload = JSON.parse(job.payload_json || '{}');
    } catch {
      payload = {};
    }

    if (job.channel === 'email') {
      return emailProvider.sendEmail({
        to: job.recipient,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        idempotencyKey: job.idempotency_key
      });
    }

    if (job.channel === 'whatsapp') {
      return whatsappProvider.sendTemplateMessage({
        to: job.recipient,
        templateName: payload.templateName,
        languageCode: payload.languageCode,
        parameters: payload.parameters
      });
    }

    if (job.channel === 'sms' && smsProvider) {
      return smsProvider.sendSms(job.recipient, payload.body);
    }

    return {
      ok: false,
      provider: job.channel,
      retryable: false,
      errorCode: 'UNSUPPORTED_CHANNEL',
      errorMessage: `Channel "${job.channel}" is not configured or supported.`
    };
  }

  async function processSingleClaimedJob(job) {
    const now = new Date().toISOString();
    const attemptCount = (job.attempt_count || 0) + 1;

    let result;
    try {
      result = await dispatchSingleJob(job);
    } catch (err) {
      result = {
        ok: false,
        provider: job.channel,
        retryable: true,
        errorCode: 'UNEXPECTED_ERROR',
        errorMessage: String(err?.message || 'Unexpected dispatch error').slice(0, 300)
      };
    }

    if (result && result.ok) {
      db.prepare(`
        UPDATE notification_jobs
        SET status = 'Accepted By Provider',
            provider_name = ?,
            provider_message_id = ?,
            attempt_count = ?,
            last_attempt_at = ?,
            next_retry_at = NULL,
            last_error_code = NULL,
            last_error_message = NULL,
            updated_at = ?
        WHERE id = ?
      `).run(
        result.provider || job.channel,
        result.messageId || null,
        attemptCount,
        now,
        now,
        job.id
      );
      logEvent(job.id, 'Accepted By Provider', `Accepted by ${result.provider || job.channel}`, result.messageId || null);
      return { id: job.id, status: 'Accepted By Provider', messageId: result.messageId || null };
    }

    const retryable = Boolean(result?.retryable);
    const maxAttempts = job.max_attempts || 5;
    const exhausted = attemptCount >= maxAttempts;
    const errCode = result?.errorCode || 'PROVIDER_ERROR';
    const errMsg = String(result?.errorMessage || 'Provider failed to accept message').slice(0, 400);

    if (retryable && !exhausted) {
      const delayIdx = Math.min(attemptCount - 1, retryDelaysMs.length - 1);
      const delay = retryDelaysMs[Math.max(0, delayIdx)];
      const nextRetry = new Date(Date.now() + delay).toISOString();
      db.prepare(`
        UPDATE notification_jobs
        SET status = 'Retry Scheduled',
            provider_name = ?,
            attempt_count = ?,
            last_attempt_at = ?,
            next_retry_at = ?,
            last_error_code = ?,
            last_error_message = ?,
            updated_at = ?
        WHERE id = ?
      `).run(result?.provider || job.channel, attemptCount, now, nextRetry, errCode, errMsg, now, job.id);
      logEvent(job.id, 'Retry Scheduled', `${errCode}: ${errMsg} (next retry in ${Math.round(delay / 1000)}s)`);
      return { id: job.id, status: 'Retry Scheduled', errorCode: errCode, nextRetryAt: nextRetry };
    }

    db.prepare(`
      UPDATE notification_jobs
      SET status = 'Permanently Failed',
          provider_name = ?,
          attempt_count = ?,
          last_attempt_at = ?,
          next_retry_at = NULL,
          last_error_code = ?,
          last_error_message = ?,
          updated_at = ?
      WHERE id = ?
    `).run(result?.provider || job.channel, attemptCount, now, errCode, errMsg, now, job.id);
    logEvent(job.id, 'Permanently Failed', `${errCode}: ${errMsg}`);
    return { id: job.id, status: 'Permanently Failed', errorCode: errCode, errorMessage: errMsg };
  }

  async function processPendingJobs(limit = 20) {
    if (running) return [];
    running = true;
    const processed = [];

    try {
      const now = new Date().toISOString();
      const claimTx = db.transaction(() => {
        const due = db.prepare(`
          SELECT * FROM notification_jobs
          WHERE status IN ('Queued', 'Retry Scheduled')
            AND (next_retry_at IS NULL OR next_retry_at <= ?)
          ORDER BY id ASC
          LIMIT ?
        `).all(now, limit);

        const markProcessing = db.prepare(`
          UPDATE notification_jobs
          SET status = 'Processing', last_attempt_at = ?, updated_at = ?
          WHERE id = ?
        `);
        for (const job of due) {
          markProcessing.run(now, now, job.id);
        }
        return due;
      });

      const jobs = claimTx();
      for (const job of jobs) {
        const outcome = await processSingleClaimedJob(job);
        processed.push(outcome);
      }
    } finally {
      running = false;
    }

    return processed;
  }

  async function retryJob(jobId, adminUsername = 'admin') {
    const id = Number(jobId);
    const job = db.prepare('SELECT * FROM notification_jobs WHERE id = ?').get(id);
    if (!job) {
      return { ok: false, notFound: true, error: 'Notification job not found.' };
    }
    if (['Delivered', 'Read'].includes(job.status)) {
      return { ok: false, error: `Job is already ${job.status}.` };
    }
    if (job.status === 'Processing') {
      return { ok: false, error: 'Job is currently processing.' };
    }

    const now = new Date().toISOString();
    const newMax = Math.max(job.max_attempts || 5, (job.attempt_count || 0) + 2);
    db.prepare(`
      UPDATE notification_jobs
      SET status = 'Queued',
          max_attempts = ?,
          next_retry_at = ?,
          updated_at = ?
      WHERE id = ?
    `).run(newMax, now, now, id);
    logEvent(id, 'Queued', `Manual retry requested by ${adminUsername}`);

    const claimed = db.prepare('SELECT * FROM notification_jobs WHERE id = ?').get(id);
    db.prepare("UPDATE notification_jobs SET status = 'Processing', last_attempt_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
    const outcome = await processSingleClaimedJob(claimed);
    const updatedJob = db.prepare('SELECT * FROM notification_jobs WHERE id = ?').get(id);
    return {
      ok: true,
      outcome,
      job: {
        ...updatedJob,
        recipient_masked: maskRecipient(updatedJob.channel, updatedJob.recipient)
      }
    };
  }

  function recordWebhookEvent(provider, eventKey, eventType, summary) {
    const now = new Date().toISOString();
    const res = db.prepare(`
      INSERT OR IGNORE INTO webhook_events (provider, event_key, event_type, payload_summary, received_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(provider, eventKey, eventType || null, summary ? String(summary).slice(0, 300) : null, now);
    return res.changes === 1;
  }

  function handleWhatsAppWebhookStatus({ eventKey, messageId, status, timestamp, errorCode, errorTitle }) {
    if (!eventKey || !messageId) return { ok: false, reason: 'Missing eventKey or messageId' };

    const isNew = recordWebhookEvent('meta_whatsapp', eventKey, status, `${messageId}:${status}`);
    if (!isNew) {
      return { ok: true, duplicate: true };
    }

    const job = db.prepare(`
      SELECT * FROM notification_jobs
      WHERE channel = 'whatsapp' AND provider_message_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(messageId);

    if (!job) {
      return { ok: true, matched: false };
    }

    const statusMap = {
      sent: 'Sent',
      delivered: 'Delivered',
      read: 'Read',
      failed: 'Failed'
    };
    const nextStatus = statusMap[String(status || '').toLowerCase()];
    if (!nextStatus) return { ok: true, matched: true, ignored: true };

    // Do not downgrade Read -> Delivered -> Sent
    const rank = { Queued: 0, Processing: 1, 'Accepted By Provider': 2, Sent: 3, Delivered: 4, Read: 5, Failed: 4 };
    if (nextStatus !== 'Failed' && (rank[job.status] || 0) >= (rank[nextStatus] || 0)) {
      logEvent(job.id, nextStatus, `Webhook received (${status})`, eventKey);
      return { ok: true, matched: true, status: job.status };
    }

    const now = new Date().toISOString();
    const eventTime = timestamp ? new Date(Number(timestamp) * 1000).toISOString() : now;
    const deliveredAt = (nextStatus === 'Delivered' || nextStatus === 'Read') ? (job.delivered_at || eventTime) : job.delivered_at;

    db.prepare(`
      UPDATE notification_jobs
      SET status = ?,
          delivered_at = ?,
          last_error_code = ?,
          last_error_message = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextStatus,
      deliveredAt,
      nextStatus === 'Failed' ? String(errorCode || 'WHATSAPP_FAILED') : job.last_error_code,
      nextStatus === 'Failed' ? String(errorTitle || 'WhatsApp delivery failed').slice(0, 400) : job.last_error_message,
      now,
      job.id
    );
    logEvent(job.id, nextStatus, nextStatus === 'Failed' ? `${errorCode || 'FAILED'}: ${errorTitle || 'Delivery failed'}` : `Webhook status: ${status}`, eventKey);

    return { ok: true, matched: true, jobId: job.id, status: nextStatus };
  }

  function handleResendWebhookEvent({ eventKey, messageId, eventType, timestamp, errorDetail }) {
    if (!eventKey || !messageId) return { ok: false, reason: 'Missing eventKey or messageId' };

    const isNew = recordWebhookEvent('resend', eventKey, eventType, `${messageId}:${eventType}`);
    if (!isNew) {
      return { ok: true, duplicate: true };
    }

    const job = db.prepare(`
      SELECT * FROM notification_jobs
      WHERE channel = 'email' AND provider_message_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(messageId);

    if (!job) {
      return { ok: true, matched: false };
    }

    const eventMap = {
      'email.sent': 'Sent',
      'email.delivered': 'Delivered',
      'email.delivery_delayed': 'Retry Scheduled',
      'email.bounced': 'Failed',
      'email.complained': 'Failed'
    };
    const nextStatus = eventMap[String(eventType || '').toLowerCase()];
    if (!nextStatus) return { ok: true, matched: true, ignored: true };

    const now = new Date().toISOString();
    const eventTime = timestamp ? new Date(timestamp).toISOString() : now;
    const deliveredAt = nextStatus === 'Delivered' ? (job.delivered_at || eventTime) : job.delivered_at;

    db.prepare(`
      UPDATE notification_jobs
      SET status = ?,
          delivered_at = ?,
          last_error_code = ?,
          last_error_message = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextStatus,
      deliveredAt,
      nextStatus === 'Failed' ? String(eventType) : job.last_error_code,
      nextStatus === 'Failed' || nextStatus === 'Retry Scheduled' ? String(errorDetail || eventType).slice(0, 400) : job.last_error_message,
      now,
      job.id
    );
    logEvent(job.id, nextStatus, `Resend webhook: ${eventType}${errorDetail ? ' — ' + errorDetail : ''}`, eventKey);

    return { ok: true, matched: true, jobId: job.id, status: nextStatus };
  }

  function startWorker() {
    recoverStuckJobs();
    setImmediate(() => {
      processPendingJobs().catch(err => console.warn('Notification worker tick error:', err.message));
    });
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      processPendingJobs().catch(err => console.warn('Notification worker tick error:', err.message));
    }, pollIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stopWorker() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    recoverStuckJobs,
    enqueueJob,
    enqueueBookingCreatedNotifications,
    enqueueCustomerStatusNotifications,
    processPendingJobs,
    retryJob,
    handleWhatsAppWebhookStatus,
    handleResendWebhookEvent,
    startWorker,
    stopWorker,
    maskRecipient
  };
}

module.exports = {
  createNotificationEngine,
  maskRecipient,
  DEFAULT_RETRY_DELAYS_MS
};
