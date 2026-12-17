import crypto from 'node:crypto';
// Listing-fee payments.
//   PAYMENT_PROVIDER=mock     simulates the gateway: the checkout page picks the outcome (success / failed /
//                             cancelled / pending) so every path can be tested. No money moves.
//   PAYMENT_PROVIDER=pesapal  Pesapal API 3.0 (services/pesapal.js): the payer is sent to Pesapal's page; the
//                             result is confirmed by asking Pesapal (checkGatewayPayment), never by trusting the
//                             browser or the notification alone.
// Both end in settlePayment(txnId, outcome), so the publishing rules (pay before live) stay in one place.
import { config } from '../config.js';
import { Payment, User, Vehicle } from '../models/index.js';
import { BOOST_PLAN, pricingOf } from '../shared/site.js';
import { getConfig } from './settings.js';
import { listingChanged, notifyAdmins } from './notify.js';
import { vehiclePathOf } from './categories.js';
import { uniqueNumericId, randomToken } from '../lib/ids.js';
import { badRequest } from '../lib/http.js';
import { audit } from './audit.js';
import * as pesapal from './pesapal.js';
import * as azampay from './azampay.js';
import * as selcom from './selcom.js';

export const OUTCOMES = ['success', 'failed', 'cancelled', 'pending'];

/** Packages, boost and VAT as admins set them (Admin → Configuration → Packages & prices). */
export async function currentPricing() {
  return pricingOf(await getConfig(), { vatRate: config.payments.vatRate });
}

/**
 * What a payment bought, frozen when checkout starts: later price or package changes (or deleting the
 * package) never change what an earlier payment publishes.
 */
const snapshotOf = (plan) => ({
  kind: plan.kind || 'listing',
  name: plan.name,
  validityDays: plan.validityDays || 60,
  featuredDays: plan.featuredDays || 0,
  vehicles: plan.vehicles || 1,
  featuredSlots: plan.featuredSlots || 0,
  creditDays: plan.creditDays || 180,
});

/** A new pending payment for a package or the boost, with VAT at today's rate. */
async function newPayment({ user, vehicle, plan, pricing, method, extra = {} }) {
  const vat = pricing.vatOf(plan.price);
  return Payment.create({
    _id: await uniqueNumericId(Payment, 'TXN', 270000, 999999),
    userId: user.id,
    listingId: vehicle.id,
    planId: plan.id,
    planName: plan.name,
    plan: snapshotOf(plan),
    vatRate: pricing.vatRate,
    amount: plan.price,
    gst: vat,
    total: plan.price + vat,
    method,
    status: 'pending',
    createdAt: new Date().toISOString(),
    ...extra,
  });
}

// ── Listing packs (e.g. Dealer Pro Pack: 10 vehicle credits + 2 featured slots)
// Paying for a pack publishes the listing being paid for with the first credit; the other credits
// publish later listings with no payment ("Publish with a credit" at checkout).
export const CREDIT_METHOD = 'Pack credit';
const isActive = (p) => new Date(p.expiresAt) > new Date();
const leftOf = (p, kind) => (kind === 'feature' ? (p.featuredTotal || 0) - (p.featuredUsed || []).length : (p.total || 0) - (p.used || []).length);

/** What's left across a user's packs that haven't expired: { listings, featured, expiresAt, packs }. */
export function packSummary(user) {
  const packs = (user?.listingPacks || []).filter(isActive);
  const listings = packs.reduce((n, p) => n + Math.max(0, leftOf(p, 'listing')), 0);
  const featured = packs.reduce((n, p) => n + Math.max(0, leftOf(p, 'feature')), 0);
  const soonest = packs.filter((p) => leftOf(p, 'listing') > 0 || leftOf(p, 'feature') > 0).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))[0];
  return { listings, featured, expiresAt: soonest?.expiresAt || null, packs: packs.length };
}

