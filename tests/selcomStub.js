// A small local stand-in for Selcom Checkout, so the flow can be tested without the internet.
// It checks every request's signature the way Selcom does (HMAC-SHA256 over "timestamp=…&field=value…").
// `pay(orderId, channel)` plays the payer; it also has a clickable payment page at /pay/<order_id>.
import express from 'express';
import crypto from 'node:crypto';

export function startSelcomStub({ vendor = 'TILL60000', apiKey = 'selcom-key', apiSecret = 'selcom-secret', port = 0 } = {}) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const orders = new Map();
  const unb64 = (s) => Buffer.from(String(s || ''), 'base64').toString('utf8');
  const fail = (res, code, message, status = 400) => res.status(status).json({ reference: '', resultcode: code, result: 'FAIL', message, data: [] });

  // Selcom's signature check
  app.use('/v1', (req, res, next) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== `SELCOM ${Buffer.from(apiKey).toString('base64')}`) return fail(res, '401', 'Invalid authorization', 401);
    const ts = req.headers.timestamp;
    if (req.headers['digest-method'] !== 'HS256' || !ts || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(ts)) return fail(res, '403', 'Invalid timestamp or digest method', 403);
    const fields = req.method === 'GET' || req.method === 'DELETE' ? req.query : req.body;
    const keys = String(req.headers['signed-fields'] || '').split(',').filter(Boolean);
    const signed = [`timestamp=${ts}`, ...keys.map((k) => `${k}=${fields[k] ?? ''}`)].join('&');
    const expect = crypto.createHmac('sha256', apiSecret).update(signed).digest('base64');
    if (req.headers.digest !== expect) return fail(res, '403', 'Invalid digest', 403);
    next();
  });

  app.post('/v1/checkout/create-order', (req, res) => {
    const b = req.body;
    for (const k of ['vendor', 'order_id', 'buyer_email', 'buyer_name', 'buyer_phone', 'amount', 'currency', 'payment_methods', 'billing.firstname', 'billing.lastname', 'billing.address_1', 'billing.city', 'billing.state_or_region', 'billing.postcode_or_pobox', 'billing.country', 'billing.phone', 'no_of_items']) {
      if (!b[k]) return fail(res, '400', `Missing ${k}`);
    }
    if (b.vendor !== vendor) return fail(res, '403', 'Invalid vendor');
    if (orders.has(b.order_id)) return fail(res, '400', 'Duplicate order id');
    orders.set(b.order_id, { body: b, payment_status: 'PENDING', creation_date: new Date().toISOString() });
    res.json({
      reference: `0${Math.floor(Math.random() * 1e9)}`,
      resultcode: '000',
      result: 'SUCCESS',
      message: 'Order creation successful',
      data: [{ gateway_buyer_uuid: crypto.randomUUID(), payment_token: '80008000', qr: 'QR', payment_gateway_url: Buffer.from(`http://127.0.0.1:${server.address().port}/pay/${b.order_id}`).toString('base64') }],
    });
  });
  app.get('/v1/checkout/order-status', (req, res) => {
    const o = orders.get(req.query.order_id);
    if (!o) return fail(res, '404', 'Order not found', 404);
    const done = o.payment_status === 'COMPLETED';
    res.json({
      reference: '0289999288',
      resultcode: '000',
      result: 'SUCCESS',
      message: 'Order fetch successful',
      data: [{ order_id: req.query.order_id, creation_date: o.creation_date, amount: o.amount ?? o.body.amount, payment_status: o.payment_status, transid: done ? o.transid : null, channel: done ? o.channel : null, reference: done ? o.reference : null, phone: done ? o.body.buyer_phone : null }],
    });
  });
  app.delete('/v1/checkout/cancel-order', (req, res) => {
    const o = orders.get(req.query.order_id);
    if (!o) return fail(res, '404', 'Order not found', 404);
    if (o.payment_status !== 'PENDING') return fail(res, '400', 'An expired or completed order cannot be cancelled');
    o.payment_status = 'CANCELLED';
    res.json({ reference: '1', resultcode: '000', result: 'SUCCESS', message: 'Order cancelled successfully', data: [] });
  });

  // The payment page
  app.get('/pay/:id', (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return res.status(404).send('Unknown order');
    res.send(`<!doctype html><title>Selcom (test stand-in)</title><body style="font-family:system-ui;max-width:420px;margin:40px auto">
<h1>Selcom (test stand-in)</h1><p>${o.body.buyer_remarks || ''}</p><p><b>TZS ${Number(o.body.amount).toLocaleString('en-GB')}</b></p>
<form method="post" action="/pay/${req.params.id}/mpesa"><button>Pay with M-Pesa</button></form>
<form method="post" action="/pay/${req.params.id}/card" style="margin-top:8px"><button>Pay with Visa card</button></form>
<form method="post" action="/pay/${req.params.id}/cancel" style="margin-top:8px"><button>Cancel</button></form></body>`);
  });
  app.post('/pay/:id/:how', async (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return res.status(404).send('Unknown order');
    if (req.params.how === 'cancel') return res.redirect(unb64(o.body.cancel_url));
    await stub.pay(req.params.id, req.params.how === 'card' ? 'VISA' : 'MPESATZ');
    res.redirect(unb64(o.body.redirect_url));
  });

  const server = app.listen(port);
  const stub = {
    url: () => `http://127.0.0.1:${server.address().port}`,
    orders,
    /** The payer pays: the order is COMPLETED and Selcom calls the webhook (only on success, like Selcom). */
    async pay(orderId, channel = 'MPESATZ', { amount, webhook = true } = {}) {
      const o = orders.get(orderId);
      o.payment_status = 'COMPLETED';
      o.channel = channel;
      o.transid = `T${Date.now()}`;
      o.reference = `R${Math.floor(Math.random() * 1e9)}`;
      if (amount != null) o.amount = String(amount);
      if (webhook) {
        await fetch(unb64(o.body.webhook), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ result: 'SUCCESS', resultcode: '000', order_id: orderId, transid: o.transid, reference: o.reference, channel, amount: o.amount ?? o.body.amount, phone: o.body.buyer_phone, payment_status: 'COMPLETED' }) }).catch(() => {});
      }
    },
    setStatus(orderId, status) {
      orders.get(orderId).payment_status = status;
    },
    close: () => server.close(),
  };
  return stub;
}
