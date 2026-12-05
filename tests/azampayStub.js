// A small local stand-in for AzamPay (token + mobile money checkout), so the flow can be tested without
// the internet. `callback(order, status)` plays AzamPay calling the merchant, signed with a test RSA key
// (pass its public key to the API as AZAMPAY_PUBLIC_KEY).
import express from 'express';
import crypto from 'node:crypto';

export function startAzamPayStub({ appName = 'autodealer-test', clientId = 'client-1', clientSecret = 'secret-1', apiKey = 'api-key-1', port = 0, callbackUrl = null } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const tokens = new Set();
  const orders = [];
  let cbUrl = callbackUrl;

  app.post('/AppRegistration/GenerateToken', (req, res) => {
    const b = req.body || {};
    if (b.appName !== appName || b.clientId !== clientId || b.clientSecret !== clientSecret) return res.status(423).json({ data: null, message: 'Provided detail is not valid for this app or secret key has been expired', success: false, statusCode: 423 });
    const accessToken = crypto.randomUUID();
    tokens.add(accessToken);
    res.json({ data: { accessToken, expire: new Date(Date.now() + 60 * 60_000).toISOString() }, message: 'Token generated successfully', success: true, statusCode: 200 });
  });
  app.post('/azampay/mno/checkout', (req, res) => {
    const t = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!tokens.has(t)) return res.status(401).json({ success: false, message: 'Unauthorized' });
    if (apiKey && req.headers['x-api-key'] !== apiKey) return res.status(401).json({ success: false, message: 'Invalid API key' });
    const b = req.body || {};
    if (!['Airtel', 'Tigo', 'Halopesa', 'Azampesa', 'Mpesa'].includes(b.provider)) return res.status(400).json({ success: false, message: 'Invalid provider' });
    if (orders.some((o) => o.externalId === b.externalId)) return res.status(400).json({ success: false, message: 'Duplicate externalId' });
    const order = { ...b, transactionId: crypto.randomUUID().replace(/-/g, '') };
    orders.push(order);
    res.json({ transactionId: order.transactionId, message: 'Your request has been received and is being processed.', success: true });
  });

  // A pretend phone: approve or decline the prompt (sends the signed callback like AzamPay does).
  app.get('/phone', (_req, res) => {
    res.send(`<!doctype html><title>Phone (AzamPay test stand-in)</title><body style="font-family:system-ui;max-width:420px;margin:40px auto">
<h1>Payment prompts</h1>${orders
      .filter((o) => !o.answered)
      .map((o) => `<div style="border:1px solid #ccc;padding:12px;margin:8px 0"><p>${o.provider}: pay TSh ${o.amount} to AutoDealer?</p><form method="post" action="/phone/${o.transactionId}/approve"><button>Enter PIN and approve</button></form><form method="post" action="/phone/${o.transactionId}/decline"><button>Decline</button></form></div>`)
      .join('') || '<p>No prompts.</p>'}</body>`);
  });
  const answer = (status) => async (req, res) => {
    const o = orders.find((x) => x.transactionId === req.params.id);
    if (!o) return res.status(404).send('Unknown prompt');
    await stub.callback(o, status);
    res.redirect('/phone');
  };
  app.post('/phone/:id/approve', answer('success'));
  app.post('/phone/:id/decline', answer('failure'));

  const server = app.listen(port);
  const stub = {
    url: () => `http://127.0.0.1:${server.address().port}`,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    orders,
    setCallbackUrl: (u) => (cbUrl = u),
    /** The body AzamPay would send, signed. `override` changes fields after signing (to test forgeries). */
    body(order, status = 'success', override = {}) {
      const body = {
        msisdn: order.accountNumber,
        amount: String(order.amount),
        message: status === 'success' ? 'Transaction successful' : 'Transaction failed',
        utilityref: order.externalId,
        operator: order.provider,
        reference: `MNO${order.transactionId.slice(0, 10)}`,
        externalreference: order.transactionId,
        transactionstatus: status,
        submerchantAcc: null,
        fspReferenceId: null,
        clientId,
        additionalProperties: null,
      };
      const signed = `${body.utilityref}${body.externalreference}${body.transactionstatus}${body.operator}`;
      body.signature = crypto.sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64');
      return { ...body, ...override };
    },
    async callback(order, status = 'success', override = {}) {
      order.answered = true;
      const res = await fetch(cbUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(stub.body(order, status, override)) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    },
    close: () => server.close(),
  };
  return stub;
}
