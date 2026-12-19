# Ask your sales where to grow

![Ask "Where can I grow revenue this month?" and get 3 answers: win back quiet regulars, offer customers what they are missing, sell products together](docs/hero.png)

**Ask your sales where to grow, in plain words. Try it on sample sales, then connect a Stripe sandbox.**
No analyst. No dashboard. Runs on your computer.

Walkthrough and sample output: [Agentic Finance on Substack](https://agenticfinancehq.substack.com/p/your-sales-data-already-knows-where) · [Agentic Finance HQ](https://agenticfinancehq.com)

> **Where can I grow revenue this month?**
>
> 1. Win back 3 regulars who went quiet. They spent $34,240, 17% of your sales. Harbor Hotel, your #2 customer, has ordered nothing for 91 days.
> 2. Offer 6 customers the product they are missing: CityLab Offices (Espresso beans), The Daily Grind (Grinder tune-up), West End Cafe (Grinder tune-up), and 3 more.
> 3. Sell Grinder tune-up and Espresso beans together: 80% of customers who buy Grinder tune-up also buy Espresso beans, against 20% of everyone else.

That answer comes straight from the demo, on sample data for a made-up coffee supplier. You can also ask:

- Which customers are likely to buy more, and what should I offer each?
- Which products sell together?
- Which customers stopped buying?
- Who should I call this week, and why?
- Who are my best customers?

## Try it on sample data

You need [Node.js](https://nodejs.org) 22.9 or newer. No accounts, keys or database.

```
git clone https://github.com/ms1ny-hue/stripe-neo4j-ask-your-business.git
cd stripe-neo4j-ask-your-business
npm install
npm run demo
```

Ask one question:

```
npm run ask -- "Where can I grow revenue this month?"
```

The sample is a made-up coffee supplier with 30 business customers (cafes, hotels, offices) and one year of orders.

## How it works

1. **Stripe** sends an event each time a customer, product or paid invoice changes.
2. **Neo4j** stores them as a graph: customers placed orders, orders include products.
3. **Plain rules** find the money: who went quiet, who is likely to buy more, and what sells together. These are questions about connections, which a graph answers directly.
4. **AI (optional)** only interprets your question and explains the answer. The rules choose who to call.

## The rules, in plain words

- **Stopped buying:** at least 3 orders, then silent for more than twice their usual gap and at least 30 days. A weekly buyer silent for a month is flagged. A quarterly buyer silent for two months is not.
- **Sells together:** at least 3 customers buy both, at least half of A's buyers also buy B, and that is 30 points more than everyone else.
- **Likely to buy more:** customers who buy one product of a strong pair but not the other. The offer is the product they are missing. Quiet customers are left out: the first call to them is about why they stopped.
- **Who to call:** the 3 biggest quiet customers, then the biggest sell-more chances. 5 at most.
- **Grow revenue:** all three in one answer, with the money the quiet regulars spent and their share of sales.

All thresholds are in [insights.mjs](insights.mjs).

## Use it with Neo4j and a Stripe sandbox

Copy `.env.example` to `.env` and fill in what you use.

- **Neo4j:** [AuraDB Free](https://neo4j.com/product/auradb/) or a local Neo4j 5, empty. Set `NEO4J_URI` and `NEO4J_PASSWORD`, then `npm run demo -- --reset`. The demo checks that Neo4j gives exactly the same answers as the in-memory version.
- **Any question:** set `OPENROUTER_API_KEY` to ask in any wording, and to ask questions beyond the built-in six. Those questions also need Neo4j. Some free models log prompts, so use them only with sample data.
- **Live updates:** `stripe listen --forward-to localhost:4242/webhook`, then `npm run webhook`. Use a sandbox key: a restricted `rk_test_` key with read access to customers, products and invoices is enough. Live-mode events are ignored.

## Under the hood

The rules decide who to call. The AI only interprets the question or explains the answer, and it is checked:

- Every number in an AI answer must appear in the data. If not, you get the plain answer instead.
- Numbers written as words, minus signs and links are rejected.
- An AI-written query must be a single read. Neo4j runs it in a read-only transaction with a 10-second limit and stops at 50 rows, so even a query that slipped past the check cannot change anything.

## Limits

- The sample data is made up.
- It sees only Stripe events sent after you start it. It does not import past history.
- Refunds and credit notes are not subtracted.
- One currency at a time (`CURRENCY`, default `usd`). Answers cover the 12 months up to the latest paid invoice.
- Customers silent for over a year drop out of the window.
- "Sells together" compares every pair of products, which suits a catalog of hundreds, not tens of thousands.
- Customer names reach the AI model. The checks stop invented numbers and links, not every wrong word, so keep the plain answer as the source of truth.

## Tested

`npm test` runs 39 tests. With `NEO4J_ALLOW_RESET=1` they also run on a real Neo4j: same answers as memory, replays change nothing, and the database refuses writes from questions. Planted bugs in the rules and the loader each make a test fail. GitHub Actions runs everything on Node 22 and 24 against Neo4j 5.

| File | What it does |
|---|---|
| [ask.mjs](ask.mjs) | Asks a question, routes it, checks the AI |
| [insights.mjs](insights.mjs) | The rules |
| [graph.mjs](graph.mjs) | Neo4j writes and read-only queries |
| [model.mjs](model.mjs) | Stripe events to facts, and the same graph in memory |
| [webhook.mjs](webhook.mjs), [server.mjs](server.mjs) | Live Stripe updates |
| [make-fixture.mjs](make-fixture.mjs) | Builds the sample data |

MIT license.
