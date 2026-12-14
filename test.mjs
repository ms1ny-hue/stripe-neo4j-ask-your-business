import './env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Stripe from 'stripe';
import {buildModel, toFact, lineProduct, latestOrder, DAY} from './model.mjs';
import {stoppedBuying, boughtTogether, RULES, formatMoney} from './insights.mjs';
import {route, QUESTIONS, gather, answer, ask, readOnlyCheck, checkAnswer, numbersIn, memorySource, classify} from './ask.mjs';
import {handleWebhook} from './webhook.mjs';
import {createApp} from './server.mjs';
import {build} from './make-fixture.mjs';

const events = JSON.parse(readFileSync(new URL('./events.json', import.meta.url)));
const mem = memorySource(events);
const opts = {asOf: mem.asOf, currency: 'usd'};
const data = await gather(mem, opts);

test('events.json is exactly what make-fixture.mjs writes', () => {
  assert.deepEqual(build(), events);
});

test('best customers: top two by money over 12 months', () => {
  const {rows} = answer('best', data, opts);
  assert.deepEqual(rows.slice(0, 2).map(r => [r.name, r.revenue]), [['Union Coworking', 2083400], ['Harbor Hotel', 1971100]]);
});

test('stopped buying: three regulars flagged, the slow, quarterly and new customers are not', () => {
  assert.deepEqual(data.quiet.map(q => [q.id, q.usualGapDays, q.silentDays]),
    [['cus_harbor', 30, 91], ['cus_maple', 14, 40], ['cus_bright', 21, 50]]);
  const ids = new Set(data.quiet.map(q => q.id));
  for (const decoy of ['cus_lakeside', 'cus_pine', 'cus_sunrise']) assert.ok(!ids.has(decoy), decoy);
  assert.equal(data.quiet[0].rank, 2); // Harbor Hotel is the #2 customer
});

test('sold together: espresso beans and grinder tune-ups, with exact counts', () => {
  const p = data.patterns.find(x => x.a === 'prod_espresso' && x.b === 'prod_tuneup');
  assert.deepEqual([p.aBuyers, p.bBuyers, p.both, p.total], [12, 10, 8, 30]);
  assert.equal(Math.round(p.shareWith * 100), 67);
  assert.equal(Math.round(p.shareWithout * 100), 11);
  // Only this pair passes the thresholds (in both directions).
  assert.deepEqual(data.patterns.map(x => `${x.a}>${x.b}`).sort(), ['prod_espresso>prod_tuneup', 'prod_tuneup>prod_espresso']);
});

test('upsell and calls: quiet customers are win-backs, not upsells; at most 5 calls, biggest first', () => {
  const quietIds = new Set(data.quiet.map(q => q.id));
  assert.ok(data.ups.every(u => !quietIds.has(u.id)));
  assert.deepEqual(data.ups.map(u => u.id), ['cus_citylab', 'cus_daily', 'cus_west', 'cus_corner', 'cus_willow', 'cus_sunrise']);
  assert.deepEqual(data.calls.map(c => [c.id, c.why]), [
    ['cus_harbor', 'win back'], ['cus_maple', 'win back'], ['cus_bright', 'win back'], ['cus_citylab', 'sell more'], ['cus_daily', 'sell more']]);
});

