const crypto = require('crypto');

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

function getEmailEnv() {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const rawFrom = (process.env.EMAIL_FROM_ADDRESS || '').trim();
  return {
    provider: (process.env.EMAIL_PROVIDER || 'resend').toLowerCase().trim(),
    apiKey,
    fromAddress: rawFrom || (apiKey ? 'onboarding@resend.dev' : ''),
    usingDefaultFrom: Boolean(apiKey && !rawFrom),
    fromName: (process.env.EMAIL_FROM_NAME || 'NorthRide Cabs').trim(),
    webhookSecret: (process.env.RESEND_WEBHOOK_SECRET || '').trim(),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'https://northridecab.in').replace(/\/+$/, '')
  };
}

function getEmailConfigStatus(settings = {}) {
  const env = getEmailEnv();
  const missing = [];
  if (!env.apiKey) missing.push('RESEND_API_KEY');
  const adminEmail = (settings.adminEmail || process.env.ADMIN_NOTIFICATION_EMAIL || '').trim();
  if (!adminEmail) missing.push('ADMIN_NOTIFICATION_EMAIL');

  return {
    provider: env.provider,
    configured: Boolean(env.apiKey && env.fromAddress),
    hasApiKey: Boolean(env.apiKey),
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
      <td style="padding:10px 14px;border-bottom:1px solid #E6E1DA;color:#524B4F;font-size:13px;font-weight:600;width:40%;vertical-align:top;">${escapeHtml(label)}</td>
      <td style="padding:10px 14px;border-bottom:1px solid #E6E1DA;color:#1F1A1E;font-size:14px;vertical-align:top;">${valueHtml}</td>
    </tr>`;

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#FAF8F5;font-family:Arial,Helvetica,sans-serif;color:#1F1A1E;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#FAF8F5;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#FFFFFF;border:1px solid #E6E1DA;border-top:4px solid #F59E0B;border-radius:14px;overflow:hidden;">
        <tr>
          <td style="background:#6D3B5E;padding:22px 24px;color:#FFFFFF;">
            <div style="font-size:21px;font-weight:800;letter-spacing:-0.3px;">NorthRide <span style="color:#F59E0B;">Cabs</span></div>
            <div style="font-size:12px;opacity:0.9;margin-top:4px;">Chandigarh &bull; North India &bull; Booking Desk Alert</div>
          </td>
        </tr>
        <tr>
          <td style="background:#F6EFF4;border-bottom:1px solid #C9D8C9;padding:13px 24px;color:#6D3B5E;font-size:13px;font-weight:700;text-align:center;">
            NEW BOOKING RECEIVED &mdash; STATUS: PENDING
          </td>
        </tr>
        <tr>
          <td style="padding:20px 24px 8px;">
            <p style="margin:0 0 14px;font-size:14px;color:#3F383D;line-height:1.5;">
              A new taxi booking request has been saved. Please open your Admin Dashboard to review availability and confirm or reject this ride.
            </p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E6E1DA;border-radius:10px;overflow:hidden;border-collapse:collapse;">
              ${row('Booking Reference', `<b style="font-family:monospace;font-size:15px;color:#6D3B5E;">${escapeHtml(booking.reference)}</b>`)}
              ${row('Booking Status', '<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:#F5EFE2;color:#7A5A1E;border:1px solid #F59E0B;font-size:12px;font-weight:700;">PENDING CONFIRMATION</span>')}
              ${row('Customer Name', `<b>${escapeHtml(booking.name)}</b>`)}
              ${row('Customer Mobile', `<a href="tel:${escapeHtml(phoneHref)}" style="color:#6D3B5E;font-weight:700;text-decoration:none;">${escapeHtml(booking.phone)}</a>`)}
              ${row('Customer Email', escapeHtml(emailDisplay))}
              ${row('Preferred Contact', escapeHtml(preferredContact) + (Number(booking.whatsapp_opt_in) === 1 ? ' &bull; <span style="color:#6D3B5E;font-weight:600;">WhatsApp Opt-in</span>' : ''))}
              ${row('Trip Type', escapeHtml(booking.trip_type))}
              ${row('Pickup Location', `<b>${escapeHtml(booking.pickup)}</b>`)}
              ${row('Destination', `<b>${escapeHtml(booking.dropoff)}</b>`)}
              ${row('Journey Date', escapeHtml(booking.pickup_date))}
              ${booking.return_date ? row('Return Date', escapeHtml(booking.return_date)) : ''}
              ${row('Pickup Time', escapeHtml(booking.pickup_time))}
              ${row('Vehicle Selection', escapeHtml(vehicleLabel))}
              ${row('Passengers', escapeHtml(passengersDisplay))}
              ${row('Estimated Distance', escapeHtml(distanceText))}
              ${row('Fare Breakdown', `<b>${escapeHtml(fareText)}</b><br><span style="font-size:11.5px;color:#524B4F;">Tolls, parking, state taxes &amp; night allowance extra at actuals.</span>`)}
              ${row('Payment Preference', escapeHtml(booking.payment_method))}
              ${row('Customer Instructions', escapeHtml(notesDisplay))}
              ${row('Submission Time', escapeHtml(submittedAt))}
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 24px 26px;text-align:center;">
            <a href="${escapeHtml(dashboardLink)}" style="display:inline-block;background:#6D3B5E;color:#FFFFFF;text-decoration:none;font-weight:700;font-size:14px;padding:12px 26px;border-radius:8px;margin:4px;">Review in Admin Dashboard &rarr;</a>
            <a href="tel:${escapeHtml(phoneHref)}" style="display:inline-block;background:#F6EFF4;color:#6D3B5E;text-decoration:none;font-weight:700;font-size:14px;padding:12px 22px;border-radius:8px;margin:4px;border:1px solid #C9D8C9;">Call Customer</a>
            <p style="margin:16px 0 0;font-size:12px;color:#524B4F;">This booking is pending until an authorized admin presses Confirm Ride.</p>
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
  let bannerBg = '#6D3B5E';
  let intro = `Your booking request (${booking.reference}) status has been updated to ${status}.`;

  if (isConfirmed) {
    headline = 'YOUR RIDE IS CONFIRMED — NORTHRIDE CABS';
    bannerBg = '#6D3B5E';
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
  const reasonLine = reason ? `\nNote/Reason: ${reason}` : '';
  const text = [
    headline,
    '',
    `Hello ${booking.name},`,
    intro,
    reasonLine,
    '',
    `Booking Reference: ${booking.reference}`,
    `Booking Status: ${status.toUpperCase()}`,
    `Pickup Location: ${booking.pickup}`,
    `Drop Location: ${booking.dropoff}`,
    `Journey Date: ${booking.pickup_date}`,
    ...(booking.return_date ? [`Return Date: ${booking.return_date}`] : []),
    `Pickup Time: ${booking.pickup_time}`,
    `Vehicle: ${vehicleLabel}`,
    `Passengers: ${booking.passenger_count || 1}`,
    `${isConfirmed ? 'Confirmed Fare' : 'Estimated Fare'}: ${fareText}`,
    '',
    `For assistance, call ${supportPhone}`
  ].join('\n');

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#FAF8F5;font-family:Arial,Helvetica,sans-serif;color:#1F1A1E;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="580" cellspacing="0" cellpadding="0" style="max-width:580px;width:100%;background:#FFFFFF;border:1px solid #E6E1DA;border-top:4px solid #F59E0B;border-radius:14px;overflow:hidden;">
        <tr><td style="background:#6D3B5E;padding:20px 24px;color:#FFFFFF;font-size:20px;font-weight:800;">NorthRide <span style="color:#F59E0B;">Cabs</span></td></tr>
        <tr><td style="background:${bannerBg};padding:11px 24px;color:#FFFFFF;font-size:12.5px;font-weight:700;text-align:center;letter-spacing:0.5px;">${escapeHtml(headline)}</td></tr>
        <tr><td style="padding:22px 24px;">
          <p style="margin:0 0 12px;font-size:14px;">Hello <b>${escapeHtml(booking.name)}</b>,</p>
          <p style="margin:0 0 14px;font-size:14px;color:#3F383D;line-height:1.55;">${escapeHtml(intro)}</p>
          ${reason ? `<p style="margin:0 0 14px;padding:10px 14px;background:#FAF8F5;border:1px solid #E6E1DA;border-radius:8px;font-size:13px;color:#1F1A1E;"><b>Note / Reason:</b> ${escapeHtml(reason)}</p>` : ''}
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E6E1DA;border-radius:8px;border-collapse:collapse;font-size:13px;">
            <tr><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;color:#524B4F;">Booking Reference</td><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;"><b>${escapeHtml(booking.reference)}</b></td></tr>
            <tr><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;color:#524B4F;">Status</td><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;"><b>${escapeHtml(status.toUpperCase())}</b></td></tr>
            <tr><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;color:#524B4F;">Route</td><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;">${escapeHtml(booking.pickup)} &rarr; ${escapeHtml(booking.dropoff)}</td></tr>
            <tr><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;color:#524B4F;">Journey Date &amp; Time</td><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;">${escapeHtml(booking.pickup_date)}${booking.return_date ? ` (Return: ${escapeHtml(booking.return_date)})` : ''} at ${escapeHtml(booking.pickup_time)}</td></tr>
            <tr><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;color:#524B4F;">Vehicle &amp; Passengers</td><td style="padding:9px 12px;border-bottom:1px solid #E6E1DA;">${escapeHtml(vehicleLabel)} &bull; ${escapeHtml(booking.passenger_count || 1)} pax</td></tr>
            <tr><td style="padding:9px 12px;color:#524B4F;">${isConfirmed ? 'Confirmed Fare' : 'Estimated Fare'}</td><td style="padding:9px 12px;"><b>${escapeHtml(fareText)}</b></td></tr>
          </table>
          <p style="margin:18px 0 0;font-size:13px;color:#524B4F;">For assistance, contact <a href="tel:${escapeHtml(supportHref)}" style="color:#6D3B5E;font-weight:700;">${escapeHtml(supportPhone)}</a></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, html, text };
}

function buildFailedNotificationAlertEmail(failedJob, bookingRef, adminUrl) {
  const baseUrl = (adminUrl || getEmailEnv().publicBaseUrl).replace(/\/+$/, '');
  const now = formatIstTimestamp(new Date().toISOString());
  const subject = `ALERT: Notification Delivery Failed — ${bookingRef || 'NorthRide Cabs'}`;
  const text = [
    'NORTHRIDE CABS — FAILED NOTIFICATION ALERT',
    `Channel: ${String(failedJob.channel || '').toUpperCase()}`,
    `Booking Reference: ${bookingRef || 'N/A'}`,
    `Event Type: ${failedJob.event_type}`,
    `Attempts: ${failedJob.attempt_count}`,
    `Error Code: ${failedJob.last_error_code || 'UNKNOWN'}`,
    `Error Details: ${failedJob.last_error_message || 'Delivery failed'}`,
    `Time: ${now}`,
    '',
    `Please open Admin Dashboard -> Notifications to review or retry: ${baseUrl}/admin.html`
  ].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;background:#FFFFFF;border:1px solid #E6E1DA;border-top:4px solid #991B1B;border-radius:12px;">
    <h2 style="margin:0 0 12px;color:#991B1B;">Notification Delivery Alert</h2>
    <p style="color:#1F1A1E;font-size:14px;">A notification job reached <b>Permanently Failed</b> status and requires review.</p>
    <p style="background:#FAF8F5;padding:12px 14px;border-radius:8px;font-size:13px;line-height:1.6;">
      <b>Booking Reference:</b> ${escapeHtml(bookingRef || 'N/A')}<br>
      <b>Channel:</b> ${escapeHtml(String(failedJob.channel || '').toUpperCase())}<br>
      <b>Event:</b> ${escapeHtml(failedJob.event_type)}<br>
      <b>Error:</b> ${escapeHtml(failedJob.last_error_code || '')} — ${escapeHtml(failedJob.last_error_message || '')}<br>
      <b>Time:</b> ${escapeHtml(now)}
    </p>
    <a href="${escapeHtml(baseUrl)}/admin.html" style="display:inline-block;background:#6D3B5E;color:#FFFFFF;text-decoration:none;padding:10px 20px;border-radius:8px;font-weight:700;font-size:13px;">Open Notifications Tab &rarr;</a>
  </div>`;
  return { subject, html, text };
}

function buildTestEmail(recipient, adminUrl) {
  const baseUrl = (adminUrl || getEmailEnv().publicBaseUrl).replace(/\/+$/, '');
  const now = formatIstTimestamp(new Date().toISOString());
  const subject = 'NorthRide Cabs — Test Email Notification';
  const text = `This is a test email from NorthRide Cabs (${baseUrl}). Sent at ${now}. If you received this email, your Resend notification channel is working.`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #E6E1DA;border-top:4px solid #F59E0B;border-radius:12px;background:#FFFFFF;">
    <h2 style="margin-top:0;color:#6D3B5E;">NorthRide <span style="color:#F59E0B;">Cabs</span> — Test Email</h2>
    <p style="color:#1F1A1E;">This test notification confirms that your email provider accepted the request for <b>${escapeHtml(recipient)}</b>.</p>
    <p style="color:#524B4F;font-size:13px;">Sent: ${escapeHtml(now)}<br>Dashboard: <a href="${escapeHtml(baseUrl)}/admin.html" style="color:#6D3B5E;">${escapeHtml(baseUrl)}/admin.html</a></p>
  </div>`;
  return { subject, html, text };
}

async function sendEmail({ to, subject, html, text, idempotencyKey }) {
  const env = getEmailEnv();

  if (!env.apiKey || !env.fromAddress) {
    return {
      ok: false,
      provider: env.provider,
      retryable: false,
      errorCode: 'CONFIG_MISSING',
      errorMessage: 'Email provider credentials are not configured (RESEND_API_KEY / EMAIL_FROM_ADDRESS).'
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

  try {
    const headers = {
      'Authorization': `Bearer ${env.apiKey}`,
      'Content-Type': 'application/json'
    };
    if (idempotencyKey) {
      headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 255);
    }

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        from: `${env.fromName} <${env.fromAddress}>`,
        to: [to],
        subject,
        html,
        text
      }),
      signal: AbortSignal.timeout(15000)
    });

    const data = await res.json().catch(() => ({}));

    if (res.ok && data && data.id) {
      return { ok: true, provider: 'resend', messageId: data.id };
    }

    const retryable = res.status === 429 || res.status >= 500;
    const rawMsg = data?.message || data?.error?.message || `HTTP ${res.status}`;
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

async function testEmailConnection() {
  const env = getEmailEnv();
  if (!env.apiKey) {
    return {
      ok: false,
      configured: false,
      provider: env.provider,
      message: 'RESEND_API_KEY is not configured.'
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
          : 'Connected to Resend. No verified domains found yet.'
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

  const expectedSig = crypto
    .createHmac('sha256', rawKey)
    .update(signedContent, 'utf8')
    .digest('base64');

  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const candidates = String(svixSignature).split(' ').map(part => {
    const idx = part.indexOf(',');
    return idx >= 0 ? part.slice(idx + 1) : part;
  });

  for (const sig of candidates) {
    const sigBuf = Buffer.from(sig, 'utf8');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return { ok: true, eventId: svixId };
    }
  }

  return { ok: false, code: 'INVALID_SIGNATURE', reason: 'Webhook signature mismatch.' };
}

module.exports = {
  getEmailConfigStatus,
  buildOwnerNewBookingEmail,
  buildCustomerStatusEmail,
  buildFailedNotificationAlertEmail,
  buildTestEmail,
  sendEmail,
  testEmailConnection,
  verifyResendWebhookSignature,
  sanitizeErrorText
};
