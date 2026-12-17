// Selcom Checkout, against a local stand-in for Selcom (tests/selcomStub.js). Needs MongoDB like api.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startSelcomStub } from './selcomStub.js';

const stub = startSelcomStub();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017/autodealer_test';
process.env.ALLOW_DEMO_LOGIN = 'true';
process.env.ALLOW_DEMO_RESET = 'false';
process.env.UPLOAD_DIR = 'uploads-test';
process.env.SEED_ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
process.env.PAYMENT_PROVIDER = 'selcom';
process.env.SELCOM_VENDOR = 'TILL60000';
process.env.SELCOM_API_KEY = 'selcom-key';
process.env.SELCOM_API_SECRET = 'selcom-secret';
process.env.SELCOM_BASE_URL = stub.url();
process.env.WEB_URL = 'https://example.co.tz';

const { createApp } = await import('../src/app.js');
const { connectDb, disconnectDb } = await import('../src/db.js');
const { seedDatabase } = await import('../src/services/seedDb.js');
const { reconcilePendingPayments } = await import('../src/services/payments.js');
const { Payment, AuditLog } = await import('../src/models/index.js');
const { config } = await import('../src/config.js');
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
async function listings(token) {
  const boot = (await call('GET', '/api/bootstrap', { token })).body;
  return {
    boot,
    unpaid: boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && ['draft', 'pending_payment', 'expired'].includes(x.status)),
    live: boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && x.status === 'live'),
  };
}

before(async () => {
  await connectDb(process.env.MONGODB_URI);
  await seedDatabase({ drop: true });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  config.publicUrl = base; // so the stand-in can call our webhook
});
after(async () => {
  server?.close();
  stub.close();
  await disconnectDb();
  await fs.rm('uploads-test', { recursive: true, force: true });
});

test('checkout sends the payer to Selcom; only a status Selcom confirms publishes', async () => {
  const dealer = await demo('u_dealer1');
  const { boot, unpaid: v } = await listings(dealer);
  assert.deepEqual(boot.gateways, [{ provider: 'selcom', name: 'Selcom', sandbox: false }]);

  const start = await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: v.id, planId: 'dealer-single', method: 'Selcom', gateway: 'selcom' } });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const txn = start.body.payment;
  assert.equal(txn.status, 'pending');
  assert.match(start.body.redirectUrl, /\/pay\//, 'the decoded Selcom payment page');
  const order = stub.orders.get(txn.orderId);
  assert.ok(order, 'order created at Selcom (signature accepted)');
  assert.deepEqual([order.body.amount, order.body.currency, order.body.payment_methods, order.body['billing.country']], [String(txn.total), 'TZS', 'ALL', 'TZ']);
  assert.match(order.body.buyer_phone, /^255\d{9}$/);
  assert.equal(Buffer.from(order.body.redirect_url, 'base64').toString(), `https://example.co.tz/payments/result/${txn.id}`);
  assert.equal(Buffer.from(order.body.webhook, 'base64').toString(), `${base}/api/payments/selcom/webhook`);

  // Not paid: nothing changes. A forged webhook for an unpaid or unknown order does nothing.
  let r = await call('POST', `/api/payments/${txn.id}/check`, { token: dealer, body: {} });
  assert.equal(r.body.payment.status, 'pending');
  r = await call('POST', '/api/payments/selcom/webhook', { body: { order_id: txn.orderId, payment_status: 'COMPLETED', result: 'SUCCESS', resultcode: '000' } });
  assert.equal(r.status, 200);
  assert.equal((await Payment.findById(txn.id).lean()).status, 'pending', 'a webhook alone proves nothing');
  assert.equal((await call('POST', '/api/payments/selcom/webhook', { body: { order_id: 'NOPE' } })).body.message, 'unknown');
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 404);

  // The payer pays with M-Pesa on Selcom's page; Selcom's webhook and the result page arrive together.
  await Promise.all([stub.pay(txn.orderId, 'MPESATZ'), call('POST', `/api/payments/${txn.id}/check`, { token: dealer, body: {} })]);
  const paid = await Payment.findById(txn.id).lean();
  assert.equal(paid.status, 'success');
  assert.equal(paid.method, 'M-Pesa');
  assert.equal(paid.gatewayMethod, 'MPESATZ');
  assert.equal(await AuditLog.countDocuments({ entityId: txn.id, action: 'Payment succeeded' }), 1, 'settled exactly once');
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 200);
});

test('cards, cancelled, rejected, wrong-amount and abandoned orders', async () => {
  const dealer = await demo('u_dealer1');
  const { live } = await listings(dealer);
  const boost = async () => (await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: live.id, planId: 'feature-boost', method: 'Selcom' } })).body.payment;

  const card = await boost();
  await stub.pay(card.orderId, 'VISA');
  assert.equal((await Payment.findById(card.id).lean()).method, 'Visa card');

  // Back through the cancel link: the order is closed at Selcom so it can't be paid later.
  const c = await boost();
  const r = await call('POST', `/api/payments/${c.id}/check`, { token: dealer, body: { cancelled: true } });
  assert.equal(r.body.payment.status, 'cancelled');
  assert.equal(stub.orders.get(c.orderId).payment_status, 'CANCELLED');

  const rej = await boost();
  stub.setStatus(rej.orderId, 'REJECTED');
  assert.equal((await call('POST', `/api/payments/${rej.id}/check`, { token: dealer, body: {} })).body.payment.status, 'failed');

  const odd = await boost();
  await stub.pay(odd.orderId, 'MPESATZ', { amount: 100 });
  const held = await Payment.findById(odd.id).lean();
  assert.equal(held.status, 'pending', 'a different amount is held for an admin');
  assert.match(held.mismatch, /expected TSh/);

  // Paid but the webhook never came / abandoned for over a day: the background check settles both.
  const quiet = await boost();
  await stub.pay(quiet.orderId, 'AIRTELMONEY', { webhook: false });
  const old = await boost();
  await Payment.updateMany({ _id: { $in: [quiet.id, old.id] } }, { $set: { createdAt: new Date(Date.now() - 25 * 3600e3).toISOString() } });
  await reconcilePendingPayments();
  assert.equal((await Payment.findById(quiet.id).lean()).status, 'success');
  assert.equal((await Payment.findById(old.id).lean()).status, 'cancelled');
  assert.equal(stub.orders.get(old.orderId).payment_status, 'CANCELLED');
});

test('wrong Selcom keys give a clear error', async () => {
  const dealer = await demo('u_dealer1');
  const { live } = await listings(dealer);
  const secret = config.payments.selcom.apiSecret;
  config.payments.selcom.apiSecret = 'wrong';
  try {
    const r = await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: live.id, planId: 'feature-boost', method: 'Selcom' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /SELCOM_API_SECRET/);
  } finally {
    config.payments.selcom.apiSecret = secret;
  }
});
