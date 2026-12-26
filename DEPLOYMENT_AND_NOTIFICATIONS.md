# NorthRide Cabs — Deployment, Email, WhatsApp Templates & Backup Guide

Hosting Platform Detected: **Render** (Node.js Web Service, `npm start` → `node server.js`, canonical domain `https://northridecab.in/`).

---

## 1. Environment Variables to Set in Render Dashboard

Go to **Render Dashboard → Your Service → Environment → Add Environment Variable**:

### Core & Security
- `NODE_ENV=production`
- `TRUST_PROXY=1`
- `PUBLIC_BASE_URL=https://northridecab.in`
- `SESSION_SECRET=<generate 64+ random hex chars>`
- `ADMIN_USERNAME=owner`
- `ADMIN_PASSWORD=<strong unique 12+ char password>`
- `DATABASE_PATH=/var/data/northride.sqlite` *(Attach a Render Persistent Disk mounted at `/var/data` so bookings, recipients & outbox jobs survive restarts/redeploys!)*

### Support Contacts
- `SUPPORT_PHONE_PRIMARY=+91 98723 47745`
- `SUPPORT_PHONE_SECONDARY=+91 99887 58566`
- `SUPPORT_WHATSAPP_NUMBER=<your-owner-whatsapp-e164>`

### 0. FREE Instant Background Phone/Laptop Alerts (Zero API Keys Required!)
1. Open `https://northridecab.in/admin.html` on your phone (Chrome/Safari) or laptop and sign in.
2. Tap **Enable Background Phone/Laptop Alerts** → allow Notifications.
3. Tap **Send Test Push** to confirm lockscreen notifications work immediately — even when the website is closed!
*(VAPID keys are auto-generated and saved in your database automatically.)*

### Email Notifications (Resend API — 1-Key Setup!)
- `EMAIL_PROVIDER=resend`
- `ADMIN_NOTIFICATION_EMAIL=<your-owner-email>` *(initial primary recipient seed — more can be added inside Admin Panel → Settings)*
- `RESEND_API_KEY=<from https://resend.com/api-keys>`
- `EMAIL_FROM_ADDRESS=bookings@northridecab.in` *(Optional! If left blank, automatically uses `onboarding@resend.dev` for instant owner email alerts with zero DNS setup.)*
- `EMAIL_FROM_NAME=NorthRide Cabs`
- `RESEND_WEBHOOK_SECRET=<whsec_... from Resend Webhooks>`

### WhatsApp Business Cloud API (Official Meta API)
- `WHATSAPP_ENABLED=true`
- `WHATSAPP_ACCESS_TOKEN=<permanent System User token from Meta Business Manager>`
- `WHATSAPP_PHONE_NUMBER_ID=<from Meta WhatsApp API Setup>`
- `WHATSAPP_BUSINESS_ACCOUNT_ID=<WABA ID from Meta Business Manager>`
- `WHATSAPP_API_VERSION=v21.0`
- `WHATSAPP_ADMIN_NUMBER=<your-owner-whatsapp-e164>` *(initial primary recipient seed — more can be added inside Admin Panel → Settings)*
- `WHATSAPP_TEMPLATE_LANGUAGE=en`
- `WHATSAPP_TEMPLATE_NEW_BOOKING=northride_new_booking_v1`
- `WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED=northride_ride_confirmed_v1`
- `WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED=northride_booking_update_v1`
- `WHATSAPP_APP_SECRET=<Meta App Secret for webhook signature verification>`
- `WHATSAPP_WEBHOOK_VERIFY_TOKEN=<custom random verify token you pick>`

