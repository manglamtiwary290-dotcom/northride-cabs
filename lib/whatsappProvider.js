const crypto = require('crypto');

function sanitizeErrorText(text, secrets = []) {
  let out = String(text || 'Unknown WhatsApp provider error').slice(0, 400);
  for (const s of secrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/EAA[A-Za-z0-9]+/g, '[REDACTED_TOKEN]');
  return out;
}

function formatE164(phone) {
  if (!phone) return '';
  const trimmed = String(phone).trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  // Explicit international E.164 (e.g. +14155552671, +447911123456, +919876543210)
  if (trimmed.startsWith('+') && digits.length >= 8 && digits.length <= 15) {
    return `+${digits}`;
  }
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  return '';
}

function toWhatsAppDigits(phone) {
  const e164 = formatE164(phone);
  return e164 ? e164.slice(1) : '';
}

function cleanTemplateParam(val, maxLen = 200) {
  const s = String(val ?? 'N/A')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return (s || 'N/A').slice(0, maxLen);
}

function getWhatsAppEnv() {
  return {
    enabled: String(process.env.WHATSAPP_ENABLED || 'true').toLowerCase() !== 'false',
    accessToken: (process.env.WHATSAPP_ACCESS_TOKEN || '').trim(),
    phoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
    businessAccountId: (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim(),
    apiVersion: (process.env.WHATSAPP_API_VERSION || 'v21.0').trim(),
    adminNumber: (process.env.WHATSAPP_ADMIN_NUMBER || '').trim(),
    templateNewBooking: (process.env.WHATSAPP_TEMPLATE_NEW_BOOKING || 'northride_new_booking_v1').trim(),
    templateLanguage: (process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en').trim(),
    templateCustomerConfirmed: (process.env.WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED || 'northride_ride_confirmed_v1').trim(),
    templateCustomerCancelled: (process.env.WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED || 'northride_booking_update_v1').trim(),
    appSecret: (process.env.WHATSAPP_APP_SECRET || '').trim(),
    verifyToken: (process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim()
  };
}

function getWhatsAppConfigStatus(settings = {}) {
  const env = getWhatsAppEnv();
  const missing = [];
  if (!env.accessToken) missing.push('WHATSAPP_ACCESS_TOKEN');
  if (!env.phoneNumberId) missing.push('WHATSAPP_PHONE_NUMBER_ID');
  const adminNumber = (settings.adminWhatsApp || env.adminNumber || '').trim();
  if (!adminNumber) missing.push('WHATSAPP_ADMIN_NUMBER');

  return {
    enabled: env.enabled,
    configured: Boolean(env.enabled && env.accessToken && env.phoneNumberId),
    hasAccessToken: Boolean(env.accessToken),
    hasPhoneNumberId: Boolean(env.phoneNumberId),
    hasBusinessAccountId: Boolean(env.businessAccountId),
    apiVersion: env.apiVersion,
    templateNewBooking: env.templateNewBooking,
    templateCustomerConfirmed: env.templateCustomerConfirmed,
    templateCustomerCancelled: env.templateCustomerCancelled,
    templateLanguage: env.templateLanguage,
    templateCustomerConfirmedConfigured: Boolean(env.templateCustomerConfirmed),
    templateCustomerCancelledConfigured: Boolean(env.templateCustomerCancelled),
    hasWebhookSecret: Boolean(env.appSecret),
    hasVerifyToken: Boolean(env.verifyToken),
    adminNumberConfigured: Boolean(adminNumber),
    missing
  };
}

function formatVehicleParam(booking) {
  if (booking.selected_car_name && booking.car_category && !booking.selected_car_name.toLowerCase().includes(booking.car_category.toLowerCase())) {
    return `${booking.selected_car_name} (${booking.car_category})`;
  }
  return booking.selected_car_name || booking.car_category || 'Sedan';
}

/**
 * Owner New Booking Utility Template: northride_new_booking_v1 (11 params)
 * {{1}} Booking Reference, {{2}} Customer Name, {{3}} Customer Mobile,
 * {{4}} Pickup Location, {{5}} Destination, {{6}} Trip Type,
 * {{7}} Journey Date (+ Return Date if Round Trip), {{8}} Pickup Time,
 * {{9}} Vehicle Category/Model, {{10}} Passengers, {{11}} Estimated Fare
 */
function buildNewBookingTemplateParams(booking) {
  const fareText = booking.estimated_fare != null && Number.isFinite(Number(booking.estimated_fare))
    ? `₹${Number(booking.estimated_fare).toLocaleString('en-IN')}`
    : 'On request';
  const dateText = booking.return_date
    ? `${booking.pickup_date} (Return: ${booking.return_date})`
    : booking.pickup_date;

  return [
    cleanTemplateParam(booking.reference, 40),
    cleanTemplateParam(booking.name, 80),
    cleanTemplateParam(booking.phone, 25),
    cleanTemplateParam(booking.pickup, 100),
    cleanTemplateParam(booking.dropoff, 100),
    cleanTemplateParam(booking.trip_type, 40),
    cleanTemplateParam(dateText, 45),
    cleanTemplateParam(booking.pickup_time, 15),
    cleanTemplateParam(formatVehicleParam(booking), 60),
    cleanTemplateParam(String(booking.passenger_count || 1), 10),
    cleanTemplateParam(fareText, 40)
  ];
}

/**
 * Customer Ride Confirmed Utility Template: northride_ride_confirmed_v1 (10 params)
 * {{1}} Customer Name, {{2}} Booking Reference, {{3}} Pickup Location,
 * {{4}} Drop Location, {{5}} Journey Date, {{6}} Pickup Time,
 * {{7}} Vehicle Category/Model, {{8}} Passengers, {{9}} Confirmed Fare,
 * {{10}} Business Support Phone
 */
function buildCustomerConfirmedTemplateParams(booking, supportPhone = '+91 98723 47745') {
  const rawFare = booking.confirmed_fare != null && Number.isFinite(Number(booking.confirmed_fare))
    ? Number(booking.confirmed_fare)
    : (booking.estimated_fare != null && Number.isFinite(Number(booking.estimated_fare)) ? Number(booking.estimated_fare) : null);
  const fareText = rawFare != null ? `₹${rawFare.toLocaleString('en-IN')}` : 'As confirmed by booking desk';
  const dateText = booking.return_date
    ? `${booking.pickup_date} (Return: ${booking.return_date})`
    : booking.pickup_date;

  return [
    cleanTemplateParam(booking.name, 80),
    cleanTemplateParam(booking.reference, 40),
    cleanTemplateParam(booking.pickup, 100),
    cleanTemplateParam(booking.dropoff, 100),
    cleanTemplateParam(dateText, 45),
    cleanTemplateParam(booking.pickup_time, 15),
    cleanTemplateParam(formatVehicleParam(booking), 60),
    cleanTemplateParam(String(booking.passenger_count || 1), 10),
    cleanTemplateParam(fareText, 40),
    cleanTemplateParam(supportPhone, 25)
  ];
}

/**
 * Customer Rejected / Cancelled Update Template: northride_booking_update_v1 (5 params)
 * {{1}} Customer Name, {{2}} Booking Reference, {{3}} Status,
 * {{4}} Reason / Note, {{5}} Support Phone
 */
function buildCustomerUpdateTemplateParams(booking, status, reason, supportPhone = '+91 98723 47745') {
  return [
    cleanTemplateParam(booking.name, 80),
    cleanTemplateParam(booking.reference, 40),
    cleanTemplateParam(String(status || '').toUpperCase(), 25),
    cleanTemplateParam(reason || 'Please contact us for assistance', 140),
    cleanTemplateParam(supportPhone, 25)
  ];
}

function buildNewBookingTemplateComponents(booking) {
  return [
    {
      type: 'body',
      parameters: buildNewBookingTemplateParams(booking).map(text => ({ type: 'text', text }))
    }
  ];
}

function mapMetaError(httpStatus, errorObj, token) {
  const code = Number(errorObj?.code || 0);
  const rawMessage = errorObj?.error_user_msg || errorObj?.message || `Meta API HTTP ${httpStatus}`;
  const sanitized = sanitizeErrorText(rawMessage, [token]);

  if (code === 190) {
    return { errorCode: 'TOKEN_EXPIRED', errorMessage: sanitized, retryable: false };
  }
  if (code === 132000 || code === 132001 || code === 132012 || code === 132005) {
    return {
      errorCode: 'TEMPLATE_ERROR',
      errorMessage: `Template rejected/missing (${code}): ${sanitized}. Ensure template is approved in Meta Business Manager.`,
      retryable: false
    };
  }
  if (code === 131026 || code === 131047) {
    return { errorCode: `META_${code}`, errorMessage: sanitized, retryable: false };
  }
  if (httpStatus === 429 || code === 4 || code === 80007 || code === 130429 || code === 131048 || httpStatus >= 500) {
    return { errorCode: code ? `META_${code}` : `HTTP_${httpStatus}`, errorMessage: sanitized, retryable: true };
  }
  return { errorCode: code ? `META_${code}` : `HTTP_${httpStatus}`, errorMessage: sanitized, retryable: false };
}

async function sendTemplateMessage({ to, templateName, languageCode, parameters }) {
  const env = getWhatsAppEnv();

  if (!env.enabled) {
    return {
      ok: false,
      provider: 'meta_whatsapp_cloud',
      retryable: false,
      errorCode: 'WHATSAPP_DISABLED',
      errorMessage: 'WhatsApp notifications are disabled (WHATSAPP_ENABLED=false).'
    };
  }

  if (!env.accessToken || !env.phoneNumberId) {
    return {
      ok: false,
      provider: 'meta_whatsapp_cloud',
      retryable: false,
      errorCode: 'CONFIG_MISSING',
      errorMessage: 'Meta WhatsApp Cloud API credentials are not configured (WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID).'
    };
  }

  const recipientDigits = toWhatsAppDigits(to);
  if (!recipientDigits) {
    return {
      ok: false,
      provider: 'meta_whatsapp_cloud',
      retryable: false,
      errorCode: 'INVALID_RECIPIENT',
      errorMessage: 'Recipient WhatsApp phone number is not valid E.164 format.'
    };
  }

  const tplName = (templateName || env.templateNewBooking || '').trim();
  const lang = (languageCode || env.templateLanguage || 'en').trim();
  if (!tplName) {
    return {
      ok: false,
      provider: 'meta_whatsapp_cloud',
      retryable: false,
      errorCode: 'TEMPLATE_MISSING',
      errorMessage: 'WhatsApp template name is not configured.'
    };
  }

  const bodyParams = Array.isArray(parameters)
    ? parameters.map(p => ({ type: 'text', text: cleanTemplateParam(p) }))
    : [];

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: recipientDigits,
    type: 'template',
    template: {
      name: tplName,
      language: { code: lang },
      ...(bodyParams.length ? { components: [{ type: 'body', parameters: bodyParams }] } : {})
    }
  };

  const url = `https://graph.facebook.com/${env.apiVersion}/${env.phoneNumberId}/messages`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });

    const data = await res.json().catch(() => ({}));

    if (res.ok && data?.messages?.[0]?.id) {
      return {
        ok: true,
        provider: 'meta_whatsapp_cloud',
        messageId: data.messages[0].id
      };
    }

    const mapped = mapMetaError(res.status, data?.error, env.accessToken);
    return {
      ok: false,
      provider: 'meta_whatsapp_cloud',
      ...mapped
    };
  } catch (err) {
    return {
      ok: false,
      provider: 'meta_whatsapp_cloud',
      retryable: true,
      errorCode: err.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: sanitizeErrorText(err.message, [env.accessToken])
    };
  }
}

