// AzamPay mobile money checkout, against a local stand-in for AzamPay (tests/azampayStub.js). Needs MongoDB like api.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startAzamPayStub } from './azampayStub.js';

const stub = startAzamPayStub();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017/autodealer_test';
process.env.ALLOW_DEMO_LOGIN = 'true';
process.env.ALLOW_DEMO_RESET = 'false';
process.env.UPLOAD_DIR = 'uploads-test';
process.env.SEED_ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
process.env.PAYMENT_PROVIDER = 'azampay';
process.env.AZAMPAY_ENV = 'live';
process.env.AZAMPAY_APP_NAME = 'autodealer-test';
process.env.AZAMPAY_CLIENT_ID = 'client-1';
process.env.AZAMPAY_CLIENT_SECRET = 'secret-1';
process.env.AZAMPAY_API_KEY = 'api-key-1';
process.env.AZAMPAY_PUBLIC_KEY = stub.publicKeyPem;
process.env.AZAMPAY_AUTH_URL = stub.url();
process.env.AZAMPAY_CHECKOUT_URL = stub.url();
process.env.PUBLIC_URL = 'https://api.example.co.tz';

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
async function unpaidListing(token) {
  const boot = (await call('GET', '/api/bootstrap', { token })).body;
  const v = boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && ['draft', 'pending_payment', 'expired'].includes(x.status));
  assert.ok(v, 'the seed has an unpaid dealer listing');
  return v;
}
const pay = (token, v, extra = {}) => call('POST', '/api/payments/checkout', { token, body: { listingId: v.id, planId: 'dealer-single', method: 'Mobile money', phone: '0712 345 678', network: 'Mpesa', ...extra } });

before(async () => {
  await connectDb(process.env.MONGODB_URI);
  await seedDatabase({ drop: true });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  stub.setCallbackUrl(`${base}/api/payments/azampay/callback`);
});
after(async () => {
  server?.close();
  stub.close();
  await disconnectDb();
  await fs.rm('uploads-test', { recursive: true, force: true });
});

test('a prompt goes to the phone; only a signed callback for the right amount publishes', async () => {
  const dealer = await demo('u_dealer1');
  const boot = (await call('GET', '/api/bootstrap', { token: dealer })).body;
  assert.deepEqual(boot.gateways, [{ provider: 'azampay', name: 'AzamPay', sandbox: false }]);
  const v = await unpaidListing(dealer);

  assert.equal((await pay(dealer, v, { phone: '12345' })).status, 400, 'a Tanzanian mobile number is required');
  assert.equal((await pay(dealer, v, { network: 'Vodafone' })).status, 400, 'a supported network is required');

  const start = await pay(dealer, v);
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const txn = start.body.payment;
  assert.equal(txn.status, 'pending');
  assert.equal(txn.method, 'M-Pesa');
  assert.equal(start.body.redirectUrl, undefined, 'no page to visit: the prompt is on the phone');
  const order = stub.orders.at(-1);
  assert.deepEqual([order.accountNumber, order.amount, order.currency, order.provider], ['255712345678', String(txn.total), 'TZS', 'Mpesa']);
  assert.match(order.externalId, new RegExp(`^${txn.id}-`));

  // Forgeries and mistakes change nothing.
  let r = await call('POST', '/api/payments/azampay/callback', { body: { ...stub.body(order, 'success'), signature: undefined } });
  assert.equal(r.status, 401, 'unsigned');
  r = await call('POST', '/api/payments/azampay/callback', { body: stub.body(order, 'failure', { transactionstatus: 'success' }) });
  assert.equal(r.status, 401, 'a failure re-labelled as success breaks the signature');
  r = await call('POST', '/api/payments/azampay/callback', { body: stub.body({ ...order, externalId: 'TXN000-nope' }, 'success') });
  assert.equal(r.body.message, 'unknown');
  r = await call('POST', '/api/payments/azampay/callback', { body: stub.body({ ...order, amount: 100 }, 'success') });
  assert.equal(r.body.message, 'held', 'wrong amount is held for an admin');
  assert.equal((await Payment.findById(txn.id).lean()).status, 'pending');
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 404);

  // The payer approves on the phone: AzamPay's signed callback (sent twice) publishes once.
  const [a, b] = await Promise.all([stub.callback(order, 'success'), stub.callback(order, 'success')]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const paid = await Payment.findById(txn.id).lean();
  assert.equal(paid.status, 'success');
  assert.equal(paid.mnoReference, order.transactionId);
  assert.equal(await AuditLog.countDocuments({ entityId: txn.id, action: 'Payment succeeded' }), 1, 'settled exactly once');
  assert.equal((await call('GET', `/api/vehicles/${v.id}`)).status, 200);
  const chk = await call('POST', `/api/payments/${txn.id}/check`, { token: dealer, body: {} });
  assert.equal(chk.body.payment.status, 'success');
});

