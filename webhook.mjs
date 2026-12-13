// Stripe webhook handling, kept free of Express so it can be tested directly.
// Every delivery is verified, then the object is re-read from Stripe, because events can arrive
// late, twice or out of order, and the API always has the current state.
import {FACT_EVENTS} from './model.mjs';

export async function handleWebhook({rawBody, signature, secret, stripe, apply, log = console.error}) {
  let event;
  try { event = stripe.webhooks.constructEvent(rawBody, signature, secret); }
  catch { return {status: 400, body: 'Invalid signature'}; }
  if (event.livemode) return {status: 200, body: 'Ignored: live mode (this demo is sandbox only)'};
  if (!FACT_EVENTS.has(event.type)) return {status: 200, body: 'Ignored: event type not used'};
  if (event.account) return {status: 200, body: 'Ignored: Connect account events are out of scope for this demo'};
  const o = event.data.object;
  try {
    let object;
    if (o.object === 'customer') object = await stripe.customers.retrieve(o.id);
    else if (o.object === 'product') object = await stripe.products.retrieve(o.id);
    else {
      // The invoice in an event can hold only the first page of its lines. Read every line.
      const invoice = await stripe.invoices.retrieve(o.id);
      const data = [];
      for await (const line of stripe.invoices.listLineItems(o.id, {limit: 100})) data.push(line);
      object = {...invoice, lines: {object: 'list', has_more: false, data}};
    }
    // A deleted customer comes back as {deleted: true} with no name; keep the name already stored.
    if (object?.deleted) return {status: 200, body: 'Ignored: deleted object'};
    await apply({...event, data: {object}});
    return {status: 200, body: 'ok'};
  } catch (e) {
    if (e?.statusCode === 404) {
      log(`Webhook ${event.id}: ${o.id} not found in Stripe, skipped.`);
      return {status: 200, body: 'Ignored: object not found'}; // retrying would never succeed
    }
    const hint = e?.statusCode === 403 ? ' (the key cannot read this object: give it read access to customers, products and invoices)' : '';
    log(`Webhook ${event.id} failed: ${e?.message}${hint}`);
    return {status: 503, body: 'Try again'}; // Stripe retries deliveries that do not get a 2xx
  }
}