### Optional SMS Fallback (Twilio)
- `TWILIO_ACCOUNT_SID=`
- `TWILIO_AUTH_TOKEN=`
- `TWILIO_PHONE_NUMBER=`
*(If configured, automatically sends an SMS fallback when a customer's `CONFIRM RIDE` WhatsApp message fails permanently, while keeping the WhatsApp job honestly marked as `Permanently Failed`.)*

---

## 2. Resend DNS Setup (SPF, DKIM, DMARC)

1. Sign in to [Resend](https://resend.com) → **Domains → Add Domain → `northridecab.in`**.
2. Add the exact DNS records Resend shows in your DNS provider (Cloudflare/Registrar):
   - **DKIM** (`TXT` record at `resend._domainkey`)
   - **SPF** (`TXT` / `MX` record on `send.northridecab.in`)
   - **DMARC** (`TXT` at `_dmarc.northridecab.in`, e.g. `v=DMARC1; p=none; rua=mailto:<your-owner-email>`)
3. Wait until Resend shows **Verified**.
4. Add webhook endpoint in Resend:
   - URL: `https://northridecab.in/api/webhooks/resend`
   - Events: `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`
   - Copy the signing secret (`whsec_...`) into `RESEND_WEBHOOK_SECRET`.

---

## 3. Meta WhatsApp Cloud API — 3 Required Utility Templates

In [Meta for Developers](https://developers.facebook.com/) → Business App → **WhatsApp**, generate a permanent **System User** token (`whatsapp_business_messaging`, `whatsapp_business_management`). Then in **WhatsApp Manager → Message Templates**, create these **3 UTILITY templates** in English (`en`):

### Template 1: `northride_new_booking_v1` (Owner Alert — 11 params)
```
NEW BOOKING RECEIVED — NORTHRIDE CABS

Booking Reference: {{1}}
Customer Name: {{2}}
Customer Mobile: {{3}}
Pickup Location: {{4}}
Destination: {{5}}
Journey Date: {{6}}
Pickup Time: {{7}}
Trip Type: {{8}}
Vehicle Category: {{9}}
Estimated Fare: {{10}}
Payment: {{11}}

Booking Status: PENDING
Please open the Admin Dashboard to review and confirm this booking.
```

### Template 2: `northride_ride_confirmed_v1` (Customer Confirmation — 10 params)
```
Hello {{1}},

Your taxi ride with NORTHRIDE CABS has been successfully CONFIRMED!

Your Booking Details:
Booking Reference: {{2}}
Pickup Location: {{3}}
Drop Location: {{4}}
Journey Date: {{5}}
Pickup Time: {{6}}
Vehicle Category: {{7}}
Passengers: {{8}}
Confirmed Fare: {{9}}
Booking Status: CONFIRMED

Thank you for choosing NorthRide Cabs!
For assistance, contact us at {{10}}.
We look forward to serving you.
```

### Template 3: `northride_booking_update_v1` (Customer Reject / Cancel Update — 5 params)
```
Hello {{1}},

Update regarding your NorthRide Cabs booking {{2}}:

Status: {{3}}
Note: {{4}}

For assistance or to rebook, call us at {{5}}.
```

### Meta Webhook Setup
- Callback URL: `https://northridecab.in/api/webhooks/whatsapp`
- Verify Token: exact value of `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
- Subscribe to field: **`messages`**

---

## 4. Database Backup & Restore Procedure

- **Manual Backup:**
  ```bash
  node scripts/backup-db.js
  ```
  Saves a consistent SQLite snapshot into `backups/northride-backup-<timestamp>.sqlite`.
- **Restore from Backup:**
  ```bash
  node scripts/restore-db.js backups/<filename>.sqlite
  ```
  Automatically takes a pre-restore safety snapshot of the active DB before restoring.

---

## 5. Multi-Recipient Notification Management (No Code Changes)

1. Sign in to `https://northridecab.in/admin.html`.
2. Go to **Settings → Notification Management**.
3. Add multiple Email addresses & international WhatsApp numbers, toggle enabled/disabled, choose primary, delete old ones, and send individual test alerts.
4. Toggle the 8 event switches (`New booking`, `Confirmed ride`, `Rejected booking`, `Cancelled booking`, `Failed notification alert`).
5. **Important:** Provider API keys (`RESEND_API_KEY`, `WHATSAPP_ACCESS_TOKEN`) are always stored securely in Render environment variables — never in the frontend or database.

---

## 6. First Real Test Booking Verification Checklist

1. Set the Render env vars above and confirm all 3 Meta templates show **Approved** + Resend domain shows **Verified**.
2. Open `https://northridecab.in/admin.html` → **Settings** → verify both provider badges show **CONFIGURED**.
3. Click **Test Provider Connection** → verify both report OK.
4. Click **Test** next to your Email and WhatsApp recipient rows → confirm real receipt on `<your-owner-email>` and `<your-owner-whatsapp-e164>`.
5. Submit one safe test booking through the **3-Step Booking Wizard** on `https://northridecab.in/#booking` using your own test mobile number (check WhatsApp consent).
6. Confirm owner alerts arrive, then press **CONFIRM RIDE** in Admin and verify the customer WhatsApp confirmation arrives at the submitted mobile number.
7. Check the **Notifications** tab to confirm webhook statuses advance to `Delivered`/`Read`.
8. Delete the test booking afterwards.
