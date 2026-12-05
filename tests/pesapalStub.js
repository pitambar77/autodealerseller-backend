// A small local stand-in for Pesapal API 3.0, so the payment flow can be tested without the internet.
// Same paths and JSON shapes as https://cybqa.pesapal.com/pesapalv3. `setStatus(trackingId, code, extra)`
// plays the payer: 1 COMPLETED, 2 FAILED, 3 REVERSED, 0 INVALID (not paid yet).
import express from 'express';
import crypto from 'node:crypto';

export function startPesapalStub({ key = 'test-key', secret = 'test-secret', port = 0 } = {}) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const tokens = new Set();
  const ipns = [];
  const orders = new Map();
  const calls = [];

  app.use((req, _res, next) => {
    calls.push(`${req.method} ${req.path}`);
    next();
  });
  const authed = (req, res, next) => {
    const t = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!tokens.has(t)) return res.status(401).json({ error: { error_type: 'authentication_error', code: 'invalid_token', message: 'Invalid access token' }, status: '401' });
    next();
  };

  app.post('/api/Auth/RequestToken', (req, res) => {
    if (req.body.consumer_key !== key || req.body.consumer_secret !== secret) {
      return res.json({ token: null, expiryDate: null, error: { error_type: 'api_error', code: 'invalid_consumer_key_or_secret_provided', message: '' }, status: '500', message: 'Request processed successfully' });
    }
    const token = crypto.randomUUID();
    tokens.add(token);
    res.json({ token, expiryDate: new Date(Date.now() + 5 * 60_000).toISOString(), error: null, status: '200', message: 'Request processed successfully' });
  });
  app.get('/api/URLSetup/GetIpnList', authed, (_req, res) => res.json(ipns));
  app.post('/api/URLSetup/RegisterIPN', authed, (req, res) => {
    const ipn = { url: req.body.url, created_date: new Date().toISOString(), ipn_id: crypto.randomUUID(), notification_type: 0, ipn_notification_type_description: req.body.ipn_notification_type, ipn_status: 1, ipn_status_description: 'Active', error: null, status: '200' };
    ipns.push(ipn);
    res.json(ipn);
  });
  app.post('/api/Transactions/SubmitOrderRequest', authed, (req, res) => {
    const b = req.body;
    if (!ipns.some((i) => i.ipn_id === b.notification_id)) return res.json({ error: { error_type: 'api_error', code: 'invalid_notification_id', message: 'Invalid notification id' }, status: '500' });
    if ([...orders.values()].some((o) => o.body.id === b.id)) return res.json({ error: { error_type: 'api_error', code: 'duplicate_merchant_reference', message: 'Duplicate merchant reference' }, status: '500' });
    const id = crypto.randomUUID();
    orders.set(id, { body: b, code: 0, extra: {} });
    res.json({ order_tracking_id: id, merchant_reference: b.id, redirect_url: `http://127.0.0.1:${server.address().port}/pay/${id}`, error: null, status: '200' });
  });
  app.get('/api/Transactions/GetTransactionStatus', authed, (req, res) => {
    const o = orders.get(req.query.orderTrackingId);
    if (!o) return res.json({ status_code: 0, payment_status_description: 'INVALID', error: { error_type: 'api_error', code: 'payment_details_not_found', message: 'Pending Payment' }, status: '500' });
    const desc = ['INVALID', 'COMPLETED', 'FAILED', 'REVERSED'][o.code];
    res.json({
      payment_method: o.code === 1 ? 'MpesaTZ' : '',
      amount: o.extra.amount ?? o.body.amount,
      created_date: new Date().toISOString(),
      confirmation_code: o.code === 1 ? 'QK12AB34CD' : '',
      payment_status_description: desc,
      description: '',
      message: 'Request processed successfully',
      payment_account: o.code === 1 ? '2557XXXXX678' : '',
      call_back_url: o.body.callback_url,
      status_code: o.code,
      merchant_reference: o.body.id,
      currency: o.extra.currency ?? o.body.currency,
      error: o.code === 0 ? { error_type: 'api_error', code: 'payment_details_not_found', message: 'Pending Payment' } : { error_type: null, code: null, message: null },
      status: '200',
    });
  });

  // A pretend payment page, so the flow can be clicked through in a browser.
  const ipnFor = (o) => ipns.find((i) => i.ipn_id === o.body.notification_id);
  const back = (o, id, url) => `${url}${url.includes('?') ? '&' : '?'}OrderTrackingId=${id}&OrderMerchantReference=${encodeURIComponent(o.body.id)}&OrderNotificationType=CALLBACKURL`;
  app.get('/pay/:id', (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return res.status(404).send('Unknown order');
    res.send(`<!doctype html><meta name="viewport" content="width=device-width"><title>Pesapal (test stand-in)</title>
<body style="font-family:system-ui;max-width:420px;margin:40px auto;padding:0 16px">
<h1>Pesapal (test stand-in)</h1><p>${o.body.description}</p><p><b>${o.body.currency} ${Number(o.body.amount).toLocaleString('en-GB')}</b></p>
<form method="post" action="/pay/${req.params.id}/complete"><button style="padding:10px 16px">Pay with M-Pesa</button></form>
<form method="post" action="/pay/${req.params.id}/fail" style="margin-top:8px"><button style="padding:10px 16px">Decline</button></form>
<form method="post" action="/pay/${req.params.id}/cancel" style="margin-top:8px"><button style="padding:10px 16px">Cancel</button></form></body>`);
  });
  const finish = (code) => async (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return res.status(404).send('Unknown order');
    o.code = code;
    const ipn = ipnFor(o);
    if (ipn) fetch(back(o, req.params.id, ipn.url).replace('CALLBACKURL', 'IPNCHANGE')).catch(() => {}); // like Pesapal: notify the merchant too
    res.redirect(back(o, req.params.id, o.body.callback_url));
  };
  app.post('/pay/:id/complete', finish(1));
  app.post('/pay/:id/fail', finish(2));
  app.post('/pay/:id/cancel', (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return res.status(404).send('Unknown order');
    res.redirect(back(o, req.params.id, o.body.cancellation_url || o.body.callback_url));
  });

  const server = app.listen(port);
  return {
    url: () => `http://127.0.0.1:${server.address().port}`,
    orders,
    ipns,
    calls,
    setStatus(trackingId, code, extra = {}) {
      const o = orders.get(trackingId);
      if (!o) throw new Error(`No order ${trackingId}`);
      o.code = code;
      o.extra = extra;
    },
    close: () => server.close(),
  };
}