/** Add a pack to the buyer's account after its payment succeeds; the paid-for listing uses the first credit. */
async function grantPack(txn, plan, listingId) {
  const now = new Date();
  const pack = {
    id: txn.id,
    planId: plan.id,
    name: plan.name,
    total: plan.vehicles,
    used: [listingId],
    featuredTotal: plan.featuredSlots || 0,
    featuredUsed: [],
    boughtAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (plan.creditDays || 180) * 864e5).toISOString(),
  };
  await User.updateOne({ _id: txn.userId }, { $push: { listingPacks: pack }, $inc: { packsVersion: 1 } }); // the version lets useCredit detect changes
  return pack;
}

/**
 * Publish a listing (kind 'listing') or feature a live one (kind 'feature') with a pack credit.
 * Records a zero-amount payment so it shows in payment history like any other.
 */
export async function useCredit({ user, vehicle, kind }) {
  const u = await User.findById(user.id).lean();
  const packs = (u.listingPacks || []).filter((p) => isActive(p) && leftOf(p, kind) > 0).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  const pack = packs[0];
  if (!pack) throw badRequest(kind === 'feature' ? 'You have no featured slots left. Pay for the boost instead.' : 'You have no listing credits left. Choose a plan and pay instead.');
  if (kind === 'feature' && vehicle.status !== 'live') throw badRequest('A listing can be featured once it is live.');
  const field = kind === 'feature' ? 'featuredUsed' : 'used';
  u.listingPacks = (u.listingPacks || []).map((p) => (p.id === pack.id ? { ...p, [field]: [...(p[field] || []), vehicle.id] } : p));
  // Only spend the credit if the packs haven't changed since we read them (two tabs publishing at once,
  // or a new pack bought meanwhile): every change to listingPacks bumps packsVersion.
  const version = u.packsVersion || 0;
  const unchanged = version ? { packsVersion: version } : { packsVersion: { $exists: false } };
  const done = await User.updateOne({ _id: user.id, ...unchanged }, { $set: { listingPacks: u.listingPacks, packsVersion: version + 1 } });
  if (!done.modifiedCount) throw badRequest('That credit was just used. Refresh the page and try again.');
  const txn = await Payment.create({
    _id: await uniqueNumericId(Payment, 'TXN', 270000, 999999),
    gatewayRef: `credit_${pack.id}`,
    userId: user.id,
    listingId: vehicle.id,
    planId: kind === 'feature' ? BOOST_PLAN.id : pack.planId,
    planName: kind === 'feature' ? 'Featured slot (pack)' : pack.name,
    packId: pack.id,
    amount: 0,
    gst: 0,
    total: 0,
    method: CREDIT_METHOD,
    status: 'pending',
    createdAt: new Date().toISOString(),
  });
  const result = await settlePayment(txn.id, 'success', user);
  return { ...result, user: u };
}

export async function startCheckout({ user, vehicle, planId, method, outcome, gateway, phone, network }) {
  const pricing = await currentPricing();
  // Only packages on sale today (switched on in Admin → Configuration), or the boost.
  const plan = planId === pricing.boost.id ? pricing.boost : pricing.plans.find((p) => p.id === planId && p.enabled);
  if (!plan) throw badRequest(pricing.find(planId) ? 'That package is no longer offered. Choose another one.' : 'Choose a listing plan.');
  if (!(plan.roles || [plan.role]).includes(user.role)) throw badRequest('That plan is for a different account type.');
  if (plan.kind === 'boost' && vehicle.status !== 'live') throw badRequest('A listing can be featured once it is live.');
  if (plan.kind !== 'boost' && vehicle.status === 'live' && vehicle.paymentStatus === 'paid') throw badRequest('This listing is already paid and live.');
  // A free package (price 0) needs no gateway.
  if (!plan.price) {
    const txn = await newPayment({ user, vehicle, plan, pricing, method: 'Free', extra: { gatewayRef: `free_${randomToken(8)}` } });
    return settlePayment(txn.id, 'success', user);
  }
  // With several gateways (PAYMENT_PROVIDER=pesapal,azampay) the payer picks one; otherwise the only one.
  const providers = config.payments.providers;
  const gw = providers.includes(gateway) ? gateway : providers[0];
  if (gw === 'pesapal') return startPesapal({ user, vehicle, plan, pricing, method });
  if (gw === 'azampay') return startAzamPay({ user, vehicle, plan, pricing, phone, network });
  if (gw === 'selcom') return startSelcom({ user, vehicle, plan, pricing, method });
  const result = OUTCOMES.includes(outcome) ? outcome : 'success';
  const txn = await newPayment({ user, vehicle, plan, pricing, method, extra: { gatewayRef: `pay_mock_${randomToken(8)}` } });
  return settlePayment(txn.id, result, user);
}

