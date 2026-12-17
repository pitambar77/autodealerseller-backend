# Setting up AutoDealer's services

Everything here is configured in the API's `.env` file (copy `.env.example`). Restart the API after a change.

When you're done, check everything in one go:

```bash
npm run check:services                                   # status + a test upload
npm run check:services -- --sms +255712345678 --email you@yourdomain.co.tz
```

Admins can see the same status, and send a test SMS or email, in **Admin → Configuration → Connected services**.

| Service | Development | Production |
|---|---|---|
| Photos & documents | `STORAGE_DRIVER=local` (files in `uploads/`) | `STORAGE_DRIVER=cloudinary` |
| SMS (sign-in codes, enquiry alerts, replies to guests) | `SMS_PROVIDER=console` (printed in the log) | `beem`, `africastalking` or `twilio` |
| Email (enquiry alerts, replies) | `EMAIL_PROVIDER=console` (printed in the log) | `smtp` |
| Live updates (chat, notifications) | built in | built in (one server) or `REDIS_URL` (several servers) |
| Payments | `PAYMENT_PROVIDER=mock`, or `pesapal` / `azampay` in sandbox | `pesapal`, `selcom`, `azampay`, or several (e.g. `pesapal,selcom`), live |

---

## 1. Cloudinary (photos and documents)