async function testWhatsAppConnection() {
  const env = getWhatsAppEnv();
  if (!env.enabled) {
    return { ok: false, configured: false, provider: 'meta_whatsapp_cloud', message: 'WhatsApp is disabled via WHATSAPP_ENABLED=false.' };
  }
  if (!env.accessToken || !env.phoneNumberId) {
    return {
      ok: false,
      configured: false,
      provider: 'meta_whatsapp_cloud',
      message: 'WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID is not configured.'
    };
  }

  const url = `https://graph.facebook.com/${env.apiVersion}/${env.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${env.accessToken}` },
      signal: AbortSignal.timeout(10000)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return {
        ok: true,
        configured: true,
        provider: 'meta_whatsapp_cloud',
        status: res.status,
        message: `Connected: ${data.verified_name || 'WhatsApp Business'} (${data.display_phone_number || env.phoneNumberId}) — Quality: ${data.quality_rating || 'UNKNOWN'}`
      };
    }
    const mapped = mapMetaError(res.status, data?.error, env.accessToken);
    return {
      ok: false,
      configured: true,
      provider: 'meta_whatsapp_cloud',
      status: res.status,
      errorCode: mapped.errorCode,
      message: mapped.errorMessage
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      provider: 'meta_whatsapp_cloud',
      message: sanitizeErrorText(err.message, [env.accessToken])
    };
  }
}