// ── Pesapal
const PENDING_GIVE_UP_HOURS = 24; // an order nobody finished is marked cancelled after this

async function startPesapal({ user, vehicle, plan, pricing, method }) {
  const payer = await User.findById(user.id).lean();
  const txn = await newPayment({ user, vehicle, plan, pricing, method, extra: { gateway: 'pesapal', gatewayEnv: config.payments.pesapal.env } });
  // Unique for every order, even if the database is reset and transaction numbers repeat.
  const reference = `${txn.id}-${randomToken(6)}`;
  const resultUrl = `${config.webUrl}/payments/result/${txn.id}`;
  let order;
  try {
    order = await pesapal.submitOrder({
      reference,
      amount: txn.total,
      description: `AutoDealer ${plan.name}: ${[vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')}`,
      callbackUrl: resultUrl,
      cancellationUrl: `${resultUrl}?cancelled=1`,
      payer: { name: payer?.name, email: payer?.email, phone: payer?.phone },
    });
  } catch (e) {
    txn.status = 'failed';
    txn.set('failureReason', e.message);
    await txn.save();
    console.error('[pesapal] order not created:', e.message);
    throw badRequest(`Payment couldn't start: ${e.message}`);
  }
  txn.gatewayRef = order.orderTrackingId;
  txn.set('merchantRef', order.merchantReference);
  txn.set('redirectUrl', order.redirectUrl); // lets the payer go back to Pesapal's page if they left it
  await txn.save();
  await audit(user, { action: 'Payment started', entityType: 'payment', entityId: txn.id, note: `TSh ${txn.total.toLocaleString('en-GB')} · Pesapal${pesapal.isSandbox() ? ' sandbox' : ''} · ${order.orderTrackingId}` });
  if (plan.kind !== 'boost' && vehicle.status !== 'live') {
    vehicle.paymentStatus = 'pending';
    if (vehicle.status !== 'pending_payment') vehicle.status = 'pending_payment';
    await vehicle.save();
  }
  return { txn, vehicle, redirectUrl: order.redirectUrl };
}

/**
 * Ask the gateway what happened to a pending payment and apply it (from the IPN, the result page and the
 * background check). Safe to call any number of times, at the same time: only one call settles a payment.
 * `cancelled`: the payer came back through Pesapal's cancel link — if Pesapal has no payment, it's cancelled.
 */
/** Pesapal's payment method names (e.g. "MpesaTZ", "Visa") in words buyers recognise. */
function methodName(raw = '') {
  const m = String(raw);
  if (/m-?pesa/i.test(m)) return 'M-Pesa';
  if (/tigo|mixx|yas/i.test(m)) return 'Mixx by Yas';
  if (/airtel/i.test(m)) return 'Airtel Money';
  if (/halo/i.test(m)) return 'HaloPesa';
  if (/visa/i.test(m)) return 'Visa card';
  if (/master/i.test(m)) return 'Mastercard';
  return m;
}

