// Who stopped buying? Customers with at least 3 orders who have been silent for more than
// twice their usual gap between orders, and for at least 30 days. Paste into Neo4j Browser
// after `npm run demo -- --reset`. Same rule as insights.mjs; the Neo4j tests check they agree.
MATCH (latest:Order {currency: 'usd'})
WITH max(latest.paidAt) AS asOf
MATCH (c:Customer)-[:PLACED]->(o:Order)
WHERE o.currency = 'usd' AND o.paidAt > asOf - 365 * 86400 AND o.paidAt <= asOf
WITH asOf, c, count(o) AS orders, sum(o.amount) AS cents, min(o.paidAt) AS first, max(o.paidAt) AS last
WHERE orders >= 3
WITH c, orders, cents, (asOf - last) / 86400.0 AS silent,
     (last - first) / 86400.0 / (orders - 1) AS gap
WITH c, orders, cents, silent, CASE WHEN gap < 1 THEN 1.0 ELSE gap END AS usualGap
WHERE silent > 2 * usualGap AND silent >= 30
RETURN c.id AS id, coalesce(c.name, c.fallbackName, c.id) AS customer, cents / 100.0 AS spent,
       orders, round(usualGap) AS usualGapDays, floor(silent) AS silentDays
ORDER BY spent DESC
