const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

let emailConfigGetter = null;

function setEmailConfigGetter(fn) {
  emailConfigGetter = typeof fn === 'function' ? fn : null;
}

function cleanSecret(value) {
  return String(value ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function isFreeWebmailDomain(email) {
  const lower = String(email || '').toLowerCase();
  return /@(gmail\.com|googlemail\.com|yahoo\.com|yahoo\.co\.in|outlook\.com|hotmail\.com|live\.com|icloud\.com)$/i.test(lower);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function formatIstTimestamp(iso) {
  try {
    return new Date(iso || Date.now()).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short'
    }) + ' IST';
  } catch {
    return String(iso || new Date().toISOString());
  }
}

function sanitizeErrorText(text, secrets = []) {
  let out = String(text || 'Unknown email provider error').slice(0, 400);
  for (const s of secrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/re_[A-Za-z0-9_]+/g, '[REDACTED_KEY]');
  return out;
}

function getEmailEnv(storedOverride = undefined) {
  const stored = storedOverride !== undefined
    ? (storedOverride || {})
    : (emailConfigGetter ? (emailConfigGetter() || {}) : {});

  const apiKey = cleanSecret(
    stored.resendApiKey ||
    process.env.RESEND_API_KEY ||
    process.env.RESEND_KEY ||
    process.env.EMAIL_API_KEY
  );
  const rawFrom = cleanSecret(stored.fromAddress || process.env.EMAIL_FROM_ADDRESS);
  const smtpUser = cleanSecret(
    stored.smtpUser ||
    process.env.SMTP_USER ||
    process.env.GMAIL_USER ||
    process.env.EMAIL_USER
  );
  const rawSmtpPass = cleanSecret(
    stored.smtpPass ||
    process.env.SMTP_PASS ||
    process.env.GMAIL_APP_PASSWORD ||
    process.env.EMAIL_PASS
  );
  const smtpPass = rawSmtpPass.replace(/\s+/g, '');
  const smtpHost = cleanSecret(stored.smtpHost || process.env.SMTP_HOST) || 'smtp.gmail.com';
  const smtpPort = Number(stored.smtpPort || process.env.SMTP_PORT) || 465;

  const explicitMode = cleanSecret(stored.mode || process.env.EMAIL_PROVIDER).toLowerCase();
  const hasResend = Boolean(apiKey);
  const hasSmtp = Boolean(smtpUser && smtpPass);

  let effectiveProvider = 'resend';
  if (explicitMode === 'smtp' && hasSmtp) effectiveProvider = 'smtp';
  else if (explicitMode === 'resend' && hasResend) effectiveProvider = 'resend';
  else if (hasSmtp && !hasResend) effectiveProvider = 'smtp';
  else effectiveProvider = 'resend';

  // Resend rejects free webmail domains (@gmail.com etc.) in the `from` field with HTTP 403.
  // Automatically send via onboarding@resend.dev and set reply_to to the user's address instead.
  let resendFromAddress = rawFrom || (apiKey ? 'onboarding@resend.dev' : '');
  let replyTo = '';
  let usingDefaultFrom = Boolean(apiKey && !rawFrom);
  if (apiKey && rawFrom && isFreeWebmailDomain(rawFrom)) {
    replyTo = rawFrom;
    resendFromAddress = 'onboarding@resend.dev';
    usingDefaultFrom = true;
  }

  return {
    provider: effectiveProvider,
    explicitMode: explicitMode || (hasSmtp ? 'smtp' : 'resend'),
    apiKey,
    hasResend,
    fromAddress: effectiveProvider === 'smtp' ? smtpUser : resendFromAddress,
    rawFromAddress: rawFrom,
    replyTo,
    usingDefaultFrom,
    fromName: cleanSecret(process.env.EMAIL_FROM_NAME) || 'NorthRide Cabs',
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPass,
    hasSmtp,
    webhookSecret: cleanSecret(process.env.RESEND_WEBHOOK_SECRET),
    publicBaseUrl: (cleanSecret(process.env.PUBLIC_BASE_URL) || 'https://northridecab.in').replace(/\/+$/, '')
  };
}

function getEmailConfigStatus(settings = {}) {
  const env = getEmailEnv();
  const missing = [];
  if (!env.hasResend && !env.hasSmtp) missing.push('SMTP_USER / SMTP_PASS or RESEND_API_KEY');
  const adminEmail = (settings.adminEmail || process.env.ADMIN_NOTIFICATION_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!adminEmail) missing.push('ADMIN_NOTIFICATION_EMAIL');

  return {
    provider: env.provider,
    configured: Boolean(env.hasResend || env.hasSmtp),
    hasApiKey: env.hasResend,
    hasSmtp: env.hasSmtp,
    smtpHost: env.hasSmtp ? env.smtpHost : '',
    smtpUserMasked: env.smtpUser ? env.smtpUser.replace(/^(..).*(@.*)$/, '$1***$2') : '',
    hasFromAddress: Boolean(env.fromAddress),
    usingDefaultFrom: env.usingDefaultFrom,
    hasWebhookSecret: Boolean(env.webhookSecret),
    fromDisplay: env.fromAddress ? `${env.fromName} <${env.fromAddress}>` : '',
    adminEmailConfigured: Boolean(adminEmail),
    missing
  };
}

function formatFareLabel(booking, fareBreakdown, preferConfirmed = false) {
  if (preferConfirmed && booking.confirmed_fare != null && Number.isFinite(Number(booking.confirmed_fare))) {
    return `₹${Number(booking.confirmed_fare).toLocaleString('en-IN')} (Confirmed Fare)`;
  }
  if (booking.estimated_fare != null && Number.isFinite(Number(booking.estimated_fare))) {
    return `₹${Number(booking.estimated_fare).toLocaleString('en-IN')} (Indicative Estimate)`;
  }
  if (fareBreakdown && fareBreakdown.displayFare) {
    return fareBreakdown.displayFare;
  }
  return 'On request (confirmed by team)';
}

function buildVehicleLabel(booking) {
  if (booking.selected_car_name && booking.car_category && !booking.selected_car_name.toLowerCase().includes(booking.car_category.toLowerCase())) {
    return `${booking.selected_car_name} (${booking.car_category})`;
  }
  return booking.selected_car_name || booking.car_category || 'Sedan';
}

function buildOwnerNewBookingEmail(booking, fareBreakdown, adminUrl) {
  const baseUrl = (adminUrl || getEmailEnv().publicBaseUrl).replace(/\/+$/, '');
  const dashboardLink = `${baseUrl}/admin.html`;
  const fareText = formatFareLabel(booking, fareBreakdown);
  const vehicleLabel = buildVehicleLabel(booking);
  const distanceText = booking.estimated_distance_km
    ? `~${booking.estimated_distance_km} km`
    : (fareBreakdown?.estimatedDistanceKm ? `~${fareBreakdown.estimatedDistanceKm} km` : 'To be confirmed');
  const phoneHref = String(booking.phone || '').replace(/[^\d+]/g, '');
  const submittedAt = formatIstTimestamp(booking.created_at);
  const emailDisplay = booking.customer_email || 'Not provided';
  const passengersDisplay = String(booking.passenger_count || 1);
  const notesDisplay = booking.notes || 'None';
  const returnDateRow = booking.return_date ? `Return Date: ${booking.return_date}` : null;
  const preferredContact = booking.preferred_contact || 'WhatsApp';
  const waConsent = Number(booking.whatsapp_opt_in) === 1 ? 'Yes (opted in)' : 'No';

  const subject = `NEW TAXI BOOKING RECEIVED — NORTHRIDE CABS — ${booking.reference}`;

  const text = [
    'NEW BOOKING RECEIVED — PENDING ADMIN CONFIRMATION',
    'NorthRide Cabs — Do NOT treat as confirmed until accepted in Admin Dashboard.',
    '',
    `Booking Reference: ${booking.reference}`,
    'Booking Status: PENDING',
    `Customer Name: ${booking.name}`,
    `Customer Mobile: ${booking.phone}`,
    `Customer Email: ${emailDisplay}`,
    `Preferred Contact: ${preferredContact}`,
    `WhatsApp Opt-in: ${waConsent}`,
    `Trip Type: ${booking.trip_type}`,
    `Pickup Location: ${booking.pickup}`,
    `Destination: ${booking.dropoff}`,
    `Journey Date: ${booking.pickup_date}`,
    ...(returnDateRow ? [returnDateRow] : []),
    `Pickup Time: ${booking.pickup_time}`,
    `Vehicle Selection: ${vehicleLabel}`,
    `Passengers: ${passengersDisplay}`,
    `Estimated Distance: ${distanceText}`,
    `Estimated Fare: ${fareText}`,
    `Payment Preference: ${booking.payment_method}`,
    `Customer Instructions: ${notesDisplay}`,
    `Submission Time: ${submittedAt}`,
    '',
    `Open Admin Dashboard: ${dashboardLink}`
  ].join('\n');

  const row = (label, valueHtml) => `
    <tr>
      <td style="padding:10px 14px;border-bottom:1px solid #E2E8F0;color:#475569;font-size:13px;font-weight:600;width:40%;vertical-align:top;">${escapeHtml(label)}</td>
      <td style="padding:10px 14px;border-bottom:1px solid #E2E8F0;color:#0F172A;font-size:14px;vertical-align:top;">${valueHtml}</td>
    </tr>`;

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#F8FAFC;font-family:Arial,Helvetica,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F8FAFC;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#FFFFFF;border:1px solid #E2E8F0;border-top:4px solid #F59E0B;border-radius:14px;overflow:hidden;">
        <tr>
          <td style="background:#1D4ED8;padding:22px 24px;color:#FFFFFF;">
            <div style="font-size:21px;font-weight:800;letter-spacing:-0.3px;">NorthRide <span style="color:#FCD34D;">Cabs</span></div>
            <div style="font-size:12px;opacity:0.92;margin-top:4px;">Chandigarh &bull; North India &bull; Booking Desk Alert</div>
          </td>
        </tr>
        <tr>
          <td style="background:#EFF6FF;border-bottom:1px solid #BFDBFE;padding:13px 24px;color:#1E40AF;font-size:13px;font-weight:700;text-align:center;">
            NEW BOOKING RECEIVED &mdash; STATUS: PENDING
          </td>
        </tr>
        <tr>
          <td style="padding:20px 24px 8px;">
            <p style="margin:0 0 14px;font-size:14px;color:#334155;line-height:1.5;">
              A new taxi booking request has been saved. Please open your Admin Dashboard to review availability and confirm or reject this ride.
            </p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;border-collapse:collapse;">
              ${row('Booking Reference', `<b style="font-family:monospace;font-size:15px;color:#1D4ED8;">${escapeHtml(booking.reference)}</b>`)}
              ${row('Booking Status', '<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:#FFFBEB;color:#B45309;border:1px solid #FDE68A;font-size:12px;font-weight:700;">PENDING CONFIRMATION</span>')}
              ${row('Customer Name', `<b>${escapeHtml(booking.name)}</b>`)}
              ${row('Customer Mobile', `<a href="tel:${escapeHtml(phoneHref)}" style="color:#1D4ED8;font-weight:700;text-decoration:none;">${escapeHtml(booking.phone)}</a>`)}
              ${row('Customer Email', escapeHtml(emailDisplay))}
              ${row('Preferred Contact', escapeHtml(preferredContact) + (Number(booking.whatsapp_opt_in) === 1 ? ' &bull; <span style="color:#059669;font-weight:600;">WhatsApp Opt-in</span>' : ''))}
              ${row('Trip Type', escapeHtml(booking.trip_type))}
              ${row('Pickup Location', `<b>${escapeHtml(booking.pickup)}</b>`)}
              ${row('Destination', `<b>${escapeHtml(booking.dropoff)}</b>`)}
              ${row('Journey Date', escapeHtml(booking.pickup_date))}
              ${booking.return_date ? row('Return Date', escapeHtml(booking.return_date)) : ''}
              ${row('Pickup Time', escapeHtml(booking.pickup_time))}
              ${row('Vehicle Selection', escapeHtml(vehicleLabel))}
              ${row('Passengers', escapeHtml(passengersDisplay))}
              ${row('Estimated Distance', escapeHtml(distanceText))}
              ${row('Fare Breakdown', `<b>${escapeHtml(fareText)}</b><br><span style="font-size:11.5px;color:#64748B;">Tolls, parking, state taxes &amp; night allowance extra at actuals.</span>`)}
              ${row('Payment Preference', escapeHtml(booking.payment_method))}
              ${row('Customer Instructions', escapeHtml(notesDisplay))}
              ${row('Submission Time', escapeHtml(submittedAt))}
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 24px 26px;text-align:center;">
            <a href="${escapeHtml(dashboardLink)}" style="display:inline-block;background:#1D4ED8;color:#FFFFFF;text-decoration:none;font-weight:700;font-size:14px;padding:12px 26px;border-radius:8px;margin:4px;">Review in Admin Dashboard &rarr;</a>
            <a href="tel:${escapeHtml(phoneHref)}" style="display:inline-block;background:#EFF6FF;color:#1D4ED8;text-decoration:none;font-weight:700;font-size:14px;padding:12px 22px;border-radius:8px;margin:4px;border:1px solid #BFDBFE;">Call Customer</a>
            <p style="margin:16px 0 0;font-size:12px;color:#64748B;">This booking is pending until an authorized admin presses Confirm Ride.</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, html, text };
}