const checking = new Map(); // txnId → running check, so work on one payment runs one step after another
function withLock(txnId, fn) {
  const prev = checking.get(txnId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  checking.set(txnId, run);
  run.finally(() => checking.get(txnId) === run && checking.delete(txnId)).catch(() => {});
  return run;
}
export function checkGatewayPayment(txnId, opts = {}) {
  return withLock(txnId, () => checkOnce(txnId, opts));
}

async function checkOnce(txnId, { actor = null, cancelled = false } = {}) {
  const txn = await Payment.findById(txnId);
  if (!txn || txn.status !== 'pending') return { txn, changed: false };
  // AzamPay has no status query: its signed callback settles the payment. A prompt nobody answered is
  // given up after a while (the payer can send a new one).
  if (txn.get('gateway') === 'azampay') {
    if (Date.now() - Date.parse(txn.createdAt) > AZAMPAY_GIVE_UP_MINUTES * 60e3) return settleFromGateway(txn, 'cancelled', { gatewayStatus: 'No answer to the payment prompt' }, actor);
    return { txn, changed: false };
  }
  if (txn.get('gateway') === 'selcom') return checkSelcomOnce(txn, { actor, cancelled });
  if (txn.get('gateway') !== 'pesapal' || !txn.gatewayRef) return { txn, changed: false };
  const st = await pesapal.transactionStatus(txn.gatewayRef);
  let outcome = null;
  if (st.outcome === 'success') {
    // Never publish on a different amount or currency than we asked for.
    if (Math.round(st.amount) !== Math.round(txn.total) || (st.currency && st.currency.toUpperCase() !== 'TZS')) {
      if (!txn.get('mismatch')) {
        txn.set('mismatch', `Pesapal reports ${st.currency} ${st.amount}, expected TZS ${txn.total}.`);
        await txn.save();
        notifyAdmins({ perm: 'payments.view', kind: 'payment', title: `Payment ${txn.id} needs checking`, body: txn.get('mismatch'), link: '/admin/payments', refId: txn.id }).catch(() => {});
      }
      return { txn, changed: false };
    }
    outcome = 'success';
  } else if (st.outcome === 'failed' || st.outcome === 'reversed') outcome = 'failed';
  else if (cancelled) outcome = 'cancelled';
  else if (Date.now() - Date.parse(txn.createdAt) > PENDING_GIVE_UP_HOURS * 3600e3) outcome = 'cancelled';
  if (!outcome) return { txn, changed: false };

  const details = { ...(st.method ? { method: methodName(st.method), gatewayMethod: st.method } : {}), confirmationCode: st.confirmationCode, paymentAccount: st.account, gatewayStatus: st.description };
  return settleFromGateway(txn, outcome, details, actor);
}

/**
 * Apply a confirmed gateway result exactly once. The payment is claimed first, so an IPN/callback and a
 * page check arriving together can't settle it twice: the per-payment lock covers one API server, this
 * conditional update covers several (it is atomic in MongoDB).
 */
async function settleFromGateway(txn, outcome, details, actor) {
  const claimed = await Payment.findOneAndUpdate({ _id: txn.id, status: 'pending' }, { $set: { status: 'settling', settlingAt: new Date().toISOString(), ...details } }, { new: true });
  if (!claimed) return { txn: await Payment.findById(txn.id), changed: false };
  try {
    const out = await settlePayment(txn.id, outcome, actor);
    return { ...out, changed: true };
  } catch (e) {
    await Payment.updateOne({ _id: txn.id, status: 'settling' }, { $set: { status: 'pending' } });
    throw e;
  }
}

// ── Selcom Checkout (its payment page: mobile money and cards)
async function startSelcom({ user, vehicle, plan, pricing, method }) {
  const payer = await User.findById(user.id).lean();
  const txn = await newPayment({ user, vehicle, plan, pricing, method, extra: { gateway: 'selcom' } });
  // Unique for every order, even if the database is reset and transaction numbers repeat (letters and digits only).
  const orderId = `${txn.id}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const resultUrl = `${config.webUrl}/payments/result/${txn.id}`;
  txn.set('orderId', orderId);
  txn.gatewayRef = orderId;
  await txn.save();
  let order;
  try {
    order = await selcom.createOrder({
      orderId,
      amount: txn.total,
      description: `AutoDealer ${plan.name}: ${[vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')}`,
      redirectUrl: resultUrl,
      cancelUrl: `${resultUrl}?cancelled=1`,
      payer: { name: payer?.name, email: payer?.email, phone: payer?.phone, city: payer?.city || vehicle.city },
    });
  } catch (e) {
    txn.status = 'failed';
    txn.set('failureReason', e.message);
    await txn.save();
    console.error('[selcom] order not created:', e.message, e.response ? JSON.stringify(e.response) : '');
    throw badRequest(`Payment couldn't start: ${e.message}`);
  }
  txn.set('redirectUrl', order.paymentUrl); // lets the payer go back to Selcom's page if they left it
  txn.set('selcomReference', order.reference);
  await txn.save();
  await audit(user, { action: 'Payment started', entityType: 'payment', entityId: txn.id, note: `TSh ${txn.total.toLocaleString('en-GB')} · Selcom · ${orderId}` });
  if (plan.kind !== 'boost' && vehicle.status !== 'live') {
    vehicle.paymentStatus = 'pending';
    if (vehicle.status !== 'pending_payment') vehicle.status = 'pending_payment';
    await vehicle.save();
  }
  return { txn, vehicle, redirectUrl: order.paymentUrl };
}