function verifyWhatsAppWebhookSignature(rawBodyBuffer, signatureHeader, appSecret) {
  const secret = (appSecret || getWhatsAppEnv().appSecret || '').trim();
  if (!secret) {
    return { ok: false, code: 'SECRET_MISSING', reason: 'WHATSAPP_APP_SECRET is not configured.' };
  }
  if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) {
    return { ok: false, code: 'HEADERS_MISSING', reason: 'Missing or malformed X-Hub-Signature-256 header.' };
  }

  const bodyBuf = Buffer.isBuffer(rawBodyBuffer)
    ? rawBodyBuffer
    : Buffer.from(String(rawBodyBuffer || ''), 'utf8');

  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
  const provided = String(signatureHeader).trim();
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');

  if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: true };
  }

  return { ok: false, code: 'INVALID_SIGNATURE', reason: 'Invalid X-Hub-Signature-256 signature.' };
}

module.exports = {
  formatE164,
  toWhatsAppDigits,
  cleanTemplateParam,
  getWhatsAppEnv,
  getWhatsAppConfigStatus,
  buildNewBookingTemplateParams,
  buildCustomerConfirmedTemplateParams,
  buildCustomerUpdateTemplateParams,
  buildNewBookingTemplateComponents,
  sendTemplateMessage,
  testWhatsAppConnection,
  verifyWhatsAppWebhookSignature,
  sanitizeErrorText
};