test('grow: one answer with the three levers, and every figure checks out against the parts', () => {
  const {text, rows} = answer('grow', data, opts);
  const total = data.stats.reduce((s, x) => s + x.revenue, 0);
  assert.equal(total, 20197800);
  assert.equal(data.quiet.reduce((s, x) => s + x.revenue, 0), 3424000);
  assert.match(text, /Win back 3 regulars who went quiet\. They spent \$34,240, 17% of your sales\. Harbor Hotel, your #2 customer, has ordered nothing for 91 days\./);
  assert.match(text, /Offer 6 customers the product they are missing: CityLab Offices \(Espresso beans\), The Daily Grind \(Grinder tune-up\), West End Cafe \(Grinder tune-up\), and 3 more\./);
  assert.match(text, /Sell Grinder tune-up and Espresso beans together: 80% of customers who buy Grinder tune-up also buy Espresso beans, against 20% of everyone else\./);
  assert.equal(rows.length, 5);
});

test('grow: says so plainly when nothing stands out', () => {
  assert.equal(answer('grow', {stats: [], quiet: [], ups: [], patterns: [], calls: []}, opts).text, 'No clear place to grow revenue stands out in this data.');
});

test('grow: the AI phrasing sees formatted money and can only repeat real numbers', async () => {
  const {ai, calls} = fakeAI([{question: 'grow'}, {answer: 'Win back 3 regulars, led by Harbor Hotel: $34,240, 17% of sales.'}]);
  const r = await ask('Where is my next dollar?', {source: mem, opts, ai, log: () => {}});
  assert.equal(r.text, 'Win back 3 regulars, led by Harbor Hotel: $34,240, 17% of sales.');
  assert.match(JSON.stringify(calls[1]), /\$34,240/);
  const {ai: bad} = fakeAI([{question: 'grow'}, {answer: 'Win back $50,000 from three regulars.'}]);
  assert.equal((await ask('Where is my next dollar?', {source: mem, opts, ai: bad, log: () => {}})).text, answer('grow', data, opts).text);
});

test('loader: repeat delivery once, newest name wins even when the older event arrives last, unpaid ignored', () => {
  const m = buildModel(events);
  assert.equal(m.customers.get('cus_maple').name, 'Maple Street Cafe');
  assert.equal([...m.orders.values()].filter(o => o.currency === 'usd').length, events.filter(e => e.type === 'invoice.paid').length - 2);
  assert.ok(![...m.orders.values()].some(o => o.lines.some(l => l.product === 'prod_training' && o.customer === 'cus_corner')));
});

test('loader: same answers whatever order the events arrive in', async () => {
  let s = 42;
  const shuffled = [...events].sort(() => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5);
  const other = memorySource(shuffled);
  assert.equal(other.asOf, mem.asOf);
  assert.deepEqual(await gather(other, opts), data);
});

test('loader: other currencies are kept out of USD answers', async () => {
  const eur = events.filter(e => e.data.object.currency === 'eur');
  assert.equal(eur.length, 1);
  const without = memorySource(events.filter(e => !eur.includes(e)));
  assert.deepEqual(await gather(without, opts), data); // removing the EUR order changes no USD answer
});

test('loader: reads both Stripe line shapes; an invoice with missing lines is not stored half-done', () => {
  assert.equal(lineProduct({pricing: {price_details: {product: 'prod_a'}}}), 'prod_a');
  assert.equal(lineProduct({price: {product: 'prod_b'}}), 'prod_b');
  assert.equal(lineProduct({pricing: {price_details: {product: {id: 'prod_c'}}}}), 'prod_c');
  const inv = structuredClone(events.find(e => e.type === 'invoice.paid'));
  inv.data.object.lines.has_more = true;
  assert.equal(toFact(inv), null);
  inv.data.object.lines.has_more = false; inv.data.object.status = 'open';
  assert.equal(toFact(inv), null);
});

test('rules: quiet boundary is exact (more than twice the usual gap, and at least 30 days)', () => {
  const asOf = 1000 * DAY;
  const row = (gap, silent, orders = 4) => ({id: 'c', name: 'c', revenue: 1, orders, first: asOf - silent * DAY - gap * (orders - 1) * DAY, last: asOf - silent * DAY});
  assert.equal(stoppedBuying([row(20, 40)], asOf).length, 0); // exactly twice: not yet
  assert.equal(stoppedBuying([row(20, 41)], asOf).length, 1);
  assert.equal(stoppedBuying([row(7, 29)], asOf).length, 0);  // more than twice, but under 30 days
  assert.equal(stoppedBuying([row(7, 30)], asOf).length, 1);
  assert.equal(stoppedBuying([row(7, 300, 2)], asOf).length, 0); // 2 orders: no rhythm yet
});

test('rules: a pattern needs 3 shared customers, half of A buyers and a 30-point lift', () => {
  const p = (both, aBuyers, bBuyers, total) => boughtTogether([{a: 'a', b: 'b', aName: 'A', bName: 'B', both, aBuyers, bBuyers, total}]).length;
  assert.equal(p(2, 2, 2, 20), 0);   // only 2 customers
  assert.equal(p(3, 6, 3, 20), 1);   // 50% vs 0%
  assert.equal(p(3, 7, 3, 20), 0);   // 43%: under half
  assert.equal(p(5, 10, 13, 20), 0); // 50% vs 80%: B is just popular
  assert.equal(RULES.minLift, 0.3);
});

test('router: plain questions find the right answer, unknown ones get the menu', () => {
  for (const [key, q] of Object.entries(QUESTIONS)) assert.equal(route(q.ask), key, q.ask);
  assert.equal(route('Which customers have we lost?'), 'quiet');
  assert.equal(route('What do people buy together?'), 'together');
  assert.equal(route('Who should I follow up with about upsells?'), 'calls');
  assert.equal(route('What is the weather?'), null);
  assert.match(answer(null).text, /Who are my best customers\?/);
});

test('read-only check: reading passes, writing, procedures, comments and second statements do not', () => {
  assert.ok(readOnlyCheck('MATCH (c:Customer) RETURN c.name LIMIT 5;'));
  for (const bad of ['CREATE (n) RETURN n', 'MATCH (n) DETACH DELETE n RETURN 1', 'MATCH (c) set c.x = 1 RETURN c',
    'MATCH (c) RETURN c; MATCH (n) DELETE n', 'CALL db.labels()', 'MATCH (c) CALL { CREATE (x) } RETURN c',
    'MATCH (c) RETURN c // hidden', 'LOAD CSV FROM "x" AS r RETURN r', 'MATCH (c) MERGE (x:Y) RETURN c', 'MATCH (c:Customer)', '']) {
    assert.throws(() => readOnlyCheck(bad), /Query rejected/, bad);
  }
});

test('AI answers: any number not in the data is rejected', () => {
  const evidence = JSON.stringify([{name: 'Harbor Hotel', revenue: '$19,711', silentDays: 91}]);
  assert.equal(checkAnswer({answer: 'Harbor Hotel spent $19,711 and has been silent 91 days.'}, evidence), 'Harbor Hotel spent $19,711 and has been silent 91 days.');
  assert.throws(() => checkAnswer({answer: 'Harbor Hotel spent $25,000.'}, evidence), /numbers not in the data/);
  assert.throws(() => checkAnswer({answer: 'ok', extra: 1}, evidence), /expected only/);
  assert.throws(() => checkAnswer({answer: 'See https://x.y'}, evidence), /no links/);
  assert.deepEqual(numbersIn('$1,931.50 and 12 days'), [1931.5, 12]);
});

function fakeAI(replies) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const content = replies.shift();
    return {ok: true, json: async () => ({choices: [{message: {content: typeof content === 'string' ? content : JSON.stringify(content)}}]})};
  };
  return {ai: {key: 'test', fetcher}, calls};
}