/** Ask Selcom what happened to an order and apply it. Never trusts the webhook or the browser alone. */
async function checkSelcomOnce(txn, { actor, cancelled }) {
  const orderId = txn.get('orderId') || txn.gatewayRef;
  if (!orderId) return { txn, changed: false };
  let st = await selcom.orderStatus(orderId);
  const expired = Date.now() - Date.parse(txn.createdAt) > PENDING_GIVE_UP_HOURS * 3600e3;
  // Giving up on an unpaid order: close it at Selcom first so it can't be paid afterwards, then look again.
  if (st.outcome === 'pending' && (cancelled || expired)) {
    await selcom.cancelOrder(orderId);
    st = await selcom.orderStatus(orderId);
    if (st.outcome === 'pending') st = { ...st, outcome: 'cancelled' };
  }
  if (st.outcome === 'pending') return { txn, changed: false };
  if (st.outcome === 'success' && Math.round(st.amount) !== Math.round(txn.total)) {
    // Never publish on a different amount than we asked for.
    if (!txn.get('mismatch')) {
      txn.set('mismatch', `Selcom reports TSh ${st.amount}, expected TSh ${txn.total}.`);
      await txn.save();
      notifyAdmins({ perm: 'payments.view', kind: 'payment', title: `Payment ${txn.id} needs checking`, body: txn.get('mismatch'), link: '/admin/payments', refId: txn.id }).catch(() => {});
    }
    return { txn, changed: false };
  }
  const details = {
    ...(st.channel ? { method: selcom.channelName(st.channel), gatewayMethod: st.channel } : {}),
    confirmationCode: st.reference || st.transid,
    selcomTransid: st.transid,
    gatewayStatus: st.status,
  };
  return settleFromGateway(txn, st.outcome, details, actor);
}

/** Selcom's webhook: find our payment by order id and check its real status with Selcom. */
export async function handleSelcomWebhook(body = {}) {
  const orderId = String(body.order_id || '');
  if (!orderId) return { status: 'ignored' };
  const txn = await Payment.findOne({ gateway: 'selcom', orderId }).lean();
  if (!txn) return { status: 'unknown' };
  const out = await checkGatewayPayment(txn._id);
  return { status: out.changed ? out.txn?.status || 'settled' : 'unchanged' };
}

// ── AzamPay (mobile money prompt on the payer's phone)
const AZAMPAY_GIVE_UP_MINUTES = 120;

async function startAzamPay({ user, vehicle, plan, pricing, phone, network }) {
  const number = azampay.msisdn(phone);
  if (!number) throw badRequest('Enter the mobile money number to pay from, e.g. 0712 345 678.', { fields: { phone: 'invalid' } });
  if (!azampay.NETWORKS.some((n) => n.value === network)) throw badRequest('Choose your mobile money network.', { fields: { network: 'required' } });
  const txn = await newPayment({
    user,
    vehicle,
    plan,
    pricing,
    method: azampay.networkName(network),
    extra: { gateway: 'azampay', gatewayEnv: config.payments.azampay.env, network, payerMsisdn: `${number.slice(0, 6)}XXX${number.slice(-3)}` },
  });
  // Unique for every order (AzamPay returns it as "utilityref" in the callback).
  const reference = `${txn.id}-${randomToken(6)}`;
  txn.set('externalId', reference);
  await txn.save();
  let sent;
  try {
    sent = await azampay.mnoCheckout({ reference, amount: txn.total, phone: number, network });
  } catch (e) {
    txn.status = 'failed';
    txn.set('failureReason', e.message);
    await txn.save();
    console.error('[azampay] prompt not sent:', e.message);
    throw badRequest(`Payment couldn't start: ${e.message}`);
  }
  txn.gatewayRef = sent.transactionId || reference;
  await txn.save();
  await audit(user, { action: 'Payment started', entityType: 'payment', entityId: txn.id, note: `TSh ${txn.total.toLocaleString('en-GB')} · AzamPay ${azampay.networkName(network)}${azampay.isSandbox() ? ' sandbox' : ''} · ${txn.gatewayRef}` });
  if (plan.kind !== 'boost' && vehicle.status !== 'live') {
    vehicle.paymentStatus = 'pending';
    if (vehicle.status !== 'pending_payment') vehicle.status = 'pending_payment';
    await vehicle.save();
  }
  return { txn, vehicle };
}

