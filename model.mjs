// Turns Stripe events into plain facts, and keeps the same graph in memory.
// The in-memory version lets the demo run with no database, and lets the tests prove
// that the Cypher queries in graph.mjs return exactly the same rows.

export const DAY = 86400;
export const FACT_EVENTS = new Set(['customer.created', 'customer.updated', 'product.created', 'product.updated', 'invoice.paid']);
// Stripe IDs are ASCII and mixed-case. Neo4j's ORDER BY sorts by code point, so memory does too.
export const byId = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
const idOf = v => (typeof v === 'string' ? v : v?.id ?? null);

// Stripe moved the product of an invoice line from line.price.product to
// line.pricing.price_details.product (API version 2025-03-31.basil). Read both.
export const lineProduct = l => idOf(l?.pricing?.price_details?.product) ?? idOf(l?.price?.product) ?? null;

// One Stripe object in, one plain fact out. Every field is a value or null, never undefined.
// `updated` is the event's creation time: an older event never overwrites what a newer one wrote.
export function toFact(event) {
  const o = event?.data?.object;
  if (!o || !FACT_EVENTS.has(event.type)) return null;
  const updated = event.created ?? o.created ?? 0;
  if (o.object === 'customer') return {kind: 'customer', id: o.id, name: o.name || null, updated};
  if (o.object === 'product') return {kind: 'product', id: o.id, name: o.name || null, updated};
  if (o.object === 'invoice') {
    const customer = idOf(o.customer);
    if (o.status !== 'paid' || !customer || !o.currency) return null;
    // Only complete invoices: if Stripe left lines out (has_more), the webhook reads them all first.
    if (o.lines?.has_more) return null;
    const lines = (o.lines?.data ?? [])
      .map(l => ({product: lineProduct(l), quantity: l.quantity ?? 1, amount: l.amount ?? 0}))
      .filter(l => l.product);
    return {kind: 'order', id: o.id, customer, customerName: o.customer_name || null, updated,
      amount: o.amount_paid ?? 0, currency: o.currency, paidAt: o.status_transitions?.paid_at ?? o.created ?? updated, lines};
  }
  return null;
}

export const isNewer = (fact, existing) => !existing || existing.updated <= fact.updated;

// In-memory graph with the same rules as the Cypher writer: each event once, newest name wins,
// a paid invoice is replaced whole if it is delivered again.
export function buildModel(events) {
  const m = {seen: new Set(), customers: new Map(), products: new Map(), orders: new Map()};
  for (const event of events) {
    if (m.seen.has(event.id)) continue;
    const f = toFact(event);
    // An event that gives no fact is not marked as seen: a later full delivery of it still counts.
    if (!f) continue;
    m.seen.add(event.id);
    if (f.kind === 'order') {
      m.orders.set(f.id, f);
      if (!m.customers.has(f.customer)) m.customers.set(f.customer, {id: f.customer, name: null, fallbackName: f.customerName, updated: null});
      else if (!m.customers.get(f.customer).fallbackName) m.customers.get(f.customer).fallbackName = f.customerName;
      for (const l of f.lines) if (!m.products.has(l.product)) m.products.set(l.product, {id: l.product, name: null, updated: null});
    } else {
      const map = f.kind === 'customer' ? m.customers : m.products;
      const old = map.get(f.id);
      if (!old || old.updated === null || isNewer(f, old)) map.set(f.id, {...old, ...f});
    }
  }
  return m;
}

const nameOf = c => c?.name ?? c?.fallbackName ?? c?.id;

// The latest paid invoice in the chosen currency: answers are "as of" this moment, so the sample data gives the same answers every day.
export const latestOrder = (m, currency = 'usd') =>
  [...m.orders.values()].reduce((t, o) => (o.currency === currency && o.paidAt > t ? o.paidAt : t), 0);

function ordersIn(m, {asOf, currency}) {
  const since = asOf - 365 * DAY;
  return [...m.orders.values()].filter(o => o.currency === currency && o.paidAt > since && o.paidAt <= asOf);
}

// Per customer, over the 12 months up to asOf: money, number of orders, first and last order.
export function customerStatsInMemory(m, opts) {
  const by = new Map();
  for (const o of ordersIn(m, opts)) {
    const s = by.get(o.customer) ?? {id: o.customer, name: nameOf(m.customers.get(o.customer)), revenue: 0, orders: 0, first: Infinity, last: 0};
    s.revenue += o.amount; s.orders += 1; s.first = Math.min(s.first, o.paidAt); s.last = Math.max(s.last, o.paidAt);
    by.set(o.customer, s);
  }
  return [...by.values()].sort((a, b) => byId(a.id, b.id));
}

// For every ordered pair of products: how many customers bought each, how many bought both, out of how many.
export function productPairsInMemory(m, opts) {
  const buyers = new Map();
  const everyone = new Set();
  for (const o of ordersIn(m, opts)) {
    everyone.add(o.customer);
    for (const l of o.lines) {
      if (!buyers.has(l.product)) buyers.set(l.product, new Set());
      buyers.get(l.product).add(o.customer);
    }
  }
  const rows = [];
  for (const [a, aSet] of buyers) for (const [b, bSet] of buyers) {
    if (a === b) continue;
    const both = [...aSet].filter(x => bSet.has(x)).length;
    rows.push({a, aName: nameOf(m.products.get(a)), b, bName: nameOf(m.products.get(b)),
      aBuyers: aSet.size, bBuyers: bSet.size, both, total: everyone.size});
  }
  return rows.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
}

// Customers who bought product a but never product b, with their money over the period.
export function missingProductInMemory(m, opts, a, b) {
  const stats = new Map(customerStatsInMemory(m, opts).map(s => [s.id, s]));
  const got = new Map();
  for (const o of ordersIn(m, opts)) for (const l of o.lines) {
    if (!got.has(o.customer)) got.set(o.customer, new Set());
    got.get(o.customer).add(l.product);
  }
  return [...got].filter(([, set]) => set.has(a) && !set.has(b))
    .map(([id]) => ({id, name: stats.get(id).name, revenue: stats.get(id).revenue}))
    .sort((x, y) => byId(x.id, y.id));
}
