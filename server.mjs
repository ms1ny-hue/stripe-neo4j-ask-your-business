// Run: npm run webhook (needs a Stripe sandbox key, a webhook signing secret and Neo4j settings).
import './env.mjs';
import express from 'express';
import {pathToFileURL} from 'node:url';
import {handleWebhook} from './webhook.mjs';

export function createApp({stripe, secret, apply}) {
  const app = express();
  // The raw body is required: signature checks fail on a parsed body.
  app.post('/webhook', express.raw({type: 'application/json'}), async (req, res) => {
    const result = await handleWebhook({rawBody: req.body, signature: req.headers['stripe-signature'], secret, stripe, apply});
    res.status(result.status).send(result.body);
  });
  return app;
}

async function main() {
  const {default: Stripe} = await import('stripe');
  const {connect, setupSchema, applyEvent} = await import('./graph.mjs');
  const key = process.env.STRIPE_SECRET_KEY;
  // A restricted key with read access to customers, products and invoices is enough: this handler only reads.
  if (!/^(sk|rk)_test_/.test(key ?? '') || key.includes('replace_me')) throw new Error('Set STRIPE_SECRET_KEY to a Stripe sandbox key (rk_test_... or sk_test_...)');
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret?.startsWith('whsec_') || secret.includes('replace_me')) throw new Error('Set STRIPE_WEBHOOK_SECRET to the whsec_ secret that stripe listen prints');
  const driver = connect();
  await setupSchema(driver);
  createApp({stripe: new Stripe(key), secret, apply: e => applyEvent(driver, e)})
    .listen(4242, '127.0.0.1', () => console.log('Listening on http://127.0.0.1:4242/webhook'));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(e => { console.error(e.message); process.exit(1); });
}