function buildCustomerStatusEmail(booking, status, reason, supportInfo = {}) {
  const supportPhone = supportInfo.primaryPhone || process.env.SUPPORT_PHONE_PRIMARY || '+91 98723 47745';
  const supportHref = supportPhone.replace(/[^\d+]/g, '');
  const isConfirmed = status === 'Confirmed';
  const fareText = formatFareLabel(booking, null, isConfirmed);
  const vehicleLabel = buildVehicleLabel(booking);

  let headline = `Booking Status Update: ${status}`;
  let bannerBg = '#1D4ED8';
  let intro = `Your booking request (${booking.reference}) status has been updated to ${status}.`;

  if (isConfirmed) {
    headline = 'YOUR RIDE IS CONFIRMED — NORTHRIDE CABS';
    bannerBg = '#059669';
    intro = 'Your taxi ride with NorthRide Cabs has been successfully confirmed! Thank you for choosing us — our team will coordinate driver details before pickup.';
  } else if (status === 'Rejected') {
    headline = 'BOOKING REQUEST UPDATE — UNABLE TO ACCOMMODATE';
    bannerBg = '#991B1B';
    intro = 'We are sorry — NorthRide Cabs could not accommodate this booking request for the selected slot.';
  } else if (status === 'Cancelled') {
    headline = 'BOOKING CANCELLED — NORTHRIDE CABS';
    bannerBg = '#92400E';
    intro = 'Your booking has been marked as cancelled.';
  }

  const subject = `${headline} — ${booking.reference}`;
  const text = [
    headline,
    '',
    `Hello ${booking.name},`,
    intro,
    '',
    `Booking Reference: ${booking.reference}`,
    `Status: ${status.toUpperCase()}`,
    `Pickup: ${booking.pickup}`,
    `Destination: ${booking.dropoff}`,
    `Date & Time: ${booking.pickup_date}${booking.return_date ? ` (Return: ${booking.return_date})` : ''} at ${booking.pickup_time}`,
    `Vehicle: ${vehicleLabel}`,
    `Passengers: ${booking.passenger_count || 1}`,
    `Fare: ${fareText}`,
    ...(reason ? [`Note: ${reason}`] : []),
    '',
    `For assistance, call us at ${supportPhone}.`,
    '— NorthRide Cabs'
  ].join('\n');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#F8FAFC;font-family:Arial,Helvetica,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F8FAFC;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="580" cellspacing="0" cellpadding="0" style="max-width:580px;width:100%;background:#FFFFFF;border:1px solid #E2E8F0;border-top:4px solid #F59E0B;border-radius:14px;overflow:hidden;">
        <tr>
          <td style="background:${bannerBg};padding:22px 24px;color:#FFFFFF;">
            <div style="font-size:20px;font-weight:800;">NorthRide <span style="color:#FCD34D;">Cabs</span></div>
            <div style="font-size:13px;font-weight:700;margin-top:6px;">${escapeHtml(headline)}</div>
          </td>
        </tr>
        <tr>
          <td style="padding:22px 24px;">
            <p style="margin:0 0 14px;font-size:14px;line-height:1.6;">Hello <b>${escapeHtml(booking.name)}</b>,<br>${escapeHtml(intro)}</p>
            <div style="background:#EFF6FF;border:1px solid #BFDBFE;border-radius:10px;padding:14px 16px;font-size:14px;line-height:1.75;">
              <b>Booking Reference:</b> <span style="font-family:monospace;color:#1D4ED8;">${escapeHtml(booking.reference)}</span><br>
              <b>Status:</b> ${escapeHtml(status.toUpperCase())}<br>
              <b>Route:</b> ${escapeHtml(booking.pickup)} &rarr; ${escapeHtml(booking.dropoff)}<br>
              <b>Date &amp; Time:</b> ${escapeHtml(booking.pickup_date)}${booking.return_date ? ` (Return: ${escapeHtml(booking.return_date)})` : ''} at ${escapeHtml(booking.pickup_time)}<br>
              <b>Vehicle:</b> ${escapeHtml(vehicleLabel)} (${escapeHtml(booking.passenger_count || 1)} pax)<br>
              <b>${isConfirmed ? 'Confirmed Fare' : 'Indicative Fare'}:</b> ${escapeHtml(fareText)}
              ${reason ? `<br><b>Note:</b> ${escapeHtml(reason)}` : ''}
            </div>
            <p style="margin:18px 0 0;font-size:13px;color:#475569;">
              Need help? Call <a href="tel:${escapeHtml(supportHref)}" style="color:#1D4ED8;font-weight:700;">${escapeHtml(supportPhone)}</a>.
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  return { subject, html, text };
}

