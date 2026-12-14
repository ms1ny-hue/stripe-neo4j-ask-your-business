// What did Harbor Hotel buy on each order? Walks Customer -> Order -> Product.
MATCH (c:Customer {name: 'Harbor Hotel'})-[:PLACED]->(o:Order)-[i:INCLUDES]->(p:Product)
WITH o, collect(p.name + ' x' + toString(i.quantity)) AS items
RETURN toString(date(datetime({epochSeconds: o.paidAt}))) AS paid, o.amount / 100.0 AS total, items
ORDER BY paid
