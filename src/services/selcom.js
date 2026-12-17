// Selcom Checkout (Tanzania): the payer goes to Selcom's payment page and pays with mobile money
// (M-Pesa, Mixx by Yas, Airtel Money, HaloPesa…) or a Visa / Mastercard card.
// https://developers.selcommobile.com/#checkout-api
//
// Flow: createOrder() → the payer pays on Selcom's page → Selcom sends them back to
// WEB_URL/payments/result/<txn> and calls our webhook → we ask Selcom for the order's real status
// (orderStatus) and only then publish. The webhook is only a "go and check" signal.
//
// Every request is signed: Authorization "SELCOM base64(API key)", and Digest = base64(HMAC-SHA256 of
// "timestamp=…&field1=value1&…" with the API secret), fields in the order given in Signed-Fields.
import crypto from 'node:crypto';
import { config } from '../config.js';

const cfg = () => config.payments.selcom;
export const webhookUrl = () => `${config.publicUrl}/api/payments/selcom/webhook`;

export class SelcomError extends Error {
  constructor(message, { status, response } = {}) {
    super(message);
    this.status = status;
    this.response = response;
  }
}

/** Now in East Africa Time, as Selcom wants it: 2026-12-08T12:30:46+03:00 */
export function timestamp(date = new Date()) {
  const eat = new Date(date.getTime() + 3 * 3600e3);
  return `${eat.toISOString().slice(0, 19)}+03:00`;
}

/** The signing headers for a request whose fields (JSON body, or query for GET) are `fields`. */
export function signHeaders(fields, { apiKey = cfg().apiKey, apiSecret = cfg().apiSecret, ts = timestamp() } = {}) {
  const keys = Object.keys(fields);
  const signed = [`timestamp=${ts}`, ...keys.map((k) => `${k}=${fields[k] ?? ''}`)].join('&');
  const digest = crypto.createHmac('sha256', apiSecret).update(signed).digest('base64');
  return {
    Authorization: `SELCOM ${Buffer.from(apiKey).toString('base64')}`,
    'Digest-Method': 'HS256',
    Digest: digest,
    Timestamp: ts,
    'Signed-Fields': keys.join(','),
  };
}

const b64 = (s) => Buffer.from(String(s)).toString('base64');
const unb64 = (s) => {
  const t = String(s || '');
  if (/^https?:\/\//i.test(t)) return t;
  try {
    const d = Buffer.from(t, 'base64').toString('utf8');
    return /^https?:\/\//i.test(d) ? d : t;
  } catch {
    return t;
  }
};

async function request(method, path, fields) {
  const { vendor, apiKey, apiSecret } = cfg();
  if (!vendor || !apiKey || !apiSecret) throw new SelcomError('Set SELCOM_VENDOR, SELCOM_API_KEY and SELCOM_API_SECRET.');
  const get = method === 'GET' || method === 'DELETE';
  const qs = get ? `?${new URLSearchParams(fields)}` : '';
  let res;
  try {
    res = await fetch(`${cfg().baseUrl}${path}${qs}`, {
      method,
      headers: { Accept: 'application/json', ...(get ? {} : { 'Content-Type': 'application/json' }), ...signHeaders(fields) },
      body: get ? undefined : JSON.stringify(fields),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new SelcomError(`Couldn't reach Selcom (${e.cause?.code || e.name || e.message}).`);
  }
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text.slice(0, 300) };
  }
  const ok = res.ok && (data.resultcode === '000' || data.result === 'SUCCESS');
  if (!ok) {
    const msg = data.message || data.result || `Selcom answered ${res.status}.`;
    const hint = res.status === 401 || res.status === 403 || /auth|digest|signature|key|vendor/i.test(msg) ? ' (check SELCOM_VENDOR, SELCOM_API_KEY, SELCOM_API_SECRET and SELCOM_BASE_URL)' : '';
    throw new SelcomError(`${msg}${hint}`, { status: res.status, response: data });
  }
  return data;
}

/** A Tanzanian mobile number as Selcom wants it (255XXXXXXXXX), or ''. */
export function msisdn(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = `255${d.slice(1)}`;
  else if (d.length === 9) d = `255${d}`;
  return /^255\d{9}$/.test(d) ? d : '';
}

const splitName = (name = '') => {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] || 'AutoDealer', last: parts.slice(1).join(' ') || parts[0] || 'Customer' };
};

