// Asks the six built-in questions about one year of sample Stripe sales for a made-up coffee supplier.
// With NEO4J_URI set, it loads the sample events into Neo4j first and asks Neo4j; without it, it runs in memory.
import './env.mjs';
import {readFileSync} from 'node:fs';
import {QUESTIONS, ask, withSource, memorySource, gather} from './ask.mjs';

const events = JSON.parse(readFileSync(new URL('./events.json', import.meta.url)));
const ai = {key: process.env.OPENROUTER_API_KEY, model: process.env.OPENROUTER_MODEL || 'openrouter/free'};

await withSource(async ({source, opts, runCypher, driver, where}) => {
  if (driver) {
    const g = await import('./graph.mjs');
    if (process.argv.includes('--reset')) await g.resetDemo(driver);
    await g.setupSchema(driver);
    const c = await g.loadEvents(driver, events);
    console.log(`Neo4j: ${c.applied} events applied, ${c.stale} older than stored data, ${c.duplicate} repeat deliveries skipped, ${c.ignored} ignored.`);
    opts.asOf = Number(process.env.AS_OF) || await g.latestOrder(driver, opts.currency);
    // The database should hold exactly the sample events. If not, say so instead of printing confusing answers.
    const mem = memorySource(events, opts.currency);
    const memOpts = {...opts, asOf: Number(process.env.AS_OF) || mem.asOf};
    if (JSON.stringify(await gather(source, opts)) !== JSON.stringify(await gather(mem, memOpts))) {
      console.error('Neo4j holds other data besides the sample events. To start clean: npm run demo -- --reset');
      process.exitCode = 1;
    }
  } else console.log('In memory (set NEO4J_URI to run on Neo4j).');
  for (const q of Object.values(QUESTIONS)) {
    const r = await ask(q.ask, {source, opts, ai, runCypher});
    console.log(`\n> ${q.ask}\n${r.text}`);
  }
  console.log(`\n(${where})`);
});
