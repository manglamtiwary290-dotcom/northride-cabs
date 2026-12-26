# NorthRide Cabs — Deployment, Email, WhatsApp & Backup Guide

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
- `DATABASE_PATH=/var/data/northride.sqlite` *(Attach a Render Persistent Disk mounted at `/var/data` so bookings & outbox jobs survive restarts/redeploys!)*

### Support Contacts
- `SUPPORT_PHONE_PRIMARY=+91 98723 47745`
- `SUPPORT_PHONE_SECONDARY=+91 99887 58566`
- `SUPPORT_WHATSAPP_NUMBER=+916280556037`

### Email Notifications (Resend API)
- `EMAIL_PROVIDER=resend`
- `ADMIN_NOTIFICATION_EMAIL=bimaltiwari472@gmail.com`
- `RESEND_API_KEY=<from https://resend.com/api-keys>`
- `EMAIL_FROM_ADDRESS=bookings@northridecab.in` *(must belong to a verified domain in Resend)*
- `EMAIL_FROM_NAME=NorthRide Cabs`
- `RESEND_WEBHOOK_SECRET=<whsec_... from Resend Webhooks>`

### WhatsApp Business Cloud API (Official Meta API)
- `WHATSAPP_ENABLED=true`
- `WHATSAPP_ACCESS_TOKEN=<permanent System User token from Meta Business Manager>`
- `WHATSAPP_PHONE_NUMBER_ID=<from Meta WhatsApp API Setup>`
- `WHATSAPP_BUSINESS_ACCOUNT_ID=<WABA ID from Meta Business Manager>`
- `WHATSAPP_API_VERSION=v21.0`
- `WHATSAPP_ADMIN_NUMBER=+916280556037`
- `WHATSAPP_TEMPLATE_NEW_BOOKING=northride_new_booking_v1`
- `WHATSAPP_TEMPLATE_LANGUAGE=en`
- `WHATSAPP_APP_SECRET=<Meta App Secret for webhook signature verification>`
- `WHATSAPP_WEBHOOK_VERIFY_TOKEN=<custom random verify token you pick>`
- *(Optional customer opt-in templates)* `WHATSAPP_TEMPLATE_CUSTOMER_CONFIRMED=` and `WHATSAPP_TEMPLATE_CUSTOMER_CANCELLED=`

---

## 2. Resend DNS Setup (SPF, DKIM, DMARC)

1. Sign in to [Resend](https://resend.com) → **Domains → Add Domain → `northridecab.in`**.
2. Add the exact DNS records Resend shows in your DNS provider (Cloudflare/Registrar):
   - **DKIM** (`TXT` record at `resend._domainkey`)
   - **SPF** (`TXT` / `MX` record on `send.northridecab.in`)
   - **DMARC** (`TXT` at `_dmarc.northridecab.in`, e.g. `v=DMARC1; p=none; rua=mailto:bimaltiwari472@gmail.com`)
3. Wait until Resend shows **Verified**.
4. Add webhook endpoint in Resend:
   - URL: `https://northridecab.in/api/webhooks/resend`
   - Events: `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`
   - Copy the signing secret (`whsec_...`) into `RESEND_WEBHOOK_SECRET`.

---

## 3. Meta WhatsApp Cloud API & Utility Template Setup

1. In [Meta for Developers](https://developers.facebook.com/), create a Business App → add **WhatsApp**.
2. Create a **System User** in Meta Business Settings with `whatsapp_business_messaging` and `whatsapp_business_management` permissions, and generate a **permanent token** → set as `WHATSAPP_ACCESS_TOKEN`.
3. In **WhatsApp Manager → Message Templates**, create a **UTILITY** template:
   - **Name:** `northride_new_booking_v1`
   - **Language:** English (`en`)
   - **Body:**
```
NEW BOOKING REQUEST — NORTHRIDE CABS

Booking ID: {{1}}
Customer: {{2}}
Mobile: {{3}}
Pickup: {{4}}
Destination: {{5}}
Date: {{6}}
Time: {{7}}
Trip Type: {{8}}
Vehicle: {{9}}
Estimated Fare: {{10}}
Payment: {{11}}

Status: PENDING ADMIN CONFIRMATION

Please open your NorthRide Admin Dashboard to review and accept this booking.
```
4. Wait until Meta marks `northride_new_booking_v1` as **Approved**.
5. Configure Meta Webhook:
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
- **Persistent Disk Note:** On Render Free Tier (without a persistent disk), local SQLite resets on container restarts. Attach a Persistent Disk at `/var/data` and set `DATABASE_PATH=/var/data/northride.sqlite` for durable production persistence of bookings, status history, and notification outbox jobs.

---

## 5. First Real Test Booking Notification Checklist

1. Set the Render env vars above and wait for deploy to finish.
2. Open `https://northridecab.in/admin.html` and sign in.
3. Go to **Settings** tab → confirm both **Email (Resend API)** and **WhatsApp (Meta Cloud API)** badges show **CONFIGURED**.
4. Click **Test Provider Connection** → verify both report OK.
5. Click **Send Test Email** → confirm email arrives in `bimaltiwari472@gmail.com`.
6. Click **Send Test WhatsApp** → confirm WhatsApp template arrives on `+91 62805 56037`.
7. Check the **Notifications** tab → verify statuses update from `Accepted By Provider` → `Sent` → `Delivered` via webhooks.
8. Submit one safe test booking on `https://northridecab.in/#booking` using your own test mobile number, confirm it arrives in Admin + Email + WhatsApp, then delete the test booking in Admin.