test('declined and unanswered prompts never publish', async () => {
  const dealer = await demo('u_dealer1');
  const boot = (await call('GET', '/api/bootstrap', { token: dealer })).body;
  const live = boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && x.status === 'live');
  const boost = (extra) => call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: live.id, planId: 'feature-boost', method: 'Mobile money', phone: '+255 754 000 111', network: 'Airtel', ...extra } });

  const t1 = (await boost()).body.payment;
  await stub.callback(stub.orders.at(-1), 'failure');
  assert.equal((await Payment.findById(t1.id).lean()).status, 'failed');

  const t2 = (await boost({ network: 'Tigo' })).body.payment;
  assert.equal(stub.orders.at(-1).provider, 'Tigo');
  await Payment.updateOne({ _id: t2.id }, { $set: { createdAt: new Date(Date.now() - 3 * 3600e3).toISOString() } });
  assert.ok((await reconcilePendingPayments()) >= 1);
  assert.equal((await Payment.findById(t2.id).lean()).status, 'cancelled');
});

test('live mode refuses unverified callbacks; bad app details give a clear error', async () => {
  const { resetAzamPay } = await import('../src/services/azampay.js');
  const dealer = await demo('u_dealer1');
  const boot = (await call('GET', '/api/bootstrap', { token: dealer })).body;
  const live = boot.vehicles.find((x) => x.sellerId === 'u_dealer1' && x.status === 'live');
  const key = config.payments.azampay.publicKey;
  try {
    // No key and no password in live mode: refused, so nobody can fake a payment.
    const t = (await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: live.id, planId: 'feature-boost', method: 'x', phone: '0712345678', network: 'Halopesa' } })).body.payment;
    config.payments.azampay.publicKey = '';
    const r = await call('POST', '/api/payments/azampay/callback', { body: { ...stub.body(stub.orders.at(-1), 'success'), signature: undefined } });
    assert.equal(r.status, 401);
    assert.equal((await Payment.findById(t.id).lean()).status, 'pending');
    // With the callback password set instead, the password is what counts.
    config.payments.azampay.callbackPassword = 'pw-123';
    assert.equal((await call('POST', '/api/payments/azampay/callback', { body: { ...stub.body(stub.orders.at(-1), 'success'), password: 'wrong' } })).status, 401);
    assert.equal((await call('POST', '/api/payments/azampay/callback', { body: { ...stub.body(stub.orders.at(-1), 'success'), password: 'pw-123' } })).status, 200);
    assert.equal((await Payment.findById(t.id).lean()).status, 'success');
  } finally {
    config.payments.azampay.publicKey = key;
    config.payments.azampay.callbackPassword = '';
  }
  const secret = config.payments.azampay.clientSecret;
  config.payments.azampay.clientSecret = 'wrong';
  resetAzamPay();
  try {
    const r = await call('POST', '/api/payments/checkout', { token: dealer, body: { listingId: live.id, planId: 'feature-boost', method: 'x', phone: '0712345678', network: 'Mpesa' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /AZAMPAY_CLIENT_SECRET/);
  } finally {
    config.payments.azampay.clientSecret = secret;
    resetAzamPay();
  }
});