1. Create an account at <https://cloudinary.com> (the free plan is enough to start).
2. In the Cloudinary console open **Dashboard** (or **Settings → API Keys**) and copy the **API environment variable**. It looks like `cloudinary://123456789012345:AbCdEf…@your-cloud-name`.
3. In `.env`:
   ```env
   STORAGE_DRIVER=cloudinary
   CLOUDINARY_URL=cloudinary://123456789012345:AbCdEf…@your-cloud-name
   CLOUDINARY_FOLDER=autodealer
   ```
   (Instead of `CLOUDINARY_URL` you can set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`.)
4. Run `npm run check:services`. It uploads and deletes a tiny test image.

How files are stored:

- **Listing photos and category pictures** are uploaded to `autodealer/photos/` as public images and served from Cloudinary's CDN with automatic format and quality (`f_auto,q_auto`), so phones get small WebP/AVIF files.
- **Identity and business documents** (IDs, business certificates, owner authorisations, ID videos) are uploaded to `autodealer/docs/` as **authenticated** assets. Cloudinary never serves them publicly. The website gets a link to the API (`/files/c/…`) that expires after a few hours; the API checks the link and fetches the file from Cloudinary with a 2-minute signed download.
- Deleting a listing photo, a document or a category picture deletes it from Cloudinary too.
- Files uploaded before you switched stay on the server's disk and keep working. To move them, upload them again from the website (or copy the `uploads/` folder to the new server).

Limits: the free Cloudinary plan accepts images up to 10 MB and videos up to 100 MB. `MAX_UPLOAD_MB` (default 50) is checked first.

## 2. SMS

The same provider sends sign-in codes and alerts:

- a seller gets an SMS when a buyer sends an enquiry or a new message (at most one SMS per conversation every `SMS_THROTTLE_MINUTES`),
- a **guest** buyer (no account) gets the seller's reply by SMS with a private link back to the conversation.

Turn alerts off with `SMS_NOTIFICATIONS=false` (codes are still sent). Sellers can switch SMS alerts off in **Account → Notifications**.

Phone numbers are sent in international format (`+255712345678`).

### Beem Africa (recommended for Tanzania)

1. Sign up at <https://beem.africa> and top up SMS credit.
2. Register a **Sender ID** (for example `AUTODEALER`). Tanzanian sender IDs need approval. Until then use the default `INFO`.
3. In **Profile → Authentication information**, create an API key and secret.
4. `.env`:
   ```env
   SMS_PROVIDER=beem
   BEEM_API_KEY=…
   BEEM_SECRET_KEY=…
   BEEM_SENDER_ID=AUTODEALER
   ```

The API posts to `https://apisms.beem.africa/v1/send` with Basic authentication (key:secret). If Beem changes its API, update `beem()` in `src/services/sms.js`.

### Africa's Talking (Kenya, Tanzania, Uganda and more)

```env
SMS_PROVIDER=africastalking
AT_USERNAME=your_app_username     # "sandbox" while testing in the simulator
AT_API_KEY=…
AT_SENDER_ID=AUTODEALER           # optional, needs approval
```

### Twilio (international)

```env
SMS_PROVIDER=twilio
TWILIO_ACCOUNT_SID=AC…
TWILIO_AUTH_TOKEN=…
TWILIO_FROM=+1…                   # a Twilio number or approved alphanumeric sender
```

## 3. Email

Any SMTP service works: Google Workspace, Zoho Mail, Amazon SES, Mailgun, SendGrid, Brevo or your hosting provider's mail server.

```env
EMAIL_PROVIDER=smtp
EMAIL_FROM=AutoDealer <no-reply@yourdomain.co.tz>
SMTP_HOST=smtp.yourprovider.com
SMTP_PORT=587
SMTP_SECURE=false        # true for port 465
SMTP_USER=…
SMTP_PASS=…
```

Emails sent: a new enquiry to the seller, a seller's reply to the buyer, and price drops on saved vehicles (buyers who kept price alerts on). Set up SPF and DKIM for your domain with your provider, or emails may land in spam.

## 4. Live updates (chat and notifications)

Open pages keep a connection to `GET /api/events` (Server-Sent Events). New enquiries, chat messages, "seen" receipts, notifications and listing changes (price drops, sold) arrive without reloading. If the connection drops, the page reconnects by itself and catches up.

- **One API server:** nothing to set up.
- **Several API servers** (load balancer, PM2 cluster, autoscaling): set `REDIS_URL=redis://…` (for example Upstash, Redis Cloud or your own Redis). The `redis` package is installed with `npm install`.
- **Behind Nginx:** turn off buffering for the stream, and allow long-lived connections:
  ```nginx
  location /api/events {
    proxy_pass http://127.0.0.1:4000;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
  ```
  (The API also sends `X-Accel-Buffering: no` and a keep-alive every 25 seconds.)
- Hosting platforms with request time limits (some serverless hosts) close the stream; the page reconnects, but a normal Node host (Render, Railway, Fly.io, a VPS) works best.

## 5. Payments

Options:

- `PAYMENT_PROVIDER=mock`: simulated. At checkout you pick what the "gateway" answers (success, failed, cancelled, pending). No money moves. For development only.
- `PAYMENT_PROVIDER=pesapal`: [Pesapal](https://www.pesapal.com) API 3.0. Buyers pay on Pesapal's page with M-Pesa, Mixx by Yas, Airtel Money, HaloPesa or a Visa / Mastercard card.
- `PAYMENT_PROVIDER=azampay`: [AzamPay](https://azampay.co.tz) mobile money. The seller enters their number and network at checkout and approves a prompt on their phone (M-Pesa, Mixx by Yas, Airtel Money, HaloPesa, AzamPesa).
- `PAYMENT_PROVIDER=selcom`: [Selcom](https://www.selcom.net) Checkout. Buyers pay on Selcom's page with mobile money or a Visa / Mastercard card.
- Several, comma separated (e.g. `pesapal,selcom`): the seller chooses at checkout.

Prices, packages and the VAT rate are not set here: admins with "Listing packages and prices" permission change them in **Admin → Configuration → Packages & prices** (`VAT_RATE` is only the starting rate).

### How a Pesapal payment works

1. The seller clicks **Pay** at checkout. The API creates the order at Pesapal and the seller is sent to Pesapal's secure page.
2. The seller pays there. Pesapal sends them back to `WEB_URL/payments/result/<transaction>`.
3. The API asks Pesapal for the real result (it never trusts the browser), then publishes the listing or starts the boost. The result page updates by itself.
4. Pesapal also calls `PUBLIC_URL/api/payments/pesapal/ipn`, and the API checks pending payments every 2 minutes, so a payment is confirmed even if the seller closes the window.

The API checks that Pesapal received the right amount in TZS. If the amount differs, the payment is held and admins are notified instead of publishing. An order that nobody pays within 24 hours is marked cancelled.

### Test with the Pesapal sandbox (no real money)

```
PAYMENT_PROVIDER=pesapal
PESAPAL_ENV=sandbox
PESAPAL_CONSUMER_KEY=ngW+UEcnDhltUc5fxPfrCD987xMh3Lx8
PESAPAL_CONSUMER_SECRET=q27RChYs5UkypdcNYKzuUw460Dg=
```

These are Pesapal's public demo keys for a Tanzania merchant ([developer.pesapal.com/api3-demo-keys.txt](https://developer.pesapal.com/api3-demo-keys.txt)). Restart the API, run `npm run check:services` (it signs in to Pesapal and registers the notification URL), then pay for a listing. Pesapal's sandbox page accepts its test cards and test mobile money numbers, and no money moves.

On your own computer `PUBLIC_URL` is `http://localhost:4000`, which Pesapal can't reach. That's fine: the payment is still confirmed when you come back to the result page, and by the 2-minute check. To test the notification as well, expose the API with a tunnel (for example `ngrok http 4000`) and set `PUBLIC_URL` to the tunnel's https address.

### Go live

1. The business opens a Pesapal merchant account (KYC: business registration, TIN, bank account, director's ID). Pesapal emails the live consumer key and secret.
2. Set `PESAPAL_ENV=live` and the live keys. `PUBLIC_URL` must be the API's public **https** address.
3. Run `npm run check:services`, make one small real payment, and refund it from the Pesapal dashboard.

Refunds are made in the Pesapal dashboard. Record them in **Admin → Payments** with "Request adjustment" so the books match.

### Selcom

1. The business opens a Selcom merchant account. Selcom gives you a **vendor (till) ID**, an **API key**, an **API secret** and the API address for your account. Put them in `SELCOM_VENDOR`, `SELCOM_API_KEY`, `SELCOM_API_SECRET` and `SELCOM_BASE_URL`, and set `PAYMENT_PROVIDER=selcom` (or e.g. `pesapal,selcom`).
2. Selcom has no public self-service sandbox: ask Selcom for test access, or test with a small real payment and refund it.
3. Run `npm run check:services`. It sends Selcom a signed request to check the keys, and prints the webhook URL (`PUBLIC_URL/api/payments/selcom/webhook`, sent to Selcom with every order).

How it works: the API creates the order at Selcom (with billing details, so cards work as well as mobile money) and the seller is sent to Selcom's page. Selcom sends them back to the result page and calls the webhook; either way, the API asks Selcom for the order's status before publishing, checks the amount, and never trusts the webhook or the browser alone. Every request to Selcom is signed with your API secret (HMAC-SHA256). If the seller cancels, or an order stays unpaid for 24 hours, the API closes the order at Selcom so it can't be paid later. `SELCOM_PAYMENT_METHODS` limits what the page offers (`ALL`, or e.g. `CARD,MOBILEMONEYPULL`).

### AzamPay

1. Register an app at [developers.azampay.co.tz](https://developers.azampay.co.tz) (sandbox) and copy the app name, client ID, client secret and API key into `AZAMPAY_APP_NAME`, `AZAMPAY_CLIENT_ID`, `AZAMPAY_CLIENT_SECRET`, `AZAMPAY_API_KEY`. Set `PAYMENT_PROVIDER=azampay` (or `pesapal,azampay`) and `AZAMPAY_ENV=sandbox`.
2. In the AzamPay portal, set the callback URL to `PUBLIC_URL/api/payments/azampay/callback`. It must be a public **https** address: AzamPay can't reach `localhost`, so test with a tunnel (`ngrok http 4000`) or a server.
3. Run `npm run check:services`. It signs in to AzamPay and prints the callback URL to register.
4. Send a test prompt and see AzamPay's exact answer: `npm run check:azampay -- --phone 0712345678 --all-networks` (or `--network Airtel --amount 1000`). Nothing is saved.

If checkout says *"Your request could not be initiated. Please contact system admin. Error While sending the request"*, AzamPay signed you in but couldn't pass the prompt to the mobile network. Usually: that network isn't enabled for your app in the AzamPay portal, the sandbox network is down, or the number/amount isn't accepted. `check:azampay --all-networks` shows which networks work; the API log line `[azampay] checkout refused` shows everything AzamPay answered. Send that to AzamPay support if every network fails.

How it works: the API asks AzamPay to send a payment prompt to the seller's phone. When they approve it with their PIN, AzamPay calls the callback, and the listing is published. AzamPay has no "check the status" request for these payments, so the callback is the only confirmation, and it is trusted only when:

- it is signed by AzamPay (`AZAMPAY_PUBLIC_KEY`: AzamPay's callback public key, PEM on one line with `\n`) or, for apps that use one, carries your `AZAMPAY_CALLBACK_PASSWORD`;
- its reference is one of our pending AzamPay payments, and the amount is exactly what was asked for (a different amount is held and admins are notified).

In sandbox, unsigned callbacks are accepted (test money only). **With `AZAMPAY_ENV=live`, callbacks are refused until `AZAMPAY_PUBLIC_KEY` or `AZAMPAY_CALLBACK_PASSWORD` is set**, so nobody can fake a payment. A prompt that isn't answered within 2 hours is marked cancelled; the seller can send a new one from the result page.

Go live: get the live app approved by AzamPay (business KYC, like Pesapal), set `AZAMPAY_ENV=live` with the live details and the public key, register the live callback URL, run `npm run check:services`, and make one small real payment.

## 6. Production checklist

- `NODE_ENV=production`, a long random `JWT_SECRET` and `FILE_SIGNING_SECRET` (`openssl rand -base64 48`).
- `PUBLIC_URL` = the API's public https address; `WEB_URL` and `CORS_ORIGINS` = the website's address (links in SMS and emails use `WEB_URL`).
- `ALLOW_DEMO_LOGIN=false` and `ALLOW_DEMO_RESET=false`.
- `STORAGE_DRIVER=cloudinary`, a real `SMS_PROVIDER`, `EMAIL_PROVIDER=smtp`.
- `PAYMENT_PROVIDER=pesapal`, `selcom` and/or `azampay` with live keys (never `mock`); for AzamPay also `AZAMPAY_PUBLIC_KEY`.
- `npm run check:services` passes.
- Schedule `npm run close-accounts` daily.