/**
 * AzamPay's callback (routes/payments.js). Returns { status, reason } for the log; never throws for a
 * bad callback. Only a verified callback for one of our pending AzamPay payments, for the exact amount,
 * changes anything.
 */
export async function handleAzamPayCallback(body = {}) {
  const check = azampay.verifyCallback(body);
  if (!check.ok) {
    console.warn('[azampay] callback refused:', check.reason);
    return { status: 'refused', reason: check.reason };
  }
  const ref = String(body.utilityref || '');
  const txn = ref ? await Payment.findOne({ gateway: 'azampay', externalId: ref }) : null;
  if (!txn) return { status: 'unknown', reason: 'no payment with that reference' };
  return withLock(txn.id, async () => {
    const fresh = await Payment.findById(txn.id);
    if (fresh.status !== 'pending') return { status: 'ignored', reason: `already ${fresh.status}` };
    const ok = String(body.transactionstatus || '').toLowerCase() === 'success';
    if (ok && Math.round(Number(body.amount)) !== Math.round(fresh.total)) {
      if (!fresh.get('mismatch')) {
        fresh.set('mismatch', `AzamPay reports TSh ${body.amount}, expected TSh ${fresh.total}.`);
        await fresh.save();
        notifyAdmins({ perm: 'payments.view', kind: 'payment', title: `Payment ${fresh.id} needs checking`, body: fresh.get('mismatch'), link: '/admin/payments', refId: fresh.id }).catch(() => {});
      }
      return { status: 'held', reason: 'amount differs' };
    }
    const details = {
      confirmationCode: String(body.reference || body.mnoreference || body.externalreference || ''),
      mnoReference: String(body.mnoreference || body.externalreference || ''),
      gatewayStatus: String(body.message || body.transactionstatus || ''),
      ...(body.operator ? { gatewayMethod: String(body.operator) } : {}),
      ...(check.unverified ? { unverifiedCallback: true } : {}),
    };
    const out = await settleFromGateway(fresh, ok ? 'success' : 'failed', details, null);
    return { status: out.changed ? (ok ? 'paid' : 'failed') : 'ignored' };
  });
}

/** Background check (server.js): settle Pesapal payments whose notification never arrived, give up unanswered AzamPay prompts. */
export async function reconcilePendingPayments() {
  if (!config.payments.providers.some((p) => p === 'pesapal' || p === 'azampay' || p === 'selcom')) return 0;
  // A check that crashed half way leaves "settling": put it back so it's checked again.
  await Payment.updateMany({ status: 'settling', settlingAt: { $lt: new Date(Date.now() - 5 * 60_000).toISOString() } }, { $set: { status: 'pending' } });
  const due = await Payment.find({ gateway: { $in: ['pesapal', 'azampay', 'selcom'] }, status: 'pending', createdAt: { $lt: new Date(Date.now() - 60_000).toISOString() } }).sort({ createdAt: 1 }).limit(50).lean();
  let settled = 0;
  for (const p of due) {
    try {
      if ((await checkGatewayPayment(p._id)).changed) settled += 1;
    } catch (e) {
      console.error(`[payments] check ${p._id}:`, e.message);
    }
  }
  return settled;
}

