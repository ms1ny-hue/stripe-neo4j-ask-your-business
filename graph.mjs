// Neo4j side: schema, safe repeatable writes from Stripe events, and the read-only questions.
import neo4j from 'neo4j-driver';
import {toFact, DAY} from './model.mjs';

export const LABELS = ['Customer', 'Order', 'Product', 'StripeEvent'];

export function connect() {
  const {NEO4J_URI, NEO4J_USERNAME = 'neo4j', NEO4J_PASSWORD} = process.env;
  if (!NEO4J_URI || !NEO4J_PASSWORD || NEO4J_PASSWORD === 'replace_me') throw new Error('Set NEO4J_URI and NEO4J_PASSWORD (see .env.example)');
  // Amounts are whole cents, far below 2^53, so reading them as plain JavaScript numbers is exact.
  return neo4j.driver(NEO4J_URI, neo4j.auth.basic(NEO4J_USERNAME, NEO4J_PASSWORD), {disableLosslessIntegers: true});
}

export const SCHEMA = [
  'CREATE CONSTRAINT customer_id IF NOT EXISTS FOR (n:Customer) REQUIRE n.id IS UNIQUE',
  'CREATE CONSTRAINT order_id IF NOT EXISTS FOR (n:Order) REQUIRE n.id IS UNIQUE',
  'CREATE CONSTRAINT product_id IF NOT EXISTS FOR (n:Product) REQUIRE n.id IS UNIQUE',
  'CREATE CONSTRAINT event_id IF NOT EXISTS FOR (n:StripeEvent) REQUIRE n.id IS UNIQUE'
];
export async function setupSchema(driver) { for (const s of SCHEMA) await driver.executeQuery(s); }

// The graph:  (:Customer)-[:PLACED]->(:Order)-[:INCLUDES {quantity, amount}]->(:Product)
const WRITE = {
  // Newest name wins: an older event never overwrites a newer one.
  customer: `MERGE (c:Customer {id: $id})
    WITH c WHERE c.updated IS NULL OR c.updated <= toInteger($updated)
    SET c.name = $name, c.updated = toInteger($updated)
    RETURN count(c) AS written`,
  product: `MERGE (p:Product {id: $id})
    WITH p WHERE p.updated IS NULL OR p.updated <= toInteger($updated)
    SET p.name = $name, p.updated = toInteger($updated)
    RETURN count(p) AS written`,
  // A paid invoice is final. If it is delivered again, its lines are replaced, never added twice.
  order: `MERGE (o:Order {id: $id})
    SET o.amount = toInteger($amount), o.currency = $currency, o.paidAt = toInteger($paidAt)
    WITH o
    OPTIONAL MATCH (o)-[old:INCLUDES]->() DELETE old
    WITH DISTINCT o
    OPTIONAL MATCH (:Customer)-[placed:PLACED]->(o) DELETE placed
    WITH DISTINCT o
    MERGE (c:Customer {id: $customer})
    // The invoice carries the customer's name too: use it until a customer event arrives.
    SET c.fallbackName = coalesce(c.fallbackName, $customerName)
    MERGE (c)-[:PLACED]->(o)
    WITH o
    UNWIND $lines AS l
    MERGE (p:Product {id: l.product})
    // Two lines for one product on one invoice become one link with the totals added up.
    MERGE (o)-[i:INCLUDES]->(p)
    SET i.quantity = coalesce(i.quantity, 0) + toInteger(l.quantity), i.amount = coalesce(i.amount, 0) + toInteger(l.amount)`
};

// Each Stripe event is applied once: the event ID is recorded in the same transaction as its fact.
export async function applyEvent(driver, event) {
  const session = driver.session();
  try {
    return await session.executeWrite(async tx => {
      // An event that gives no fact is not recorded, so a later full delivery of it still counts.
      const f = toFact(event);
      if (!f) return 'ignored';
      const seen = await tx.run('MERGE (e:StripeEvent {id: $id}) ON CREATE SET e.new = true WITH e, e.new AS isNew REMOVE e.new RETURN isNew', {id: event.id});
      if (!seen.records[0].get('isNew')) return 'duplicate';
      const res = await tx.run(WRITE[f.kind], f);
      // Customer and product writes return 0 rows written when a newer version is already stored.
      return f.kind !== 'order' && res.records[0]?.get('written') === 0 ? 'stale' : 'applied';
    });
  } finally { await session.close(); }
}

