// AzamPay (Tanzania) mobile money checkout: a payment prompt is pushed to the payer's phone
// (M-Pesa, Mixx by Yas / Tigo Pesa, Airtel Money, HaloPesa, AzamPesa), they enter their PIN, and AzamPay
// calls our callback with the result.
//
// Flow: mnoCheckout() → the payer approves on their phone → AzamPay POSTs to
// PUBLIC_URL/api/payments/azampay/callback → verifyCallback() → the payment is settled.
// AzamPay has no status query for these payments, so the callback is the only confirmation: it is
// accepted only when it is signed with AzamPay's key (AZAMPAY_PUBLIC_KEY) or carries the callback
// password, and only for the exact reference and amount we asked for.
import crypto from 'node:crypto';
import { config } from '../config.js';

const BASES = {
  sandbox: { auth: 'https://authenticator-sandbox.azampay.co.tz', checkout: 'https://sandbox.azampay.co.tz' },
  live: { auth: 'https://authenticator.azampay.co.tz', checkout: 'https://checkout.azampay.co.tz' },
};
const cfg = () => config.payments.azampay;
const bases = () => {
  const b = BASES[cfg().env] || BASES.sandbox;
  return { auth: (cfg().authUrl || b.auth).replace(/\/$/, ''), checkout: (cfg().checkoutUrl || b.checkout).replace(/\/$/, '') };
};
export const isSandbox = () => cfg().env !== 'live';
export const callbackUrl = () => `${config.publicUrl}/api/payments/azampay/callback`;

/** Networks a payer can choose, with AzamPay's provider names. */
export const NETWORKS = [
  { value: 'Mpesa', label: 'M-Pesa (Vodacom)' },
  { value: 'Tigo', label: 'Mixx by Yas (Tigo Pesa)' },
  { value: 'Airtel', label: 'Airtel Money' },
  { value: 'Halopesa', label: 'HaloPesa' },
  { value: 'Azampesa', label: 'AzamPesa' },
];
export const networkName = (v) => NETWORKS.find((n) => n.value === v)?.label?.replace(/ \(.*\)$/, '') || v;

export class AzamPayError extends Error {
  constructor(message, { status, response } = {}) {
    super(message);
    this.status = status;
    this.response = response; // AzamPay's own answer, for the log
  }
}

/** A Tanzanian mobile number as AzamPay wants it (255XXXXXXXXX), or null. */
export function msisdn(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = `255${d.slice(1)}`;
  else if (d.length === 9) d = `255${d}`;
  return /^255[67]\d{8}$/.test(d) ? d : null;
}

async function request(url, body, headers = {}) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new AzamPayError(`Couldn't reach AzamPay (${e.cause?.code || e.name || e.message}).`);
  }
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text.slice(0, 300) };
  }
  if (!res.ok || data.success === false) {
    const msg = data.message || data.msg || data.error || data.title || `AzamPay answered ${res.status}.`;
    const hint = res.status === 401 || /client|secret|app ?name|credential|unauthori/i.test(msg) ? ' (check AZAMPAY_APP_NAME, AZAMPAY_CLIENT_ID, AZAMPAY_CLIENT_SECRET, AZAMPAY_API_KEY and AZAMPAY_ENV)' : '';
    throw new AzamPayError(`${msg}${hint}`, { status: res.status, response: data });
  }
  return data;
}

// ── Access token, reused until shortly before it expires
let cached = null;
async function token() {
  if (cached && cached.until > Date.now()) return cached.value;
  const { appName, clientId, clientSecret } = cfg();
  if (!appName || !clientId || !clientSecret) throw new AzamPayError('Set AZAMPAY_APP_NAME, AZAMPAY_CLIENT_ID and AZAMPAY_CLIENT_SECRET.');
  const data = await request(`${bases().auth}/AppRegistration/GenerateToken`, { appName, clientId, clientSecret });
  const value = data.data?.accessToken;
  if (!value) throw new AzamPayError(data.message || 'AzamPay did not return an access token.');
  const expires = Date.parse(data.data?.expire) || Date.now() + 30 * 60_000;
  cached = { value, until: Math.min(expires, Date.now() + 60 * 60_000) - 60_000 };
  return value;
}
export function resetAzamPay() {
  cached = null;
}