function buildFailedNotificationAlertEmail(failedJob, bookingRef, adminUrl) {
  const baseUrl = (adminUrl || getEmailEnv().publicBaseUrl).replace(/\/+$/, '');
  const subject = `ALERT: Notification Delivery Failed — ${bookingRef || 'System'} — NorthRide Cabs`;
  const text = [
    'NORTHRIDE CABS — NOTIFICATION FAILURE ALERT',
    `Channel: ${failedJob.channel}`,
    `Booking Reference: ${bookingRef || 'N/A'}`,
    `Event: ${failedJob.event_type}`,
    `Error Code: ${failedJob.last_error_code || 'UNKNOWN'}`,
    `Error: ${failedJob.last_error_message || 'Provider error'}`,
    `Attempts: ${failedJob.attempt_count}`,
    '',
    `Please review & retry in Admin Dashboard: ${baseUrl}/admin.html`
  ].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:22px;border:1px solid #FECACA;border-top:4px solid #DC2626;border-radius:12px;background:#FFFFFF;">
    <h2 style="margin:0 0 10px;color:#991B1B;font-size:18px;">Notification Delivery Failed</h2>
    <p style="color:#0F172A;font-size:14px;line-height:1.5;">
      A <b>${escapeHtml(String(failedJob.channel || '').toUpperCase())}</b> notification for <b>${escapeHtml(bookingRef || 'N/A')}</b> could not be delivered after ${escapeHtml(failedJob.attempt_count || 1)} attempt(s).
    </p>
    <p style="background:#FEF2F2;padding:12px;border-radius:8px;font-size:13px;color:#7F1D1D;">
      <b>Event:</b> ${escapeHtml(failedJob.event_type)}<br>
      <b>Error:</b> ${escapeHtml(failedJob.last_error_code || 'ERROR')} &mdash; ${escapeHtml(failedJob.last_error_message || '')}
    </p>
    <a href="${escapeHtml(baseUrl)}/admin.html" style="display:inline-block;background:#1D4ED8;color:#FFFFFF;text-decoration:none;padding:10px 20px;border-radius:8px;font-weight:700;font-size:13px;">Open Notifications Tab &rarr;</a>
  </div>`;
  return { subject, html, text };
}

function buildTestEmail(recipient, adminUrl) {
  const baseUrl = (adminUrl || getEmailEnv().publicBaseUrl).replace(/\/+$/, '');
  const now = formatIstTimestamp(new Date().toISOString());
  const subject = 'NorthRide Cabs — Test Email Notification';
  const text = `This is a test email from NorthRide Cabs (${baseUrl}). Sent at ${now}. If you received this email, your owner booking email alerts are working.`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #E2E8F0;border-top:4px solid #F59E0B;border-radius:12px;background:#FFFFFF;">
    <h2 style="margin-top:0;color:#1D4ED8;">NorthRide <span style="color:#F59E0B;">Cabs</span> — Test Email</h2>
    <p style="color:#0F172A;">This test notification confirms that your email provider accepted the request for <b>${escapeHtml(recipient)}</b>.</p>
    <p style="color:#475569;font-size:13px;">Sent: ${escapeHtml(now)}<br>Dashboard: <a href="${escapeHtml(baseUrl)}/admin.html" style="color:#1D4ED8;">${escapeHtml(baseUrl)}/admin.html</a></p>
  </div>`;
  return { subject, html, text };
}