export async function loadEvents(driver, events) {
  const count = {applied: 0, stale: 0, duplicate: 0, ignored: 0};
  for (const e of events) count[await applyEvent(driver, e)]++;
  return count;
}

export async function resetDemo(driver) {
  for (const label of LABELS) await driver.executeQuery(`MATCH (n:${label}) DETACH DELETE n`);
}

// Every question below runs in a read-only transaction: the database itself refuses any write.
async function read(driver, cypher, params = {}) {
  const session = driver.session({defaultAccessMode: neo4j.session.READ});
  try {
    const res = await session.executeRead(tx => tx.run(cypher, params), {timeout: 10000});
    return res.records.map(r => r.toObject());
  } finally { await session.close(); }
}

const WINDOW = 'o.currency = $currency AND o.paidAt > $since AND o.paidAt <= $asOf';
const params = ({asOf, currency}) => ({asOf, currency, since: asOf - 365 * DAY});

export async function latestOrder(driver, currency = 'usd') {
  const [r] = await read(driver, 'MATCH (o:Order {currency: $currency}) RETURN coalesce(max(o.paidAt), 0) AS t', {currency});
  return r.t;
}

export async function customerStats(driver, opts) {
  return read(driver, `
    MATCH (c:Customer)-[:PLACED]->(o:Order) WHERE ${WINDOW}
    RETURN c.id AS id, coalesce(c.name, c.fallbackName, c.id) AS name, sum(o.amount) AS revenue,
           count(o) AS orders, min(o.paidAt) AS first, max(o.paidAt) AS last
    ORDER BY id`, params(opts));
}

// The graph question: for each pair of products, how many customers bought each and how many bought both.
export async function productPairs(driver, opts) {
  return read(driver, `
    MATCH (c:Customer)-[:PLACED]->(o:Order) WHERE ${WINDOW}
    WITH collect(DISTINCT c) AS everyone
    MATCH (c:Customer)-[:PLACED]->(o:Order)-[:INCLUDES]->(p:Product) WHERE ${WINDOW}
    WITH everyone, p, collect(DISTINCT c.id) AS buyers
    WITH size(everyone) AS total, collect({p: p, buyers: buyers}) AS products
    UNWIND products AS a
    UNWIND products AS b
    WITH total, a, b WHERE a.p.id <> b.p.id
    RETURN a.p.id AS a, coalesce(a.p.name, a.p.id) AS aName, b.p.id AS b, coalesce(b.p.name, b.p.id) AS bName,
           size(a.buyers) AS aBuyers, size(b.buyers) AS bBuyers,
           size([x IN a.buyers WHERE x IN b.buyers]) AS both, total
    ORDER BY a, b`, params(opts));
}

// Customers who bought product a in the period but never product b.
export async function missingProduct(driver, opts, a, b) {
  return read(driver, `
    MATCH (c:Customer)-[:PLACED]->(o:Order)-[:INCLUDES]->(:Product {id: $a}) WHERE ${WINDOW}
    WITH DISTINCT c
    WHERE NOT EXISTS {
      MATCH (c)-[:PLACED]->(o:Order)-[:INCLUDES]->(:Product {id: $b}) WHERE ${WINDOW}
    }
    MATCH (c)-[:PLACED]->(o:Order) WHERE ${WINDOW}
    RETURN c.id AS id, coalesce(c.name, c.fallbackName, c.id) AS name, sum(o.amount) AS revenue
    ORDER BY id`, {...params(opts), a, b});
}

// For questions outside the five built-in ones: a Cypher query written by the AI model, checked by
// readOnlyCheck in ask.mjs, then run in a read-only transaction with a time limit and a row cap.
export async function runReadOnly(driver, cypher, maxRows = 50, params = {}) {
  // Rows are streamed in small batches and reading stops at the cap, so a huge result never reaches memory.
  const session = driver.session({defaultAccessMode: neo4j.session.READ, fetchSize: maxRows + 1});
  try {
    return await session.executeRead(async tx => {
      const rows = [];
      for await (const r of tx.run(cypher, params)) { rows.push(r.toObject()); if (rows.length >= maxRows) break; }
      return rows;
    }, {timeout: 10000});
  } finally { await session.close(); }
}