/**
 * Push a payment prompt to the payer's phone. `reference` is our externalId (unique, max 128 chars);
 * AzamPay sends it back as `utilityref` in the callback. Returns { transactionId }.
 */
export async function mnoCheckout({ reference, amount, phone, network }) {
  const accountNumber = msisdn(phone);
  if (!accountNumber) throw new AzamPayError('Enter a Tanzanian mobile number, e.g. 0712 345 678.');
  if (!NETWORKS.some((n) => n.value === network)) throw new AzamPayError('Choose your mobile money network.');
  const headers = { Authorization: `Bearer ${await token()}`, ...(cfg().apiKey ? { 'X-API-Key': cfg().apiKey } : {}) };
  const body = { accountNumber, amount: String(Math.round(amount)), currency: 'TZS', externalId: reference, provider: network, additionalProperties: {} };
  try {
    const data = await request(`${bases().checkout}/azampay/mno/checkout`, body, headers);
    return { transactionId: data.transactionId || data.data?.transactionId || '', message: data.message || '' };
  } catch (e) {
    // Everything AzamPay said, for the API log (the number is masked).
    console.error('[azampay] checkout refused', JSON.stringify({ env: cfg().env, url: `${bases().checkout}/azampay/mno/checkout`, status: e.status, sent: { ...body, accountNumber: `${accountNumber.slice(0, 6)}XXX${accountNumber.slice(-3)}` }, apiKey: !!cfg().apiKey, answer: e.response }));
    // "Your request could not be initiated … Error While sending the request" is AzamPay failing to reach
    // the mobile network (often one network in the sandbox), not a problem with our details.
    if (/could not be initiated|error while sending/i.test(e.message)) {
      throw new AzamPayError(`AzamPay couldn't send the payment prompt to ${networkName(network)} just now. Try another network or try again in a few minutes. (AzamPay: ${e.message})`, e);
    }
    throw e;
  }
}

/**
 * Is this callback really from AzamPay? Returns { ok, reason }.
 * Signed callbacks: RSA-SHA256 (PKCS#1 v1.5) over utilityref + externalreference + transactionstatus + operator,
 * checked with AZAMPAY_PUBLIC_KEY. Older apps: the callback password set in the portal. With neither set,
 * sandbox callbacks are accepted (test money) and live ones refused.
 */
export function verifyCallback(body) {
  const c = cfg();
  if (c.clientId && body.clientId && body.clientId !== c.clientId) return { ok: false, reason: 'client id does not match' };
  if (c.publicKey) {
    const sig = String(body.signature || '');
    if (!sig) return { ok: false, reason: 'no signature' };
    const signed = `${body.utilityref ?? ''}${body.externalreference ?? ''}${body.transactionstatus ?? ''}${body.operator ?? ''}`;
    try {
      const good = crypto.verify('RSA-SHA256', Buffer.from(signed), c.publicKey, Buffer.from(sig, 'base64'));
      return good ? { ok: true } : { ok: false, reason: 'bad signature' };
    } catch (e) {
      return { ok: false, reason: `signature check failed (${e.message})` };
    }
  }
  if (c.callbackPassword) {
    const a = Buffer.from(String(body.password || ''));
    const b = Buffer.from(c.callbackPassword);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: 'wrong callback password' };
  }
  return isSandbox() ? { ok: true, unverified: true } : { ok: false, reason: 'AZAMPAY_PUBLIC_KEY / AZAMPAY_CALLBACK_PASSWORD not set' };
}

/** For `npm run check:services`. */
export async function checkAzamPay() {
  resetAzamPay();
  await token();
  return { env: cfg().env, ...bases(), callbackUrl: callbackUrl(), verifies: cfg().publicKey ? 'signature' : cfg().callbackPassword ? 'password' : 'nothing' };
}
