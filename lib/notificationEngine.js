const defaultEmailProvider = require('./emailProvider');
const defaultWhatsAppProvider = require('./whatsappProvider');

const DEFAULT_RETRY_DELAYS_MS = [
  30 * 1000,         // 30s
  2 * 60 * 1000,     // 2m
  10 * 60 * 1000,    // 10m
  30 * 60 * 1000,    // 30m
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
    const prefix = val.startsWith('+') ? val.slice(0, Math.max(1, val.length - digits.length + 2)) : '';
    return `${prefix || '+'}******${last4}`;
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
  let rerunRequested = false;

  const insertEventStmt = db.prepare(`
    INSERT INTO notification_events (job_id, status, detail, provider_event_id, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  function logEvent(jobId, status, detail, providerEventId = null) {
    insertEventStmt.run(jobId, status, detail ? String(detail).slice(0, 400) : null, providerEventId, new Date().toISOString());
  }

  function updateRecipientStatus(channel, address, status, errorText = null) {
    try {
      if (!channel || !address || !['email', 'whatsapp'].includes(channel)) return;
      const now = new Date().toISOString();
      const norm = channel === 'email' ? String(address).trim().toLowerCase() : String(address).trim();
      db.prepare(`
        UPDATE notification_recipients
        SET last_status = ?, last_sent_at = ?, last_error = ?, updated_at = ?
        WHERE channel = ? AND LOWER(address) = LOWER(?)
      `).run(status, now, errorText ? String(errorText).slice(0, 300) : null, now, channel, norm);
    } catch {}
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

  function resolveOwnerRecipients(settings, channel, eventName = 'new_booking') {
    const list = channel === 'email' ? (settings.emailRecipients || []) : (settings.whatsappRecipients || []);
    if (Array.isArray(list) && list.length > 0) {
      return list
        .filter(r => r.enabled && (!Array.isArray(r.events) || r.events.length === 0 || r.events.includes(eventName)))
        .map(r => r.address)
        .filter(Boolean);
    }
    // Fallback strictly when notification_recipients table has zero rows
    const fallback = channel === 'email' ? settings.adminEmail : settings.adminWhatsApp;
    return fallback ? [fallback] : [];
  }

  function enqueueBookingCreatedNotifications(booking, fareBreakdown, adminUrl) {
    const settings = getNotificationSettings();
    const results = [];
    const base = adminUrl || publicBaseUrl;

    // 1. Owner Email notifications (multi-recipient)
    const emailEnabled = settings.newBookingEmail !== undefined ? settings.newBookingEmail : settings.ownerEmailEnabled;
    if (emailEnabled) {
      const emailTargets = resolveOwnerRecipients(settings, 'email', 'new_booking');
      const emailContent = emailTargets.length ? emailProvider.buildOwnerNewBookingEmail(booking, fareBreakdown, base) : null;
      for (const addr of emailTargets) {
        const norm = addr.trim().toLowerCase();
        results.push(enqueueJob({
          idempotencyKey: `booking:${booking.reference}:owner_new_booking:email:${norm}`,
          bookingId: booking.id,
          bookingReference: booking.reference,
          channel: 'email',
          recipient: addr.trim(),
          eventType: 'owner_new_booking',
          payload: emailContent
        }));
      }
    }

    // 2. Owner WhatsApp notifications (multi-recipient, official Meta Cloud API template)
    const waEnabled = settings.newBookingWhatsApp !== undefined ? settings.newBookingWhatsApp : settings.ownerWhatsAppEnabled;
    if (waEnabled) {
      const waTargets = resolveOwnerRecipients(settings, 'whatsapp', 'new_booking');
      const env = whatsappProvider.getWhatsAppEnv ? whatsappProvider.getWhatsAppEnv() : {};
      const parameters = whatsappProvider.buildNewBookingTemplateParams(booking);
      for (const rawPhone of waTargets) {
        const formattedPhone = whatsappProvider.formatE164(rawPhone) || rawPhone.trim();
        results.push(enqueueJob({
          idempotencyKey: `booking:${booking.reference}:owner_new_booking:whatsapp:${formattedPhone}`,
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
    const supportPhone = supportInfo.primaryPhone || process.env.SUPPORT_PHONE_PRIMARY || '+91 98723 47745';
    const env = whatsappProvider.getWhatsAppEnv ? whatsappProvider.getWhatsAppEnv() : {};

    // Per-event email toggle
    const allowEmail = status === 'Confirmed'
      ? (settings.confirmedRideEmail ?? settings.customerEmailEnabled)
      : status === 'Rejected'
      ? (settings.rejectedBookingEmail ?? settings.customerEmailEnabled)
      : (settings.cancelledBookingEmail ?? settings.customerEmailEnabled);

    if (allowEmail && booking.customer_email) {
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

    // Per-event WhatsApp toggle (opt-in ONLY)
    const allowWa = status === 'Confirmed'
      ? (settings.confirmedRideWhatsApp ?? settings.customerWhatsAppEnabled)
      : status === 'Rejected'
      ? Boolean(settings.rejectedBookingWhatsApp)
      : false;

    if (allowWa && Number(booking.whatsapp_opt_in) === 1 && booking.phone) {
      const formattedPhone = whatsappProvider.formatE164(booking.phone) || booking.phone;
      const templateName = status === 'Confirmed'
        ? (env.templateCustomerConfirmed || process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED || 'northride_ride_confirmed_v1')
        : (env.templateCustomerCancelled || process.env.WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED || 'northride_booking_update_v1');

      const parameters = status === 'Confirmed'
        ? (whatsappProvider.buildCustomerConfirmedTemplateParams
          ? whatsappProvider.buildCustomerConfirmedTemplateParams(booking, supportPhone)
          : [booking.name, booking.reference, booking.pickup, booking.dropoff, booking.pickup_date, booking.pickup_time, booking.car_category, String(booking.passenger_count || 1), booking.confirmed_fare != null ? `₹${booking.confirmed_fare}` : 'On request', supportPhone])
        : (whatsappProvider.buildCustomerUpdateTemplateParams
          ? whatsappProvider.buildCustomerUpdateTemplateParams(booking, status, reason, supportPhone)
          : [booking.name, booking.reference, status, reason || 'Contact support for details', supportPhone]);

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
    if (settings.customerSmsEnabled && smsProvider && smsProvider.isConfigured?.() && status === 'Confirmed' && booking.phone) {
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

  function maybeEnqueueSmsFallback(failedJob) {
    if (!smsProvider || !smsProvider.isConfigured?.()) return null;
    if (failedJob.channel !== 'whatsapp' || failedJob.event_type !== 'customer_booking_confirmed') return null;
    if (!failedJob.recipient) return null;

    const supportPhone = process.env.SUPPORT_PHONE_PRIMARY || '+91 98723 47745';
    return enqueueJob({
      idempotencyKey: `booking:${failedJob.booking_reference}:customer_booking_confirmed:sms_fallback`,
      bookingId: failedJob.booking_id,
      bookingReference: failedJob.booking_reference,
      channel: 'sms',
      recipient: failedJob.recipient,
      eventType: 'customer_booking_confirmed_sms_fallback',
      payload: {
        body: `Your NorthRide Cabs ride (${failedJob.booking_reference}) is CONFIRMED. For help call ${supportPhone}.`
      },
      maxAttempts: 2
    });
  }

  function maybeEnqueueFailedAdminAlert(failedJob) {
    if (!failedJob) return null;
    if (['admin_failed_alert', 'admin_test_email', 'admin_test_whatsapp'].includes(failedJob.event_type)) return null;
    const settings = getNotificationSettings();
    if (!settings.failedNotificationAlert) return null;
    if (!emailProvider.getEmailConfigStatus(settings).configured) return null;

    const targets = resolveOwnerRecipients(settings, 'email', 'failed_alert');
    const primaryTarget = targets[0] || settings.adminEmail;
    if (!primaryTarget) return null;

    const alertContent = emailProvider.buildFailedNotificationAlertEmail
      ? emailProvider.buildFailedNotificationAlertEmail(failedJob, failedJob.booking_reference, publicBaseUrl)
      : {
        subject: `ALERT: Notification Failed — ${failedJob.booking_reference || ''}`,
        text: `${failedJob.channel} failed: ${failedJob.last_error_code} ${failedJob.last_error_message}`,
        html: `<p>${failedJob.channel} notification failed for ${failedJob.booking_reference || 'N/A'}.</p>`
      };

    return enqueueJob({
      idempotencyKey: `failed_alert:${failedJob.id}:${primaryTarget.toLowerCase()}`,
      bookingId: failedJob.booking_id,
      bookingReference: failedJob.booking_reference,
      channel: 'email',
      recipient: primaryTarget,
      eventType: 'admin_failed_alert',
      payload: alertContent,
      maxAttempts: 2
    });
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
      updateRecipientStatus(job.channel, job.recipient, 'Accepted By Provider', null);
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
      updateRecipientStatus(job.channel, job.recipient, 'Retry Scheduled', `${errCode}: ${errMsg}`);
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
    updateRecipientStatus(job.channel, job.recipient, 'Permanently Failed', `${errCode}: ${errMsg}`);

    const updatedFailed = {
      ...job,
      attempt_count: attemptCount,
      last_error_code: errCode,
      last_error_message: errMsg
    };

    // Transparent Resend sandbox owner fallback (OWNER/ADMIN alerts ONLY — never customer emails!):
    // Original job stays honestly Permanently Failed (RESEND_SANDBOX_RESTRICTED); a separate job
    // immediately delivers to the verified Resend signup owner email so no booking alert is lost.
    let sandboxFallbackDeliveredTo = null;
    if (
      errCode === 'RESEND_SANDBOX_RESTRICTED' &&
      result?.sandboxOwnerEmail &&
      ['owner_new_booking', 'admin_test_email', 'admin_failed_alert'].includes(job.event_type) &&
      String(job.recipient || '').trim().toLowerCase() !== result.sandboxOwnerEmail
    ) {
      let origPayload = {};
      try { origPayload = JSON.parse(job.payload_json || '{}'); } catch {}
      const noticeText = `Note: Redirected to your Resend account email (${result.sandboxOwnerEmail}) because northridecab.in domain is not verified yet for ${job.recipient}.\n\n`;
      const noticeHtml = `<div style="background:#FFFBEB;border:1px solid #FDE68A;color:#92400E;padding:10px 14px;font-family:Arial,sans-serif;font-size:12.5px;border-radius:8px;margin-bottom:12px;">Note: Redirected to your Resend signup email (<b>${result.sandboxOwnerEmail}</b>) because <b>northridecab.in</b> is not verified in Resend yet for <b>${job.recipient}</b>. Add Gmail App Password in Admin &rarr; Settings or verify your domain to deliver directly.</div>`;

      const fbKey = `${job.idempotency_key}:resend_sandbox_owner:${result.sandboxOwnerEmail}`;
      const fbEnq = enqueueJob({
        idempotencyKey: fbKey,
        bookingId: job.booking_id,
        bookingReference: job.booking_reference,
        channel: 'email',
        recipient: result.sandboxOwnerEmail,
        eventType: job.event_type,
        payload: {
          subject: origPayload.subject || 'NorthRide Cabs Booking Alert',
          text: noticeText + (origPayload.text || ''),
          html: noticeHtml + (origPayload.html || '')
        },
        maxAttempts: 1
      });
      if (fbEnq.jobId) {
        const fbJob = db.prepare('SELECT * FROM notification_jobs WHERE id = ?').get(fbEnq.jobId);
        if (fbJob && fbJob.status === 'Queued') {
          db.prepare("UPDATE notification_jobs SET status = 'Processing', last_attempt_at = ?, updated_at = ? WHERE id = ?").run(now, now, fbJob.id);
          const fbOutcome = await processSingleClaimedJob(fbJob);
          if (fbOutcome?.status === 'Accepted By Provider') {
            sandboxFallbackDeliveredTo = result.sandboxOwnerEmail;
          }
        } else if (fbJob && ['Accepted By Provider', 'Sent', 'Delivered', 'Read'].includes(fbJob.status)) {
          sandboxFallbackDeliveredTo = result.sandboxOwnerEmail;
        }
      }
    }

    maybeEnqueueSmsFallback(updatedFailed);
    maybeEnqueueFailedAdminAlert(updatedFailed);

    return {
      id: job.id,
      status: 'Permanently Failed',
      errorCode: errCode,
      errorMessage: errMsg,
      fallbackDeliveredTo: sandboxFallbackDeliveredTo
    };
  }

  async function processPendingJobs(limit = 20) {
    if (running) {
      rerunRequested = true;
      return [];
    }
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
      if (rerunRequested) {
        rerunRequested = false;
        setImmediate(() => {
          processPendingJobs(limit).catch(() => {});
        });
      }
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
    if (!isNew) return { ok: true, duplicate: true };

    const job = db.prepare(`
      SELECT * FROM notification_jobs
      WHERE channel = 'whatsapp' AND provider_message_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(messageId);
    if (!job) return { ok: true, matched: false };

    const statusMap = { sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Failed' };
    const nextStatus = statusMap[String(status || '').toLowerCase()];
    if (!nextStatus) return { ok: true, matched: true, ignored: true };

    const rank = { Queued: 0, Processing: 1, 'Accepted By Provider': 2, Sent: 3, Delivered: 4, Read: 5, Failed: 4 };
    if (nextStatus !== 'Failed' && (rank[job.status] || 0) >= (rank[nextStatus] || 0)) {
      logEvent(job.id, nextStatus, `Webhook received (${status})`, eventKey);
      return { ok: true, matched: true, status: job.status };
    }

    const now = new Date().toISOString();
    const eventTime = timestamp ? new Date(Number(timestamp) * 1000).toISOString() : now;
    const deliveredAt = (nextStatus === 'Delivered' || nextStatus === 'Read') ? (job.delivered_at || eventTime) : job.delivered_at;
    const errText = nextStatus === 'Failed' ? `${errorCode || 'FAILED'}: ${errorTitle || 'Delivery failed'}` : null;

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
    logEvent(job.id, nextStatus, errText || `Webhook status: ${status}`, eventKey);
    updateRecipientStatus('whatsapp', job.recipient, nextStatus, errText);

    if (nextStatus === 'Failed') {
      maybeEnqueueSmsFallback(job);
    }

    return { ok: true, matched: true, jobId: job.id, status: nextStatus };
  }

  function handleResendWebhookEvent({ eventKey, messageId, eventType, timestamp, errorDetail }) {
    if (!eventKey || !messageId) return { ok: false, reason: 'Missing eventKey or messageId' };

    const isNew = recordWebhookEvent('resend', eventKey, eventType, `${messageId}:${eventType}`);
    if (!isNew) return { ok: true, duplicate: true };

    const job = db.prepare(`
      SELECT * FROM notification_jobs
      WHERE channel = 'email' AND provider_message_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(messageId);
    if (!job) return { ok: true, matched: false };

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
    const errText = (nextStatus === 'Failed' || nextStatus === 'Retry Scheduled') ? String(errorDetail || eventType).slice(0, 400) : null;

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
      errText || job.last_error_message,
      now,
      job.id
    );
    logEvent(job.id, nextStatus, `Resend webhook: ${eventType}${errorDetail ? ' — ' + errorDetail : ''}`, eventKey);
    updateRecipientStatus('email', job.recipient, nextStatus, errText);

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
