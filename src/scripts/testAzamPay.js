// Send one small AzamPay test prompt straight to a phone and print exactly what AzamPay answers.
// Nothing is saved: use it to find out which network, number or amount works with your AzamPay app.
//
//   npm run check:azampay -- --phone 0712345678 --network Airtel --amount 1000
//
// Networks: Mpesa, Tigo (Mixx by Yas), Airtel, Halopesa, Azampesa. Uses the AZAMPAY_* settings in .env.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { checkAzamPay, mnoCheckout, msisdn, NETWORKS } from '../services/azampay.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const phone = arg('phone');
const network = arg('network');
const amount = Number(arg('amount', '1000'));
const all = process.argv.includes('--all-networks');

if (!phone || (!network && !all)) {
  console.log('Usage: npm run check:azampay -- --phone 0712345678 --network Airtel [--amount 1000]');
  console.log('       npm run check:azampay -- --phone 0712345678 --all-networks');
  console.log(`Networks: ${NETWORKS.map((n) => n.value).join(', ')}`);
  process.exit(1);
}
if (!msisdn(phone)) {
  console.log(`✗ "${phone}" is not a Tanzanian mobile number (e.g. 0712345678 or 255712345678).`);
  process.exit(1);
}

const a = config.payments.azampay;
console.log(`AzamPay ${a.env} · app "${a.appName}" · API key ${a.apiKey ? 'set' : 'not set'} · number ${msisdn(phone)}`);
try {
  const info = await checkAzamPay();
  console.log(`✓ signed in (${info.auth})`);
} catch (e) {
  console.log(`✗ sign-in failed: ${e.message}`);
  process.exit(1);
}

for (const net of all ? NETWORKS.map((n) => n.value) : [network]) {
  const reference = `TEST-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    const r = await mnoCheckout({ reference, amount, phone, network: net });
    console.log(`✓ ${net}: prompt sent (transaction ${r.transactionId}). ${r.message}`);
  } catch (e) {
    console.log(`✗ ${net}: ${e.message}${e.status ? ` [HTTP ${e.status}]` : ''}`);
    if (e.response) console.log(`  AzamPay answered: ${JSON.stringify(e.response)}`);
  }
}
console.log('\nA test prompt needs no approval; the callback for it is ignored (it is not an AutoDealer payment).');