// ====================================================
// BUILT-IN ZERO-DEPENDENCY TLS SMTP CLIENT (Gmail App Password / Any SMTP)
// ====================================================
function encodeMimeHeader(str) {
  const s = String(str || '');
  return /[^\x20-\x7E]/.test(s)
    ? `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`
    : s;
}

function chunkBase64(str) {
  return Buffer.from(String(str || ''), 'utf8').toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
}

function createSmtpReader(socket) {
  let buffer = '';
  const waiters = [];

  socket.on('data', chunk => {
    buffer += chunk.toString('utf8');
    while (waiters.length > 0) {
      const lines = buffer.split('\r\n');
      let completeIdx = -1;
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          completeIdx = i;
          break;
        }
      }
      if (completeIdx === -1) break;
      const resp = lines.slice(0, completeIdx + 1).join('\r\n');
      buffer = lines.slice(completeIdx + 1).join('\r\n');
      const w = waiters.shift();
      w.resolve(resp);
    }
  });

  socket.on('error', err => {
    while (waiters.length > 0) waiters.shift().reject(err);
  });
  socket.on('close', () => {
    while (waiters.length > 0) waiters.shift().reject(new Error('SMTP connection closed unexpectedly'));
  });

  return () => new Promise((resolve, reject) => waiters.push({ resolve, reject }));
}

