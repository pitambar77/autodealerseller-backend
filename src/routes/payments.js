import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { Payment, User, Vehicle } from '../models/index.js';
import { ah, parse, badRequest, forbidden, notFound, unauthorized } from '../lib/http.js';
import { requireRole, requireAuth, requireTeamPermission, SELLER_ROLES } from '../middleware/auth.js';
import { startCheckout, settlePayment, useCredit, checkGatewayPayment, handleAzamPayCallback, handleSelcomWebhook, OUTCOMES } from '../services/payments.js';
import { clean, ownerVehicle, privateUser } from '../services/serialize.js';
import { BOOST_PLAN } from '../shared/site.js';
import { can } from '../services/access.js';
import { findDuplicates } from './vehicles.js';
import { audit } from '../services/audit.js';

const r = Router();

/**
 * Renewing an expired listing: another seller may have listed the same vehicle meanwhile, so the duplicate
 * check runs again before the listing can be paid for or published with a credit.
 */
async function checkRenewal(v) {
  if (v.status !== 'expired') return;
  const duplicates = await findDuplicates(v, v.id);
  if (!duplicates.length) return;
  v.set({ status: 'blocked_duplicate', duplicateOf: duplicates.map((x) => x.id) });
  await v.save();
  await audit(null, { action: 'Blocked duplicate', entityType: 'listing', entityId: v.id, note: `On renewal: matches ${duplicates.map((x) => x.id).join(', ')} on ${duplicates[0].matchedOn.join(' & ')}.` });
  throw badRequest('Another active listing already uses this registration number or VIN, so this listing cannot be renewed. See Listing status for how to fix it.', { reason: 'duplicate', duplicates });
}

/** Pay the listing fee. In mock mode `outcome` simulates the gateway result. */
r.post(
  '/checkout',
  requireRole(...SELLER_ROLES),
  requireTeamPermission('listings.publish'),
  ah(async (req, res) => {
    const d = parse(z.object({ listingId: z.string(), planId: z.string(), method: z.string().max(30), outcome: z.enum(OUTCOMES).optional(), gateway: z.enum(['pesapal', 'azampay', 'selcom']).optional(), phone: z.string().max(24).optional(), network: z.string().max(20).optional() }), req.body);
    const v = await Vehicle.findById(d.listingId);
    if (!v) throw notFound('Listing not found.');
    if (v.sellerId !== req.user.id) throw forbidden('You can only pay for your own listings.');
    if (v.status === 'blocked_duplicate') throw badRequest('This listing is blocked as a duplicate. It cannot be paid for until an admin releases it.');
    if (d.planId !== BOOST_PLAN.id && !['pending_payment', 'draft', 'expired'].includes(v.status)) {
      throw badRequest(v.status === 'live' ? 'This listing is already paid and live.' : `A ${v.status.replace(/_/g, ' ')} listing can't be paid for.`);
    }
    if (d.planId !== BOOST_PLAN.id) await checkRenewal(v);
    const { txn, vehicle, redirectUrl } = await startCheckout({ user: req.user, vehicle: v, planId: d.planId, method: d.method, outcome: d.outcome, gateway: d.gateway, phone: d.phone, network: d.network });
    // With a real gateway the payer continues on its page (redirectUrl) and comes back to the result page.
    res.status(201).json({ payment: clean(txn), vehicle: vehicle && ownerVehicle(vehicle), user: privateUser(await User.findById(req.user.id).lean()), ...(redirectUrl ? { redirectUrl } : {}) });
  }),
);

/** Publish a listing, or feature a live one, with a credit from a pack the seller already paid for (no payment). */
r.post(
  '/use-credit',
  requireRole(...SELLER_ROLES),
  requireTeamPermission('listings.publish'),
  ah(async (req, res) => {
    const d = parse(z.object({ listingId: z.string(), kind: z.enum(['listing', 'feature']).default('listing') }), req.body);
    const v = await Vehicle.findById(d.listingId);
    if (!v) throw notFound('Listing not found.');
    if (v.sellerId !== req.user.id) throw forbidden('You can only publish your own listings.');
    if (v.status === 'blocked_duplicate') throw badRequest('This listing is blocked as a duplicate. It cannot be published until an admin releases it.');
    if (d.kind === 'listing' && !['pending_payment', 'draft', 'expired'].includes(v.status)) {
      throw badRequest(v.status === 'live' ? 'This listing is already live.' : `A ${v.status.replace(/_/g, ' ')} listing can't be published.`);
    }
    if (d.kind === 'listing') await checkRenewal(v);
    const { txn, vehicle, user } = await useCredit({ user: req.user, vehicle: v, kind: d.kind });
    res.status(201).json({ payment: clean(txn), vehicle: vehicle && ownerVehicle(vehicle), user: privateUser(user) });
  }),
);

/**
 * Ask the gateway for the latest state of one of your payments (the result page calls this while it waits).
 * `cancelled: true` when the payer came back through the gateway's cancel link.
 */
