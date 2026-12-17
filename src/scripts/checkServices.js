// Check the services in .env before going live.
//   npm run check:services                       status of every service, plus a test upload
//   npm run check:services -- --sms +2557XXXXXXX  also send a test SMS
//   npm run check:services -- --email you@x.com   also send a test email
import { config } from '../config.js';
import { sendSms, smsStatus } from '../services/sms.js';
import { emailHtml, emailStatus, sendEmail, verifyEmail } from '../services/email.js';
import { storageStatus, testStorage } from '../services/storage.js';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};
let failed = 0;
const ok = (label, detail) => console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
const warn = (label, detail) => console.log(`  ! ${label}${detail ? ` — ${detail}` : ''}`);
const bad = (label, e) => {
  failed += 1;
  console.log(`  ✗ ${label} — ${e.message || e}`);
};

console.log(`\nAutoDealer services (${config.env})\n`);

// Storage
const st = storageStatus();
console.log(`Files: ${st.driver}${st.cloud ? ` (cloud "${st.cloud}", folder "${st.folder}")` : ''}`);
try {
  const t = await testStorage();
  ok('upload and delete a test image', t.url);
} catch (e) {
  bad('test upload', e);
}

// SMS
const sms = smsStatus();
console.log(`\nSMS: ${sms.provider}${sms.notifications ? ' (codes + alerts)' : ' (codes only)'}`);
if (sms.provider === 'console') warn('not connected', 'messages are printed in the log. Set SMS_PROVIDER=beem | africastalking | twilio');
const smsTo = arg('sms');
if (smsTo) {
  try {
    const real = await sendSms(smsTo, 'AutoDealer test: SMS is set up correctly.');
    ok(real ? `test SMS sent to ${smsTo}` : 'test SMS printed (console provider)');
  } catch (e) {
    bad('test SMS', e);
  }
} else if (sms.provider !== 'console') {
  console.log('  (add --sms +2557XXXXXXXX to send a test message)');
}

// Email
const em = emailStatus();
console.log(`\nEmail: ${em.provider} from ${em.from}`);
if (em.provider === 'console') warn('not connected', 'emails are printed in the log. Set EMAIL_PROVIDER=smtp and SMTP_*');
else {
  try {
    await verifyEmail();
    ok(`SMTP login to ${config.email.smtp.host}`);
  } catch (e) {
    bad('SMTP login', e);
  }
}
const emailTo = arg('email');
if (emailTo) {
  try {
    const real = await sendEmail({ to: emailTo, subject: 'AutoDealer test email', text: 'Email is set up correctly.', html: emailHtml({ heading: 'Email is set up correctly', lines: ['Sent by npm run check:services.'] }) });
    ok(real ? `test email sent to ${emailTo}` : 'test email printed (console provider)');
  } catch (e) {
    bad('test email', e);
  }
}

// Live updates
console.log(`\nLive updates: ${config.realtime.redisUrl ? 'Redis' : 'built in (one API server)'}`);
if (config.realtime.redisUrl) {
  try {
    const { createClient } = await import('redis');
    const c = createClient({ url: config.realtime.redisUrl });
    await c.connect();
    ok(`Redis replied ${await c.ping()}`);
    await c.quit();
  } catch (e) {
    bad('Redis', e);
  }
}

// Payments
console.log(`\nPayments: ${config.payments.providers.join(', ')}`);
if (config.payments.provider === 'mock') warn('simulated', 'no money moves. Set PAYMENT_PROVIDER=pesapal, selcom and/or azampay with their keys');
if (config.payments.providers.includes('selcom')) {
  try {
    const { checkSelcom } = await import('../services/selcom.js');
    const s = await checkSelcom();
    ok('Selcom accepted our signed request', `${s.base} (vendor ${s.vendor})`);
    ok('payment methods on the Selcom page', s.paymentMethods);
    ok('webhook URL sent with each order', s.webhookUrl);
    if (/localhost|127\.0\.0\.1/.test(s.webhookUrl)) warn('PUBLIC_URL is local', "Selcom can't reach it, so payments are confirmed when the payer returns and by the 2-minute background check");
  } catch (e) {
    bad('Selcom', e);
  }
}
if (config.payments.providers.includes('azampay')) {
  try {
    const { checkAzamPay } = await import('../services/azampay.js');
    const a = await checkAzamPay();
    ok(`signed in to AzamPay (${a.env})`, a.auth);
    ok('register this callback URL in the AzamPay portal', a.callbackUrl);
    if (/localhost|127\.0\.0\.1/.test(a.callbackUrl)) warn('PUBLIC_URL is local', "AzamPay can't reach it, so payments stay pending. Use a tunnel (ngrok) or a public server to test");
    if (a.verifies === 'nothing') (a.env === 'live' ? bad : warn)('callbacks not verified', 'set AZAMPAY_PUBLIC_KEY (or AZAMPAY_CALLBACK_PASSWORD)' + (a.env === 'live' ? ': live callbacks are refused until you do' : ': accepted in sandbox only'));
    else ok('callbacks verified by', a.verifies);
    if (a.env !== 'live') warn('AzamPay sandbox', 'test payments only. Use AZAMPAY_ENV=live with your live app to take real money');
  } catch (e) {
    bad('AzamPay', e);
  }
}
if (config.payments.providers.includes('pesapal')) {
  try {
    const { checkPesapal } = await import('../services/pesapal.js');
    const p = await checkPesapal();
    ok('signed in to Pesapal', p.base);
    ok('payment notifications registered', `${p.ipnUrl} (id ${p.ipnId})`);
    if (/localhost|127\.0\.0\.1/.test(p.ipnUrl)) warn('PUBLIC_URL is local', "Pesapal can't reach it, so payments are confirmed when the payer returns and by the 2-minute background check");
    if (p.env !== 'live') warn('sandbox', 'test payments only. Use PESAPAL_ENV=live with your live keys to take real money');
  } catch (e) {
    bad('Pesapal', e);
  }
}

console.log(failed ? `\n${failed} check(s) failed.\n` : '\nAll checks passed.\n');
process.exit(failed ? 1 : 0);
