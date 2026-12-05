// Pesapal API 3.0 client (mobile money: M-Pesa, Mixx by Yas, Airtel Money, HaloPesa; and Visa / Mastercard).
// https://developer.pesapal.com/how-to-integrate/e-commerce/api-30-json/api-reference
//
// Flow: submitOrder() → the payer is sent to Pesapal's page (redirect_url) → Pesapal sends them back to
// WEB_URL/payments/result/<txn> and calls our IPN URL → we ask Pesapal for the real status
// (transactionStatus) and only then publish. The IPN itself carries no signature, so it is never trusted
// on its own: it is only a "go and check" signal.
import { config } from '../config.js';

const BASES = { sandbox: 'https://cybqa.pesapal.com/pesapalv3', live: 'https://pay.pesapal.com/v3' };
const cfg = () => config.payments.pesapal;

export const pesapalBase = () => (cfg().baseUrl || BASES[cfg().env] || BASES.sandbox).replace(/\/$/, '');
export const ipnUrl = () => `${config.publicUrl}/api/payments/pesapal/ipn`;
export const isSandbox = () => cfg().env !== 'live';

export class PesapalError extends Error {
  constructor(message, detail) {
    super(message);
    this.detail = detail;
  }
}

/** A clear message from Pesapal's error object ({ error_type, code, message }). */
const describe = (data, fallback) => {
  const e = data?.error;
  const text = e?.message || e?.code || data?.message || fallback;
  return /consumer|key|secret/i.test(`${e?.code || ''} ${e?.message || ''}`) ? `${text} (check PESAPAL_CONSUMER_KEY, PESAPAL_CONSUMER_SECRET and PESAPAL_ENV)` : text;
};

async function request(method, path, body, { auth = true, tolerateError = false } = {}) {
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${await token()}`;
  let res;
  try {
    res = await fetch(`${pesapalBase()}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new PesapalError(`Couldn't reach Pesapal (${e.cause?.code || e.name || e.message}).`);
  }
  const data = await res.json().catch(() => ({}));
  const failed = !res.ok || (data?.error && (data.error.code || data.error.message));
  if (failed && !tolerateError) throw new PesapalError(describe(data, `Pesapal answered ${res.status}.`), data);
  return data;
}

// ── Access token (valid ~5 minutes; reused until shortly before it expires)
let cached = null;
async function token() {
  if (cached && cached.until > Date.now()) return cached.value;
  const { consumerKey, consumerSecret } = cfg();
  if (!consumerKey || !consumerSecret) throw new PesapalError('Set PESAPAL_CONSUMER_KEY and PESAPAL_CONSUMER_SECRET.');
  const data = await request('POST', '/api/Auth/RequestToken', { consumer_key: consumerKey, consumer_secret: consumerSecret }, { auth: false });
  if (!data.token) throw new PesapalError(describe(data, 'Pesapal did not return an access token.'), data);
  const expires = Date.parse(data.expiryDate) || Date.now() + 5 * 60_000;
  cached = { value: data.token, until: Math.min(expires, Date.now() + 5 * 60_000) - 30_000 };
  return cached.value;
}

/** Forget the cached token and IPN id (tests, or after changing keys). */
export function resetPesapal() {
  cached = null;
  ipnId = null;
}

// ── IPN (payment notification) registration. Pesapal needs its id on every order.
let ipnId = null;
export async function notificationId() {
  if (cfg().ipnId) return cfg().ipnId;
  if (ipnId) return ipnId;
  const url = ipnUrl();
  const list = await request('GET', '/api/URLSetup/GetIpnList', null, { tolerateError: true }).catch(() => []);
  const found = (Array.isArray(list) ? list : []).find((i) => i.url === url && String(i.ipn_status) !== '0');
  if (found?.ipn_id) return (ipnId = found.ipn_id);
  const reg = await request('POST', '/api/URLSetup/RegisterIPN', { url, ipn_notification_type: 'GET' });
  if (!reg.ipn_id) throw new PesapalError(describe(reg, `Pesapal didn't register the notification URL ${url}.`), reg);
  return (ipnId = reg.ipn_id);
}

const splitName = (name = '') => {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  return { first_name: parts[0] || 'AutoDealer', last_name: parts.slice(1).join(' ') || parts[0] || 'Customer' };
};

/**
 * Create the order at Pesapal. Returns { orderTrackingId, merchantReference, redirectUrl }.
 * `reference` must be unique for every order (max 50 chars: letters, digits, - _ . :).
 */
export async function submitOrder({ reference, amount, description, callbackUrl, cancellationUrl, payer }) {
  const phone = String(payer?.phone || '').replace(/[^\d+]/g, '');
  const body = {
    id: reference,
    currency: 'TZS',
    amount: Number(amount),
    description: String(description).slice(0, 100),
    callback_url: callbackUrl,
    cancellation_url: cancellationUrl,
    redirect_mode: 'TOP_WINDOW',
    notification_id: await notificationId(),
    billing_address: {
      ...(payer?.email ? { email_address: payer.email } : {}),
      ...(phone ? { phone_number: phone } : {}),
      country_code: 'TZ',
      ...splitName(payer?.name),
    },
  };
  if (!body.billing_address.email_address && !body.billing_address.phone_number) throw new PesapalError('Add a phone number or email to your account before paying.');
  const data = await request('POST', '/api/Transactions/SubmitOrderRequest', body);
  if (!data.redirect_url || !data.order_tracking_id) throw new PesapalError(describe(data, "Pesapal didn't return a payment page."), data);
  return { orderTrackingId: data.order_tracking_id, merchantReference: data.merchant_reference || reference, redirectUrl: data.redirect_url };
}

/**
 * Ask Pesapal for the real state of an order.
 * Returns { outcome: 'success' | 'failed' | 'reversed' | 'pending', amount, currency, method, confirmationCode, account, description }.
 * status_code: 1 COMPLETED, 2 FAILED, 3 REVERSED, 0 INVALID (not paid yet, or abandoned).
 */
export async function transactionStatus(orderTrackingId) {
  const data = await request('GET', `/api/Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(orderTrackingId)}`, null, { tolerateError: true });
  const code = Number(data.status_code ?? data.payment_status_code);
  const outcome = code === 1 ? 'success' : code === 2 ? 'failed' : code === 3 ? 'reversed' : 'pending';
  return {
    outcome,
    amount: Number(data.amount),
    currency: data.currency || '',
    method: data.payment_method || '',
    confirmationCode: data.confirmation_code || '',
    account: data.payment_account || '',
    description: data.payment_status_description || data.description || '',
    merchantReference: data.merchant_reference || '',
  };
}

/** For `npm run check:services`: can we sign in to Pesapal and register the notification URL? */
export async function checkPesapal() {
  resetPesapal();
  await token();
  const id = await notificationId();
  return { env: cfg().env, base: pesapalBase(), ipnUrl: ipnUrl(), ipnId: id };
}