r.post(
  '/:id/check',
  requireAuth,
  ah(async (req, res) => {
    const { cancelled } = parse(z.object({ cancelled: z.boolean().optional() }), req.body || {});
    const txn = await Payment.findById(req.params.id);
    if (!txn) throw notFound('Payment not found.');
    const staff = req.user.role === 'admin' && can(req.perms, 'payments.view');
    if (txn.userId !== req.user.id && !staff) throw notFound('Payment not found.');
    let out = { txn, changed: false };
    if (txn.status === 'pending' && ['pesapal', 'azampay', 'selcom'].includes(txn.get('gateway'))) {
      try {
        out = await checkGatewayPayment(txn.id, { actor: req.user, cancelled: !!cancelled && txn.userId === req.user.id });
      } catch (e) {
        console.error(`[pesapal] check ${txn.id}:`, e.message);
        return res.json({ payment: clean(txn), changed: false, checkError: "We couldn't reach the payment gateway just now. We'll keep checking." });
      }
    }
    const t = out.txn || txn;
    const v = out.vehicle || (await Vehicle.findById(t.listingId));
    res.json({ payment: clean(t), vehicle: v && v.sellerId === req.user.id ? ownerVehicle(v) : undefined, changed: !!out.changed });
  }),
);

/**
 * Pesapal's payment notification (IPN), registered as PUBLIC_URL/api/payments/pesapal/ipn (GET).
 * It carries no signature, so it only triggers a status check with Pesapal; it never settles anything itself.
 */
const pesapalIpn = ah(async (req, res) => {
  const q = { ...(req.body && typeof req.body === 'object' ? req.body : {}), ...req.query };
  const trackingId = String(q.OrderTrackingId || q.orderTrackingId || '');
  const reply = (status) => res.json({ orderNotificationType: q.OrderNotificationType || 'IPNCHANGE', orderTrackingId: trackingId, orderMerchantReference: q.OrderMerchantReference || '', status });
  if (!config.payments.providers.includes('pesapal') || !trackingId) return reply(500);
  const txn = await Payment.findOne({ gatewayRef: trackingId }).lean();
  if (!txn) return reply(500);
  try {
    await checkGatewayPayment(txn._id);
    return reply(200);
  } catch (e) {
    console.error(`[pesapal] IPN ${txn._id}:`, e.message);
    return reply(500); // Pesapal tries again later
  }
});
r.get('/pesapal/ipn', pesapalIpn);
r.post('/pesapal/ipn', pesapalIpn);

/**
 * Selcom's webhook (sent to the URL given with each order: PUBLIC_URL/api/payments/selcom/webhook).
 * It only triggers a status check with Selcom; it never settles anything itself.
 */
r.post(
  '/selcom/webhook',
  ah(async (req, res) => {
    if (!config.payments.providers.includes('selcom')) return res.status(404).json({ result: 'FAIL', resultcode: '404' });
    try {
      const out = await handleSelcomWebhook(req.body || {});
      res.json({ result: 'SUCCESS', resultcode: '000', message: out.status });
    } catch (e) {
      console.error('[selcom] webhook:', e.message);
      res.status(500).json({ result: 'FAIL', resultcode: '999', message: 'Try again later' }); // Selcom may retry
    }
  }),
);

/**
 * AzamPay's payment callback: register PUBLIC_URL/api/payments/azampay/callback in the AzamPay portal.
 * Accepted only when signed by AzamPay (AZAMPAY_PUBLIC_KEY) or carrying the callback password, for one of
 * our pending payments and the exact amount (services/payments.js → handleAzamPayCallback).
 */
r.post(
  '/azampay/callback',
  ah(async (req, res) => {
    if (!config.payments.providers.includes('azampay')) return res.status(404).json({ success: false });
    const out = await handleAzamPayCallback(req.body || {});
    if (out.status === 'refused') return res.status(401).json({ success: false, message: 'Callback not verified.' });
    res.json({ success: true, message: out.status });
  }),
);

/**
 * Settle a pending payment. Admins can always do this; in mock mode the payer can too
 * (the "Simulate bank confirmation" buttons on the payment result page).
 */
r.post(
  '/:id/resolve',
  requireAuth,
  ah(async (req, res) => {
    const { outcome } = parse(z.object({ outcome: z.enum(['success', 'failed']) }), req.body);
    const txn = await Payment.findById(req.params.id);
    if (!txn) throw notFound('Payment not found.');
    const mockPayer = config.payments.provider === 'mock' && txn.userId === req.user.id;
    // Admin staff confirm or fail a payment through a maker-checker request (Admin → Payments → Adjust).
    if (req.user.role === 'admin') throw forbidden('Marking a payment paid or failed needs approval: use "Request adjustment" on the payment.');
    if (!mockPayer) throw forbidden();
    if (txn.status !== 'pending') throw badRequest('Only pending payments can be confirmed.');
    const { txn: t, vehicle } = await settlePayment(txn.id, outcome, req.user);
    res.json({ payment: clean(t), vehicle: vehicle && ownerVehicle(vehicle) });
  }),
);

/**
 * Gateway webhook. Expects JSON { txnId, status: 'success' | 'failed' } and an
 * X-Signature header = HMAC-SHA256(rawBody, PAYMENT_WEBHOOK_SECRET). Adapt to your gateway's format.
 */
r.post(
  '/webhook',
  ah(async (req, res) => {
    if (!config.payments.webhookSecret) throw notFound();
    const expected = crypto.createHmac('sha256', config.payments.webhookSecret).update(req.rawBody || '').digest('hex');
    const got = String(req.headers['x-signature'] || '');
    if (expected.length !== got.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got))) throw unauthorized('Bad signature.');
    const { txnId, status } = req.body || {};
    if (!['success', 'failed'].includes(status)) throw badRequest('Unknown status.');
    await settlePayment(txnId, status, null);
    res.json({ ok: true });
  }),
);

export default r;