/**
 * Apply a gateway result. Only `success` publishes a listing — failed, cancelled and pending never do.
 */
export async function settlePayment(txnId, outcome, actor = null) {
  const txn = await Payment.findById(txnId);
  if (!txn) throw badRequest('Payment not found.');
  const was = txn.status === 'settling' ? 'pending' : txn.status;
  txn.status = outcome;
  txn.set('settledAt', new Date().toISOString());
  await txn.save();
  // Every change of a payment's status is in the audit trail (who/what settled it, and when).
  await audit(actor, { action: `Payment ${outcome === 'success' ? 'succeeded' : outcome}`, entityType: 'payment', entityId: txn.id, note: `TSh ${Number(txn.total || 0).toLocaleString('en-GB')} · ${txn.method || '—'} · ${txn.gatewayRef || ''}`.trim(), changes: { status: [was, outcome] } });
  const v = await Vehicle.findById(txn.listingId);
  const before = v?.toObject();
  if (v) {
    // What was bought, as it was when checkout started (older payments: the package as it is now).
    const frozen = txn.get('plan');
    const plan = frozen?.kind ? { ...frozen, id: txn.planId } : (await currentPricing()).find(txn.planId);
    if (outcome === 'success' && plan?.kind === 'boost') {
      // Feature an already-live listing; buying again extends the current boost.
      const days = Number(plan.featuredDays) || Number((await getConfig()).featuredDays) || 7;
      const from = v.featured && v.featuredUntil && new Date(v.featuredUntil) > new Date() ? new Date(v.featuredUntil) : new Date();
      Object.assign(v, { featured: true, featuredUntil: new Date(from.getTime() + days * 864e5).toISOString(), updatedAt: new Date().toISOString() });
      await v.save();
      await audit(actor, { action: 'Featured listing', entityType: 'listing', entityId: v.id, note: `${txn.method === CREDIT_METHOD ? 'Featured slot from a pack' : 'Payment'} ${txn.id}: featured until ${v.featuredUntil.slice(0, 10)}.` });
    } else if (outcome === 'success') {
      const now = new Date();
      Object.assign(v, {
        paymentStatus: 'paid',
        planId: txn.planId,
        status: 'live',
        publishedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + (plan?.validityDays || 60) * 864e5).toISOString(),
        updatedAt: now.toISOString(),
      });
      if (plan?.featuredDays) Object.assign(v, { featured: true, featuredUntil: new Date(now.getTime() + plan.featuredDays * 864e5).toISOString() });
      await v.save();
      const credit = txn.method === CREDIT_METHOD;
      // Buying a pack: this listing uses the first credit, the rest wait on the account.
      if (!credit && plan?.vehicles > 1) await grantPack(txn, plan, v.id);
      notifyAdmins({ perm: 'listings.moderate', kind: 'listing', title: `New listing to verify: ${v.year} ${v.make} ${v.model}`, body: `${v.regNumber || ''} · ${plan?.name || 'Listing'}${credit ? ' (pack credit)' : ''}`, link: `/admin/listings/${v.id}`, refId: v.id }).catch((e) => console.error('[notify] new listing:', e.message));
      await audit(actor, { action: 'Published listing', entityType: 'listing', entityId: v.id, note: credit ? `Published with a ${plan?.name || 'pack'} credit (${txn.id}).` : `Payment ${txn.id} succeeded — auto-published, awaiting document verification.` });
    } else if (plan?.kind !== 'boost') {
      v.paymentStatus = outcome;
      if (v.status !== 'live') v.status = 'pending_payment';
      await v.save();
    }
  }
  if (v && outcome === 'success') {
    vehiclePathOf(v)
      .then((path) => listingChanged(before, v.toObject(), path))
      .catch((e) => console.error('[notify] listing change:', e.message));
  }
  return { txn, vehicle: v };
}

/** Switch off boosts that have run out (runs every few minutes from server.js). */
export async function expireFeatured() {
  const r = await Vehicle.updateMany({ featured: true, featuredUntil: { $lt: new Date().toISOString() } }, { $set: { featured: false } });
  return r.modifiedCount || 0;
}
