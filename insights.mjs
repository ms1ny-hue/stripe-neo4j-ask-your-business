// Plain rules that turn the graph's numbers into answers. The same rules run on rows from Neo4j
// or from memory, so both give identical answers. Every number in an answer comes from here.
import {DAY, byId} from './model.mjs';

export const RULES = {
  minOrdersForRhythm: 3,  // a customer needs 3 orders before we know their usual rhythm
  quietMultiple: 2,       // "stopped buying": silent for more than twice their usual gap...
  quietMinDays: 30,       // ...and for at least 30 days
  minPairCustomers: 3,    // a "bought together" pattern needs at least 3 customers
  minShareWith: 0.5,      // at least half of the buyers of A also bought B...
  minLift: 0.3            // ...and that is 30 points more than among everyone else
};

const byMoney = (a, b) => b.revenue - a.revenue || byId(a.id, b.id);
export const days = seconds => Math.floor(seconds / DAY);

// Stripe amounts are in the currency's smallest unit. Most currencies have 2 decimals; these do not.
// https://docs.stripe.com/currencies#zero-decimal and #three-decimal
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']);
export const minorUnits = currency => (ZERO_DECIMAL.has(currency) ? 1 : THREE_DECIMAL.has(currency) ? 1000 : 100);

export function formatMoney(minor, currency = 'usd') {
  const n = (minor / minorUnits(currency)).toLocaleString('en-US', {minimumFractionDigits: 0, maximumFractionDigits: 0});
  return currency === 'usd' ? `$${n}` : `${n} ${currency.toUpperCase()}`;
}
export const formatDate = t => new Date(t * 1000).toLocaleDateString('en-US', {month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'});
export const pct = x => `${Math.round(x * 100)}%`;

export function bestCustomers(stats, limit = 5) {
  return [...stats].sort(byMoney).slice(0, limit).map((s, i) => ({rank: i + 1, ...s}));
}

// Quiet relative to each customer's own rhythm: a weekly buyer silent for a month is a worry,
// a quarterly buyer silent for two months is not.
export function stoppedBuying(stats, asOf) {
  const rank = new Map([...stats].sort(byMoney).map((s, i) => [s.id, i + 1]));
  return stats.filter(s => s.orders >= RULES.minOrdersForRhythm).map(s => {
    // Several orders on one day still count as a gap of at least one day.
    const usualGap = Math.max(1, (s.last - s.first) / (s.orders - 1) / DAY);
    const silent = (asOf - s.last) / DAY;
    // Compare exact values; round only for display.
    const quiet = silent > RULES.quietMultiple * usualGap && silent >= RULES.quietMinDays;
    return {...s, rank: rank.get(s.id), usualGapDays: Math.round(usualGap), silentDays: Math.floor(silent), quiet};
  }).filter(s => s.quiet).map(({quiet, ...s}) => s).sort(byMoney);
}

// "Customers who buy A also buy B": the share of A's buyers who bought B, against the share of everyone else.
export function boughtTogether(pairs) {
  return pairs.filter(p => p.both >= RULES.minPairCustomers && p.total > p.aBuyers).map(p => {
    const shareWith = p.both / p.aBuyers;
    const shareWithout = (p.bBuyers - p.both) / (p.total - p.aBuyers);
    return {...p, shareWith, shareWithout, lift: shareWith - shareWithout};
  }).filter(p => p.shareWith >= RULES.minShareWith && p.lift >= RULES.minLift)
    .sort((x, y) => y.lift - x.lift || y.both - x.both || byId(x.a, y.a) || byId(x.b, y.b));
}

// Upsell: customers who bought A but not B, for the strongest patterns. Customers who went quiet
// are left out here: the first call to them is about why they stopped, not about selling more.
export function upsell(patterns, missingFor, quietIds = new Set(), maxPatterns = 3) {
  const out = new Map();
  for (const p of patterns.slice(0, maxPatterns)) {
    for (const c of missingFor(p.a, p.b)) {
      if (quietIds.has(c.id) || out.has(c.id)) continue;
      out.set(c.id, {...c, has: p.aName, missing: p.bName, shareWith: p.shareWith, pattern: p});
    }
  }
  return [...out.values()].sort(byMoney);
}

// This week's calls: the biggest quiet customers first, then the biggest upsell chances. At most 5.
export function callList(quiet, ups, currency = 'usd', limit = 5) {
  const calls = [
    ...quiet.slice(0, 3).map(q => ({id: q.id, name: q.name, revenue: q.revenue, why: 'win back',
      reason: `${formatMoney(q.revenue, currency)} in the last 12 months, usually orders every ${q.usualGapDays} days, silent for ${q.silentDays} days.`})),
    ...ups.map(u => ({id: u.id, name: u.name, revenue: u.revenue, why: 'sell more',
      reason: `Offer ${u.missing}. ${pct(u.shareWith)} of customers who buy ${u.has} also buy it, and this customer buys ${u.has} already.`}))
  ];
  return calls.slice(0, limit);
}