/**
 * Create the order at Selcom (Create Order, with billing details so cards work too).
 * `orderId` must be unique for every order. Returns { paymentUrl, reference, token }.
 */
export async function createOrder({ orderId, amount, description, redirectUrl, cancelUrl, payer }) {
  const phone = msisdn(payer?.phone);
  if (!phone) throw new SelcomError('Add a Tanzanian mobile number to your account before paying.');
  const { first, last } = splitName(payer?.name);
  const city = payer?.city || 'Dar es Salaam';
  const fields = {
    vendor: cfg().vendor,
    order_id: orderId,
    buyer_email: payer?.email || `payments@${new URL(config.webUrl).hostname}`,
    buyer_name: `${first} ${last}`.trim(),
    buyer_phone: phone,
    amount: String(Math.round(amount)),
    currency: 'TZS',
    payment_methods: cfg().paymentMethods,
    redirect_url: b64(redirectUrl),
    cancel_url: b64(cancelUrl),
    webhook: b64(webhookUrl()),
    'billing.firstname': first,
    'billing.lastname': last,
    'billing.address_1': payer?.address || city,
    'billing.city': city,
    'billing.state_or_region': payer?.region || city,
    'billing.postcode_or_pobox': payer?.postcode || '00000',
    'billing.country': 'TZ',
    'billing.phone': phone,
    buyer_remarks: String(description).slice(0, 100),
    merchant_remarks: orderId,
    no_of_items: '1',
    expiry: String(cfg().expiryMinutes),
  };
  const data = await request('POST', '/v1/checkout/create-order', fields);
  const row = Array.isArray(data.data) ? data.data[0] || {} : data.data || {};
  const paymentUrl = unb64(row.payment_gateway_url);
  if (!/^https?:\/\//i.test(paymentUrl)) throw new SelcomError("Selcom didn't return a payment page.", { response: data });
  return { paymentUrl, reference: data.reference || '', token: row.payment_token || '' };
}

/**
 * The real state of an order. payment_status: COMPLETED, PENDING, INPROGRESS, CANCELLED, USERCANCELLED, REJECTED.
 * Returns { outcome: 'success' | 'failed' | 'cancelled' | 'pending', amount, channel, transid, reference, status }.
 */
export async function orderStatus(orderId) {
  const data = await request('GET', '/v1/checkout/order-status', { order_id: orderId });
  const row = Array.isArray(data.data) ? data.data[0] || {} : data.data || {};
  const status = String(row.payment_status || '').toUpperCase();
  const outcome = status === 'COMPLETED' ? 'success' : status === 'REJECTED' ? 'failed' : /CANCEL/.test(status) ? 'cancelled' : 'pending';
  return { outcome, status, amount: Number(row.amount), channel: row.channel || '', transid: row.transid || '', reference: row.reference || '', phone: row.phone || row.msisdn || '' };
}

/** Close an unpaid order so it can't be paid later (an expired or completed order can't be cancelled). */
export async function cancelOrder(orderId) {
  try {
    await request('DELETE', '/v1/checkout/cancel-order', { order_id: orderId });
    return true;
  } catch {
    return false;
  }
}

/** Selcom's channel codes (e.g. "TIGOPESATZ", "MPESATZ", "VISA") in words buyers recognise. */
export function channelName(raw = '') {
  const c = String(raw);
  if (/m-?pesa/i.test(c)) return 'M-Pesa';
  if (/tigo|mixx|yas/i.test(c)) return 'Mixx by Yas';
  if (/airtel/i.test(c)) return 'Airtel Money';
  if (/halo/i.test(c)) return 'HaloPesa';
  if (/visa/i.test(c)) return 'Visa card';
  if (/master/i.test(c)) return 'Mastercard';
  if (/card/i.test(c)) return 'Card';
  return c;
}

/** For `npm run check:services`: are the keys accepted? (Asks for the status of an order that doesn't exist.) */
export async function checkSelcom() {
  try {
    await request('GET', '/v1/checkout/order-status', { order_id: `CHECK${Date.now()}` });
  } catch (e) {
    // A "not found"-type answer means Selcom accepted our signature; a 401/403 or auth message means it didn't.
    if (e.status === 401 || e.status === 403 || /check SELCOM_|Couldn't reach|Set SELCOM_/.test(e.message)) throw e;
  }
  return { base: cfg().baseUrl, vendor: cfg().vendor, webhookUrl: webhookUrl(), paymentMethods: cfg().paymentMethods };
}