async function sendViaSmtp({ host, port, user, pass, fromName, fromAddress, to, subject, html, text }) {
  const cleanHost = cleanSecret(host) || 'smtp.gmail.com';
  const cleanPort = Number(port) || 465;
  const cleanUser = cleanSecret(user);
  const cleanPass = cleanSecret(pass).replace(/\s+/g, '');
  const sender = cleanSecret(fromAddress) || cleanUser;

  if (!cleanUser || !cleanPass) {
    return {
      ok: false,
      provider: 'smtp',
      retryable: false,
      errorCode: 'SMTP_CONFIG_MISSING',
      errorMessage: 'SMTP username or App Password is missing.'
    };
  }

  let socket = null;
  const timeoutMs = 15000;

  try {
    const useImplicitTls = cleanPort === 465;
    socket = useImplicitTls
      ? tls.connect({ host: cleanHost, port: cleanPort, servername: cleanHost })
      : net.connect({ host: cleanHost, port: cleanPort });

    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error('SMTP connection timed out'));
    });

    await new Promise((resolve, reject) => {
      socket.once(useImplicitTls ? 'secureConnect' : 'connect', resolve);
      socket.once('error', reject);
    });

    let readResp = createSmtpReader(socket);
    const sendCmd = async (cmd, expectedPrefix = ['2', '3']) => {
      socket.write(cmd + '\r\n');
      const resp = await readResp();
      if (!expectedPrefix.some(p => resp.startsWith(p))) {
        const err = new Error(resp.split('\r\n').pop() || 'SMTP command rejected');
        err.smtpCode = resp.slice(0, 3);
        throw err;
      }
      return resp;
    };

    const greeting = await readResp();
    if (!greeting.startsWith('2')) throw new Error(`SMTP greeting failed: ${greeting}`);

    await sendCmd('EHLO northridecab.in', ['2']);

    if (!useImplicitTls) {
      await sendCmd('STARTTLS', ['2']);
      const upgraded = tls.connect({ socket, servername: cleanHost });
      await new Promise((resolve, reject) => {
        upgraded.once('secureConnect', resolve);
        upgraded.once('error', reject);
      });
      socket = upgraded;
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP TLS timed out')));
      readResp = createSmtpReader(socket);
      await sendCmd('EHLO northridecab.in', ['2']);
    }

    await sendCmd('AUTH LOGIN', ['3']);
    await sendCmd(Buffer.from(cleanUser, 'utf8').toString('base64'), ['3']);
    await sendCmd(Buffer.from(cleanPass, 'utf8').toString('base64'), ['2']);

    await sendCmd(`MAIL FROM:<${sender}>`, ['2']);
    await sendCmd(`RCPT TO:<${to}>`, ['2']);
    await sendCmd('DATA', ['3']);

    const boundary = `nr_${crypto.randomBytes(8).toString('hex')}`;
    const msgId = `<${Date.now()}.${crypto.randomBytes(4).toString('hex')}@northridecab.in>`;
    const mimeLines = [
      `From: "${String(fromName || 'NorthRide Cabs').replace(/"/g, '')}" <${sender}>`,
      `To: <${to}>`,
      `Subject: ${encodeMimeHeader(subject)}`,
      `Message-ID: ${msgId}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      chunkBase64(text || ''),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      chunkBase64(html || text || ''),
      '',
      `--${boundary}--`,
      '.'
    ];

    const dataResp = await sendCmd(mimeLines.join('\r\n'), ['2']);
    try { socket.write('QUIT\r\n'); } catch {}
    socket.end();

    return { ok: true, provider: 'smtp', messageId: msgId.replace(/[<>]/g, ''), response: dataResp.slice(0, 80) };
  } catch (err) {
    try { socket?.destroy(); } catch {}
    const code = err.smtpCode ? `SMTP_${err.smtpCode}` : 'SMTP_ERROR';
    const retryable = !['535', '534', '530'].includes(err.smtpCode || '');
    const hint = err.smtpCode === '535'
      ? ' (Check Gmail address & 16-char Google App Password)'
      : '';
    return {
      ok: false,
      provider: 'smtp',
      retryable,
      errorCode: code,
      errorMessage: sanitizeErrorText((err.message || 'SMTP failed') + hint, [cleanPass])
    };
  }
}

async function sendViaResend({ env, to, subject, html, text, idempotencyKey }) {
  const attemptSend = async (fromAddr, idemSuffix = '') => {
    const headers = {
      'Authorization': `Bearer ${env.apiKey}`,
      'Content-Type': 'application/json'
    };
    if (idempotencyKey) {
      headers['Idempotency-Key'] = String(idempotencyKey + idemSuffix).slice(0, 255);
    }

    const payload = {
      from: `${env.fromName} <${fromAddr}>`,
      to: [to],
      subject,
      html,
      text
    };
    if (env.replyTo) payload.reply_to = env.replyTo;

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  try {
    let { res, data } = await attemptSend(env.fromAddress, '');

    if (res.ok && data && data.id) {
      return { ok: true, provider: 'resend', messageId: data.id };
    }

    let rawMsg = data?.message || data?.error?.message || `HTTP ${res.status}`;

    // Auto-recovery: if custom domain in EMAIL_FROM_ADDRESS is not verified yet in Resend,
    // retry once with Resend's default onboarding@resend.dev sender.
    if (
      (res.status === 403 || res.status === 422) &&
      env.fromAddress !== 'onboarding@resend.dev' &&
      /not verified|verify your domain/i.test(rawMsg)
    ) {
      const retry = await attemptSend('onboarding@resend.dev', ':fallback');
      res = retry.res;
      data = retry.data;
      if (res.ok && data && data.id) {
        return { ok: true, provider: 'resend', messageId: data.id };
      }
      rawMsg = data?.message || data?.error?.message || `HTTP ${res.status}`;
    }

    if (res.status === 403 && /only send testing emails to your own email address/i.test(rawMsg)) {
      const ownerMatch = rawMsg.match(/only send testing emails to your own email address\s*\(([^)]+)\)/i);
      const sandboxOwnerEmail = ownerMatch ? ownerMatch[1].trim().toLowerCase() : null;
      return {
        ok: false,
        provider: 'resend',
        retryable: false,
        errorCode: 'RESEND_SANDBOX_RESTRICTED',
        sandboxOwnerEmail,
        errorMessage: sandboxOwnerEmail
          ? `Resend sandbox mode only delivers to your Resend signup email (${sandboxOwnerEmail}). Verify northridecab.in in Resend or add Gmail App Password in Admin → Settings to send directly to any email.`
          : 'Resend free mode without domain verification only delivers to your Resend signup email. Add Gmail App Password in Admin → Settings to deliver to ANY email instantly.'
      };
    }

    const retryable = res.status === 429 || res.status >= 500;
    return {
      ok: false,
      provider: 'resend',
      retryable,
      errorCode: String(data?.name || `HTTP_${res.status}`),
      errorMessage: sanitizeErrorText(rawMsg, [env.apiKey])
    };
  } catch (err) {
    return {
      ok: false,
      provider: 'resend',
      retryable: true,
      errorCode: err.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: sanitizeErrorText(err.message, [env.apiKey])
    };
  }
}

async function sendEmail({ to, subject, html, text, idempotencyKey }) {
  const env = getEmailEnv();

  if (!env.hasResend && !env.hasSmtp) {
    return {
      ok: false,
      provider: env.provider,
      retryable: false,
      errorCode: 'CONFIG_MISSING',
      errorMessage: 'Email sender is not configured yet (set Gmail App Password in Admin Settings or RESEND_API_KEY in Render).'
    };
  }

  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return {
      ok: false,
      provider: env.provider,
      retryable: false,
      errorCode: 'INVALID_RECIPIENT',
      errorMessage: 'Recipient email address is invalid or missing.'
    };
  }

  if (env.provider === 'smtp' && env.hasSmtp) {
    return sendViaSmtp({
      host: env.smtpHost,
      port: env.smtpPort,
      user: env.smtpUser,
      pass: env.smtpPass,
      fromName: env.fromName,
      fromAddress: env.smtpUser,
      to,
      subject,
      html,
      text
    });
  }

  const resendResult = await sendViaResend({ env, to, subject, html, text, idempotencyKey });
  if (
    !resendResult.ok &&
    env.hasSmtp &&
    ['RESEND_SANDBOX_RESTRICTED', 'validation_error', 'HTTP_403'].includes(resendResult.errorCode)
  ) {
    return sendViaSmtp({
      host: env.smtpHost,
      port: env.smtpPort,
      user: env.smtpUser,
      pass: env.smtpPass,
      fromName: env.fromName,
      fromAddress: env.smtpUser,
      to,
      subject,
      html,
      text
    });
  }
  return resendResult;
}

async function testEmailConnection() {
  const env = getEmailEnv();
  if (!env.hasResend && !env.hasSmtp) {
    return {
      ok: false,
      configured: false,
      provider: env.provider,
      message: 'No email sender configured yet (set Gmail App Password in Admin → Settings or RESEND_API_KEY in Render).'
    };
  }

  if (env.provider === 'smtp' && env.hasSmtp) {
    return {
      ok: true,
      configured: true,
      provider: 'smtp',
      message: `SMTP sender configured (${env.smtpHost}:${env.smtpPort} via ${env.smtpUser.replace(/^(..).*(@.*)$/, '$1***$2')}). Use "Send Live Test to All Enabled Emails" to verify delivery.`
    };
  }

  try {
    const res = await fetch('https://api.resend.com/domains', {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${env.apiKey}` },
      signal: AbortSignal.timeout(10000)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const domains = Array.isArray(data?.data) ? data.data.map(d => `${d.name} (${d.status})`) : [];
      return {
        ok: true,
        configured: Boolean(env.fromAddress),
        provider: 'resend',
        status: res.status,
        message: domains.length
          ? `Connected to Resend. Domains: ${domains.join(', ')}`
          : `Connected to Resend (sender: ${env.fromAddress}). Note: Without a verified domain, Resend only delivers to your Resend signup email.`
      };
    }
    const errMsg = sanitizeErrorText(data?.message || `Resend returned HTTP ${res.status}`, [env.apiKey]);
    if ((res.status === 401 || res.status === 403) && /restricted.*send/i.test(errMsg)) {
      return {
        ok: true,
        configured: Boolean(env.fromAddress),
        provider: 'resend',
        status: res.status,
        message: `Connected to Resend (Sending-access API key valid; sender: ${env.fromAddress}).`
      };
    }
    return {
      ok: false,
      configured: Boolean(env.fromAddress),
      provider: 'resend',
      status: res.status,
      message: errMsg
    };
  } catch (err) {
    return {
      ok: false,
      configured: Boolean(env.fromAddress),
      provider: 'resend',
      message: sanitizeErrorText(err.message, [env.apiKey])
    };
  }
}

