// Pesapal checkout, against a local stand-in for Pesapal (tests/pesapalStub.js). Needs MongoDB like api.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startPesapalStub } from './pesapalStub.js';

const stub = startPesapalStub();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017/autodealer_test';
process.env.ALLOW_DEMO_LOGIN = 'true';
process.env.ALLOW_DEMO_RESET = 'false';
process.env.UPLOAD_DIR = 'uploads-test';
process.env.SEED_ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
process.env.PAYMENT_PROVIDER = 'pesapal';
process.env.PESAPAL_ENV = 'sandbox';
process.env.PESAPAL_CONSUMER_KEY = 'test-key';
process.env.PESAPAL_CONSUMER_SECRET = 'test-secret';
process.env.PESAPAL_BASE_URL = stub.url();
process.env.PUBLIC_URL = 'https://api.example.co.tz';
process.env.WEB_URL = 'https://example.co.tz';

const { createApp } = await import('../src/app.js');
const { connectDb, disconnectDb } = await import('../src/db.js');
const { seedDatabase } = await import('../src/services/seedDb.js');
const { reconcilePendingPayments } = await import('../src/services/payments.js');
const { Payment } = await import('../src/models/index.js');
const fs = await import('node:fs/promises');

let server;
let base;
async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
const demo = async (userId) => (await call('POST', '/api/auth/demo-login', { body: { userId } })).body.token;

/** A listing of u_dealer1's that is waiting for payment. */
async function unpaidListing(token) {
  const boot = (await call('GET', '/api/bootstrap', { token })).body;
  const v = boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && ['draft', 'pending_payment', 'expired'].includes(x.status) && x.status !== 'blocked_duplicate');
  assert.ok(v, 'the seed has an unpaid dealer listing');
  return v;
}

before(async () => {
  await connectDb(process.env.MONGODB_URI);
  await seedDatabase({ drop: true });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  stub.close();
  await disconnectDb();
  await fs.rm('uploads-test', { recursive: true, force: true });
});

test('checkout sends the payer to Pesapal and publishes only after Pesapal confirms', async () => {
  const dealer = await demo('u_dealer1');
  const boot = (await call('GET', '/api/bootstrap', { token: dealer })).body;
  assert.deepEqual(boot.gateway, { provider: 'pesapal', name: 'Pesapal', sandbox: true });
  assert.equal(boot.demo.mockPayments, false);
  const v = await unpaidListing(dealer);

  // A simulated outcome is ignored with a real gateway.
  const start = await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: v.id, planId: 'dealer-single', method: 'Mobile money', outcome: 'success' } });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  assert.match(start.body.redirectUrl, /\/pay\//);
  const txn = start.body.payment;
  assert.equal(txn.status, 'pending');
  assert.equal(start.body.vehicle.status, 'pending_payment');
  const order = stub.orders.get(txn.gatewayRef);
  assert.ok(order, 'order created at Pesapal');
  assert.equal(order.body.amount, txn.total);
  assert.equal(order.body.currency, 'TZS');
  assert.equal(order.body.callback_url, `https://example.co.tz/payments/result/${txn.id}`);
  assert.match(order.body.id, new RegExp(`^${txn.id}-`));
  assert.equal(stub.ipns[0].url, 'https://api.example.co.tz/api/payments/pesapal/ipn');
  assert.equal(stub.ipns[0].ipn_notification_type_description, 'GET');

  // Not paid yet: checking changes nothing, and the listing is still hidden.
  let chk = await call('POST', `/api/payments/${txn.id}/check`, { token: dealer, body: {} });
  assert.equal(chk.body.payment.status, 'pending');
  assert.equal(chk.body.changed, false);
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 404);

  // Someone else can't look at it, and a forged IPN for an unknown order does nothing.
  assert.equal((await call('POST', `/api/payments/${txn.id}/check`, { token: await demo('u_dealer2'), body: {} })).status, 404);
  const forged = await call('GET', '/api/payments/pesapal/ipn?OrderTrackingId=nope&OrderNotificationType=IPNCHANGE');
  assert.equal(forged.body.status, 500);

  // An IPN arrives before the payment is complete: still pending (the IPN alone proves nothing).
  let ipn = await call('GET', `/api/payments/pesapal/ipn?OrderTrackingId=${txn.gatewayRef}&OrderMerchantReference=${order.body.id}&OrderNotificationType=IPNCHANGE`);
  assert.deepEqual(ipn.body, { orderNotificationType: 'IPNCHANGE', orderTrackingId: txn.gatewayRef, orderMerchantReference: order.body.id, status: 200 });
  assert.equal((await Payment.findById(txn.id).lean()).status, 'pending');

  // The payer pays on Pesapal's page; the IPN and the result page arrive at the same moment.
  stub.setStatus(txn.gatewayRef, 1);
  const [a, b] = await Promise.all([
    call('GET', `/api/payments/pesapal/ipn?OrderTrackingId=${txn.gatewayRef}&OrderMerchantReference=${order.body.id}&OrderNotificationType=IPNCHANGE`),
    call('POST', `/api/payments/${txn.id}/check`, { token: dealer, body: {} }),
  ]);
  assert.equal(a.body.status, 200);
  assert.equal(b.status, 200);
  const paid = await Payment.findById(txn.id).lean();
  assert.equal(paid.status, 'success');
  assert.equal(paid.method, 'M-Pesa');
  assert.equal(paid.gatewayMethod, 'MpesaTZ');
  assert.equal(paid.confirmationCode, 'QK12AB34CD');
  const pub = await call('GET', `/api/vehicles/${v.id}`);
  assert.equal(pub.status, 200, 'live after Pesapal confirmed');
  const { AuditLog } = await import('../src/models/index.js');
  assert.equal(await AuditLog.countDocuments({ entityId: txn.id, action: 'Payment succeeded' }), 1, 'settled exactly once');

  // A later IPN for the same order changes nothing.
  ipn = await call('POST', '/api/payments/pesapal/ipn', { body: { OrderTrackingId: txn.gatewayRef, OrderNotificationType: 'IPNCHANGE' } });
  assert.equal(ipn.body.status, 200);
  assert.equal((await Payment.findById(txn.id).lean()).status, 'success');
});