test('ask: the AI routes any wording; an answer with an invented number falls back to the rule answer', async () => {
  const {ai} = fakeAI([{question: 'quiet'}, {answer: 'Harbor Hotel is worth $99,999 and went quiet.'}]);
  const r = await ask('Anyone ghosting us?', {source: mem, opts, ai, log: () => {}});
  assert.equal(r.via, 'AI');
  assert.equal(r.key, 'quiet');
  assert.equal(r.text, answer('quiet', data, opts).text);
});

test('ask: an AI answer that only uses real numbers is kept', async () => {
  const {ai, calls} = fakeAI([{question: 'best'}, {answer: 'Union Coworking leads with $20,834 from 12 orders.'}]);
  const r = await ask('Who matters most?', {source: mem, opts, ai, log: () => {}});
  assert.equal(r.text, 'Union Coworking leads with $20,834 from 12 orders.');
  assert.match(JSON.stringify(calls[1]), /\$20,834/); // the model got formatted money, not cents
});

test('ask: an AI-written query that tries to write is refused before it runs', async () => {
  const {ai} = fakeAI([{question: 'other', cypher: 'MATCH (c:Customer) DETACH DELETE c RETURN 1'}]);
  let ran = false;
  const r = await ask('Clean up my customers', {source: mem, opts, ai, runCypher: async () => { ran = true; return []; }, log: () => {}});
  assert.equal(ran, false);
  assert.equal(r.via, 'keywords');
});