function verifyResendWebhookSignature(rawBody, headers, secret) {
  const signingSecret = (secret || getEmailEnv().webhookSecret || '').trim();
  if (!signingSecret) {
    return { ok: false, code: 'SECRET_MISSING', reason: 'RESEND_WEBHOOK_SECRET is not configured.' };
  }

  const svixId = headers['svix-id'] || headers['webhook-id'];
  const svixTimestamp = headers['svix-timestamp'] || headers['webhook-timestamp'];
  const svixSignature = headers['svix-signature'] || headers['webhook-signature'];

  if (!svixId || !svixTimestamp || !svixSignature) {
    return { ok: false, code: 'HEADERS_MISSING', reason: 'Missing webhook signature headers.' };
  }

  const tsNum = Number(svixTimestamp);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > 300) {
    return { ok: false, code: 'TIMESTAMP_OUT_OF_RANGE', reason: 'Webhook timestamp outside 5-minute replay window.' };
  }

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const signedContent = `${svixId}.${svixTimestamp}.${bodyStr}`;
  const rawKey = signingSecret.startsWith('whsec_')
    ? Buffer.from(signingSecret.slice(6), 'base64')
    : Buffer.from(signingSecret, 'utf8');

  const computed = crypto.createHmac('sha256', rawKey).update(signedContent).digest('base64');
  const candidates = String(svixSignature)
    .split(/\s+/)
    .map(part => part.split(',')[1])
    .filter(Boolean);

  const matched = candidates.some(sig => {
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(computed, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });

  if (!matched) {
    return { ok: false, code: 'SIGNATURE_INVALID', reason: 'Invalid Resend webhook signature.' };
  }

  return { ok: true, eventId: svixId };
}

module.exports = {
  setEmailConfigGetter,
  getEmailEnv,
  getEmailConfigStatus,
  buildOwnerNewBookingEmail,
  buildCustomerStatusEmail,
  buildFailedNotificationAlertEmail,
  buildTestEmail,
  sendEmail,
  sendViaSmtp,
  sendViaResend,
  testEmailConnection,
  verifyResendWebhookSignature,
  escapeHtml
};