test('failed, cancelled, wrong-amount and abandoned payments never publish', async () => {
  const dealer = await demo('u_dealer1');
  const v = await unpaidListing(dealer);
  const start = async () => (await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: v.id, planId: 'dealer-single', method: 'Card' } })).body.payment;

  const t1 = await start();
  stub.setStatus(t1.gatewayRef, 2);
  let r = await call('POST', `/api/payments/${t1.id}/check`, { token: dealer, body: {} });
  assert.equal(r.body.payment.status, 'failed');
  assert.notEqual(r.body.vehicle.status, 'live');

  const t2 = await start();
  r = await call('POST', `/api/payments/${t2.id}/check`, { token: dealer, body: { cancelled: true } });
  assert.equal(r.body.payment.status, 'cancelled', 'came back through the cancel link without paying');

  const t3 = await start();
  stub.setStatus(t3.gatewayRef, 1, { amount: 100 });
  r = await call('POST', `/api/payments/${t3.id}/check`, { token: dealer, body: {} });
  assert.equal(r.body.payment.status, 'pending', 'a different amount is held for an admin');
  assert.match((await Payment.findById(t3.id).lean()).mismatch, /expected TZS/);
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 404);

  // The background check: a completed payment whose IPN never came, and one abandoned for over a day.
  const t4 = await start();
  stub.setStatus(t4.gatewayRef, 1);
  const t5 = await start();
  const old = new Date(Date.now() - 25 * 3600e3).toISOString();
  await Payment.updateMany({ _id: { $in: [t4.id, t5.id] } }, { $set: { createdAt: old } });
  assert.equal(await reconcilePendingPayments(), 2);
  assert.equal((await Payment.findById(t4.id).lean()).status, 'success');
  assert.equal((await Payment.findById(t5.id).lean()).status, 'cancelled');
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 200);
});

test('bad Pesapal keys give a clear error and leave the listing unpaid', async () => {
  const { config } = await import('../src/config.js');
  const { resetPesapal } = await import('../src/services/pesapal.js');
  const good = config.payments.pesapal.consumerSecret;
  config.payments.pesapal.consumerSecret = 'wrong';
  resetPesapal();
  try {
    const dealer = await demo('u_dealer1');
    const boot = (await call('GET', '/api/bootstrap', { token: dealer })).body;
    const v = boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && x.status === 'live');
    const r = await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: v.id, planId: 'feature-boost', method: 'Card' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error || r.body.message, /PESAPAL_CONSUMER_KEY/);
  } finally {
    config.payments.pesapal.consumerSecret = good;
    resetPesapal();
  }
});