test('ask: an AI-written read query runs, and its answer is checked against the rows', async () => {
  const rows = [{product: 'Espresso beans', orders: 140}];
  const {ai} = fakeAI([{question: 'other', cypher: 'MATCH (p:Product) RETURN p.name AS product LIMIT 1'}, {answer: 'Espresso beans appear on 140 orders.'}]);
  const r = await ask('What is my most ordered product?', {source: mem, opts, ai, runCypher: async () => rows, log: () => {}});
  assert.equal(r.text, 'Espresso beans appear on 140 orders.');
  assert.match(r.cypher, /^MATCH/);
});

// ---- Webhooks ----
const stripe = new Stripe('sk_test_fake');
const secret = 'whsec_test';
const signed = event => {
  const payload = JSON.stringify(event);
  return {rawBody: payload, signature: stripe.webhooks.generateTestHeaderString({payload, secret})};
};
const invoiceEvent = events.find(e => e.type === 'invoice.paid');

function fakeStripe({fail} = {}) {
  const inv = invoiceEvent.data.object;
  return {
    webhooks: stripe.webhooks,
    customers: {retrieve: async id => ({id, object: 'customer', name: 'Fresh Name'})},
    products: {retrieve: async id => ({id, object: 'product', name: 'P'})},
    invoices: {
      retrieve: async () => { if (fail) throw fail; return {...inv, lines: {object: 'list', has_more: true, data: inv.lines.data.slice(0, 1)}}; },
      listLineItems: async function* () { yield* inv.lines.data; }
    }
  };
}

test('webhook: bad signature is refused; live mode and unused events are ignored', async () => {
  const applied = [];
  const apply = async e => applied.push(e);
  assert.equal((await handleWebhook({rawBody: '{}', signature: 'bad', secret, stripe: fakeStripe(), apply})).status, 400);
  assert.match((await handleWebhook({...signed({...invoiceEvent, livemode: true}), secret, stripe: fakeStripe(), apply})).body, /live mode/);
  assert.match((await handleWebhook({...signed({...invoiceEvent, type: 'charge.succeeded'}), secret, stripe: fakeStripe(), apply})).body, /not used/);
  assert.equal(applied.length, 0);
});

test('webhook: an invoice is re-read with every page of its lines', async () => {
  const applied = [];
  const r = await handleWebhook({...signed(invoiceEvent), secret, stripe: fakeStripe(), apply: async e => applied.push(e)});
  assert.equal(r.status, 200);
  const fact = toFact(applied[0]);
  assert.equal(fact.lines.length, invoiceEvent.data.object.lines.data.length);
});

test('webhook: not found is skipped for good; other errors ask Stripe to retry', async () => {
  const log = () => {};
  const nf = await handleWebhook({...signed(invoiceEvent), secret, stripe: fakeStripe({fail: Object.assign(new Error('x'), {statusCode: 404})}), apply: async () => {}, log});
  assert.equal(nf.status, 200);
  const down = await handleWebhook({...signed(invoiceEvent), secret, stripe: fakeStripe({fail: new Error('timeout')}), apply: async () => {}, log});
  assert.equal(down.status, 503);
});

test('server: the raw body reaches the signature check', async () => {
  const applied = [];
  const app = createApp({stripe: fakeStripe(), secret, apply: async e => applied.push(e)});
  const srv = app.listen(0);
  try {
    const {rawBody, signature} = signed(events.find(e => e.type === 'customer.created'));
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/webhook`, {method: 'POST', headers: {'content-type': 'application/json', 'stripe-signature': signature}, body: rawBody});
    assert.equal(res.status, 200);
    assert.equal(applied[0].data.object.name, 'Fresh Name');
  } finally { srv.close(); }
});

// ---- Neo4j (only with NEO4J_ALLOW_RESET=1: these tests delete this tutorial's data) ----
const live = process.env.NEO4J_URI && process.env.NEO4J_ALLOW_RESET === '1';

test('Neo4j: same answers as memory, replays change nothing, and the database refuses writes from questions', {skip: !live && 'set NEO4J_URI and NEO4J_ALLOW_RESET=1'}, async () => {
  const g = await import('./graph.mjs');
  const driver = g.connect();
  try {
    await g.resetDemo(driver);
    await g.setupSchema(driver);
    const first = await g.loadEvents(driver, events);
    assert.deepEqual(first, {applied: events.length - 3, stale: 1, duplicate: 1, ignored: 1});
    const source = {customerStats: o => g.customerStats(driver, o), productPairs: o => g.productPairs(driver, o), missingProduct: (o, a, b) => g.missingProduct(driver, o, a, b)};
    const asOf = await g.latestOrder(driver);
    assert.equal(asOf, mem.asOf);
    assert.deepEqual(await gather(source, {...opts, asOf}), data);
    // The pasteable lesson queries in docs/cypher give the same answers as the rules.
    const cy = f => readFileSync(new URL('./docs/cypher/' + f, import.meta.url), 'utf8');
    const stopped = await g.runReadOnly(driver, cy('stopped-buying.cypher'));
    assert.deepEqual(stopped.map(r => [r.id, r.spent * 100, r.usualGapDays, r.silentDays]),
      data.quiet.map(q => [q.id, q.revenue, q.usualGapDays, q.silentDays]));
    // Harbor Hotel (monthly, silent 91 days) is flagged; Lakeside (quarterly, silent 60) and Pine Ridge (every 45 days, silent 50) are not.
    const flagged = new Set(stopped.map(r => r.id));
    assert.ok(flagged.has('cus_harbor'));
    for (const slower of ['cus_lakeside', 'cus_pine']) assert.ok(!flagged.has(slower), slower);
    const basket = await g.runReadOnly(driver, cy('basket-history.cypher'));
    assert.deepEqual([basket.length, basket[0].paid, basket.at(-1).paid, basket.at(-1).total, basket.at(-1).items.length],
      [10, '2025-12-08', '2026-08-31', 2126, 5]);
    const again = await g.loadEvents(driver, events);
    assert.equal(again.applied, 0);
    assert.deepEqual(await gather(source, {...opts, asOf}), data);
    for (const q of ['CREATE (x:Hack) RETURN x', "MATCH (c:Customer) SET c.name = 'x' RETURN c", 'MATCH (n) DETACH DELETE n RETURN 1']) {
      await assert.rejects(g.runReadOnly(driver, q), e => e.code === 'Neo.ClientError.Statement.AccessMode', q);
    }
    const rows = await g.runReadOnly(driver, 'MATCH (c:Customer) RETURN c.id AS id ORDER BY id', 3);
    assert.equal(rows.length, 3);
    const {records} = await driver.executeQuery('MATCH (n:Hack) RETURN count(n) AS n');
    assert.equal(records[0].get('n'), 0);
  } finally { await driver.close(); }
});

test('Neo4j: a re-delivered invoice with different lines replaces the old lines', {skip: !live && 'set NEO4J_URI and NEO4J_ALLOW_RESET=1'}, async () => {
  const g = await import('./graph.mjs');
  const driver = g.connect();
  try {
    const e = structuredClone(invoiceEvent);
    e.id = 'evt_redelivery';
    e.data.object.lines.data = [e.data.object.lines.data[0]];
    await g.applyEvent(driver, e);
    const {records} = await driver.executeQuery('MATCH (:Order {id: $id})-[i:INCLUDES]->() RETURN count(i) AS n, sum(i.quantity) AS q', {id: e.data.object.id});
    assert.equal(records[0].get('n'), 1);
    assert.equal(records[0].get('q'), e.data.object.lines.data[0].quantity);
    await g.resetDemo(driver);
    await g.setupSchema(driver);
    await g.loadEvents(driver, events);
  } finally { await driver.close(); }
});


// ---- Found in the independent review ----
test('review: the quiet rule compares exact gaps, not rounded ones', () => {
  const asOf = 1000 * DAY;
  const row = {id: 'c', name: 'c', revenue: 1, orders: 3, first: asOf - 42 * DAY - 41 * DAY, last: asOf - 42 * DAY}; // gap 20.5 days
  assert.equal(stoppedBuying([row], asOf).length, 1); // 42 > 2 x 20.5
});

test('review: money is shown right for currencies without cents or with three decimals', () => {
  assert.equal(formatMoney(1500, 'jpy'), '1,500 JPY');
  assert.equal(formatMoney(12500, 'kwd'), '13 KWD');
});

test('review: AI answers with numbers as words, minus signs or bare links are rejected', () => {
  const ev = JSON.stringify([{name: 'Harbor Hotel', revenue: '$19,711', silentDays: 91, rank: 2, orders: 12}]);
  for (const bad of ['Harbor Hotel is worth twenty-five thousand dollars.', 'Harbor Hotel is at -$19,711.', 'Read more at www.evil.example',
    'See [this](//evil.example)', 'Visit evil.com now.', 'Harbor Hotel spent $19,711 million.']) {
    assert.throws(() => checkAnswer({answer: bad}, ev), /rejected/, bad);
  }
  assert.ok(checkAnswer({answer: 'Harbor Hotel, your #2 customer, has not ordered for 91 days.'}, ev));
});

test('review: a model reply naming a built-in object key is not a question', async () => {
  const {ai} = fakeAI([{question: 'constructor'}]);
  await assert.rejects(classify('x', ai), /unknown route/);
});

test('review: a failing AI-written query gives a plain answer, not a crash; rows are shown when the AI answer is rejected', async () => {
  const {ai} = fakeAI([{question: 'other', cypher: 'MATCH (c:Customer) RETURN c.name AS name LIMIT 5'}]);
  const r = await ask('Something odd', {source: mem, opts, ai, runCypher: async () => { throw new Error('syntax'); }, log: () => {}});
  assert.match(r.text, /couldn't answer/);
  const {ai: ai2} = fakeAI([{question: 'other', cypher: 'MATCH (p:Product) RETURN p.name AS product, 140 AS orders'}, {answer: 'Espresso beans appear on 999 orders.'}]);
  const r2 = await ask('Top product?', {source: mem, opts, ai: ai2, runCypher: async () => [{product: 'Espresso beans', orders: 140}], log: () => {}});
  assert.match(r2.text, /product: Espresso beans, orders: 140/);
  const {ai: ai3} = fakeAI([{question: 'other', cypher: 'MATCH (p:Product) RETURN p.name AS product'}]);
  const r3 = await ask('Products named Zebra?', {source: mem, opts, ai: ai3, runCypher: async () => [], log: () => {}});
  assert.equal(r3.text, 'Nothing in the data matches that question.');
});

test('review: the AI-written query gets the currency and unit, so money comes back in dollars', async () => {
  const {ai} = fakeAI([{question: 'other', cypher: 'MATCH (o:Order) WHERE o.currency = $currency RETURN round(sum(o.amount) / $unit) AS revenue'}, {answer: 'Revenue was $100.'}]);
  let got;
  await ask('Total revenue?', {source: mem, opts, ai, runCypher: async (q, p) => { got = p; return [{revenue: 100}]; }, log: () => {}});
  assert.deepEqual(got, {currency: 'usd', unit: 100});
});

test('review: an event that gave no fact still counts when it is delivered in full later', () => {
  const full = events.find(e => e.type === 'invoice.paid');
  const partial = structuredClone(full);
  partial.data.object.lines.has_more = true;
  const m = buildModel([partial, full]);
  assert.ok(m.orders.has(full.data.object.id));
});

test('review: "as of" uses the chosen currency only', () => {
  const late = structuredClone(events.find(e => e.data.object.currency === 'eur'));
  late.id = 'evt_late_eur'; late.data.object.id = 'in_late_eur';
  late.data.object.status_transitions = {paid_at: mem.asOf + 200 * DAY};
  assert.equal(latestOrder(buildModel([...events, late]), 'usd'), mem.asOf);
});

test('review: mixed-case Stripe IDs sort the same way as Neo4j (by code point)', () => {
  const ev = ['cus_aa', 'cus_ZZ'].map((id, i) => {
    const e = structuredClone(events.find(x => x.type === 'invoice.paid'));
    e.id = 'evt_case_' + i; e.data.object.id = 'in_case_' + i; e.data.object.customer = id;
    return e;
  });
  const m = memorySource(ev);
  assert.deepEqual(m.customerStats({asOf: m.asOf, currency: 'usd'}).map(s => s.id), ['cus_ZZ', 'cus_aa']);
});

test('review: keyword routing does not send product questions to best customers', () => {
  assert.equal(route('What are my top products?'), null);
  assert.equal(route('How can revenue grow?'), 'grow');
  assert.equal(route('How do I make more money?'), 'grow');
  assert.equal(route('Who are my best customers by revenue?'), 'best');
  assert.equal(route('Where can I sell more to existing customers?'), 'upsell');
});

test('Neo4j review: mixed-case IDs and capped huge queries', {skip: !live && 'set NEO4J_URI and NEO4J_ALLOW_RESET=1'}, async () => {
  const g = await import('./graph.mjs');
  const driver = g.connect();
  try {
    const before = process.memoryUsage().heapUsed;
    const t = Date.now();
    const rows = await g.runReadOnly(driver, 'UNWIND range(1, 2000000) AS x RETURN x', 50);
    assert.equal(rows.length, 50);
    assert.ok(process.memoryUsage().heapUsed - before < 50e6, 'row cap keeps memory small');
    assert.ok(Date.now() - t < 10000);
    const ev = ['cus_aa', 'cus_ZZ'].map((id, i) => {
      const e = structuredClone(invoiceEvent);
      e.id = 'evt_case_' + i; e.data.object.id = 'in_case_' + i; e.data.object.customer = id;
      return e;
    });
    await g.resetDemo(driver);
    await g.setupSchema(driver);
    await g.loadEvents(driver, ev);
    const m = memorySource(ev);
    const o = {asOf: m.asOf, currency: 'usd'};
    assert.deepEqual(await g.customerStats(driver, o), m.customerStats(o));
    const partial = structuredClone(invoiceEvent); partial.data.object.lines.has_more = true;
    assert.equal(await g.applyEvent(driver, partial), 'ignored');
    assert.equal(await g.applyEvent(driver, invoiceEvent), 'applied');
  } finally {
    await g.resetDemo(driver); await g.setupSchema(driver); await g.loadEvents(driver, events);
    await driver.close();
  }
});

test('money format', () => {
  assert.equal(formatMoney(1971100), '$19,711');
  assert.equal(formatMoney(150000, 'eur'), '1,500 EUR');
});
