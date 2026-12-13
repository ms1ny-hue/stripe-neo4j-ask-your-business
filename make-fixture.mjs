// Writes events.json: one year of synthetic Stripe events for an imaginary coffee roaster
// that sells to cafes, offices and hotels. Same output every run (fixed seed), no Stripe account needed.
import {writeFileSync} from 'node:fs';

const DAY = 86400;
export const AS_OF = Date.UTC(2026, 11, 1) / 1000; // Dec 1, 2026
const START = AS_OF - 365 * DAY;

let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const jitter = n => Math.round((rand() * 2 - 1) * n);

export const PRODUCTS = [
  ['prod_house', 'House blend beans', 6500],
  ['prod_espresso', 'Espresso beans', 7500],
  ['prod_decaf', 'Decaf beans', 3200],
  ['prod_coldbrew', 'Cold brew', 4800],
  ['prod_oat', 'Oat milk', 3600],
  ['prod_cups', 'Paper cups', 5500],
  ['prod_tuneup', 'Grinder tune-up', 12000],
  ['prod_training', 'Barista training', 25000]
];
const PRICE = Object.fromEntries(PRODUCTS.map(([id, , p]) => [id, p]));
const NAME = Object.fromEntries(PRODUCTS.map(([id, n]) => [id, n]));

// gap: usual days between orders. lastAgo: days before Dec 1 of the last order (null = recent).
// tune: books a grinder tune-up every few orders.
const C = (id, name, gap, basket, opts = {}) => ({id, name, gap, basket, ...opts});
export const CUSTOMERS = [
  C('cus_union', 'Union Coworking', 30, {house: 14, espresso: 6, oat: 4, cups: 4}, {tune: true}),
  C('cus_harbor', 'Harbor Hotel', 30, {espresso: 12, house: 10, oat: 6, cups: 3}, {tune: true, lastAgo: 91}),
  C('cus_riverside', 'Riverside Bistro', 30, {espresso: 8, house: 4, oat: 2}, {tune: true}),
  C('cus_maple', 'Maple Street Cafe', 14, {espresso: 3, house: 1}, {tune: true, lastAgo: 40, oldName: 'Maple St Cafe'}),
  C('cus_bright', 'Bright Office Co', 21, {house: 5, decaf: 2, cups: 1}, {lastAgo: 50}),
  C('cus_lakeside', 'Lakeside Community Center', 90, {house: 6, decaf: 3, cups: 2}, {lastAgo: 60}),
  C('cus_pine', 'Pine Ridge Inn', 45, {house: 4, decaf: 1, coldbrew: 2}, {lastAgo: 50}),
  C('cus_sunrise', 'Sunrise Bakery', 30, {espresso: 2, house: 2}, {firstAgo: 20}),
  C('cus_northside', 'Northside Roast House', 21, {espresso: 5, oat: 3}, {tune: true}),
  C('cus_bluedoor', 'Blue Door Cafe', 14, {espresso: 3, oat: 2, cups: 1}, {tune: true}),
  C('cus_corner', 'Corner Cup', 14, {espresso: 3, cups: 1}),
  C('cus_studio', 'Studio 9 Fitness', 28, {coldbrew: 4, oat: 2}),
  C('cus_greenleaf', 'Greenleaf Grocery', 21, {house: 4, coldbrew: 3, oat: 2}),
  C('cus_atlas', 'Atlas Design Studio', 30, {house: 3, oat: 1, cups: 1}),
  C('cus_willow', 'Willow Tea Room', 30, {decaf: 3, house: 1}, {tune: true}),
  C('cus_parkview', 'Parkview Diner', 14, {house: 6, cups: 2, oat: 2}),
  C('cus_summit', 'Summit Law Group', 30, {house: 2, decaf: 2, oat: 1}),
  C('cus_harvest', 'Harvest Kitchen', 21, {espresso: 4, house: 2}, {tune: true}),
  C('cus_metro', 'Metro Books', 30, {house: 2, coldbrew: 1}),
  C('cus_oak', 'Oak and Ember', 21, {espresso: 4, decaf: 1}, {tune: true}),
  C('cus_citylab', 'CityLab Offices', 28, {house: 8, cups: 3, oat: 2}, {tune: true}),
  C('cus_daily', 'The Daily Grind', 14, {espresso: 3, house: 1}),
  C('cus_hilltop', 'Hilltop School Cafeteria', 30, {house: 5, oat: 2, cups: 2}),
  C('cus_moon', 'Moonlight Bar', 30, {coldbrew: 5}),
  C('cus_fern', 'Fern and Field Florist', 45, {house: 1, decaf: 1}),
  C('cus_west', 'West End Cafe', 14, {espresso: 3, cups: 1}),
  C('cus_bay', 'Bay Street Barbers', 30, {house: 1, cups: 1}),
  C('cus_maker', 'Maker Space Collective', 30, {house: 3, coldbrew: 2}),
  C('cus_river', 'River Yoga', 30, {decaf: 2, oat: 2}),
  C('cus_quill', 'Quill Coworking', 30, {house: 6, cups: 2, oat: 1}, {training: true})
];

let n = 0;
const nextId = p => `${p}_${String(++n).padStart(5, '0')}`;
const event = (type, created, object) => ({id: nextId('evt'), object: 'event', type, created, livemode: false, data: {object}});

// Two shapes of invoice line: Stripe's current one (pricing.price_details.product) and the older one (price.product).
function line(product, quantity, oldShape) {
  const l = {id: nextId('il'), object: 'line_item', amount: PRICE[product] * quantity, currency: 'usd', quantity,
    description: `${quantity} × ${NAME[product]}`};
  if (oldShape) l.price = {id: `price_${product.slice(5)}`, object: 'price', product};
  else l.pricing = {type: 'price_details', price_details: {price: `price_${product.slice(5)}`, product}};
  return l;
}

function invoice(customer, name, paidAt, items, oldShape) {
  const lines = items.map(([p, q]) => line(p, q, oldShape));
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return {id: nextId('in'), object: 'invoice', customer, customer_name: name, status: 'paid', currency: 'usd',
    total, amount_paid: total, created: paidAt - 3600, status_transitions: {paid_at: paidAt},
    lines: {object: 'list', has_more: false, data: lines}};
}

export function build() {
  n = 0; seed = 7;
  const events = [];
  for (const [id, name] of PRODUCTS) events.push(event('product.created', START - 30 * DAY, {id, object: 'product', name, active: true}));
  for (const c of CUSTOMERS) {
    // Order dates, walking back from the last order.
    const last = AS_OF - (c.lastAgo ?? Math.floor(rand() * Math.min(c.gap, 12))) * DAY - 9 * 3600;
    const first = c.firstAgo ? AS_OF - c.firstAgo * DAY : START + DAY;
    const dates = [];
    for (let t = last; t >= first; t -= (c.gap + jitter(c.gap > 20 ? 3 : 1)) * DAY) dates.push(t);
    dates.reverse();
    const joined = dates[0] - DAY;
    events.push(event('customer.created', joined, {id: c.id, object: 'customer', name: c.oldName ?? c.name, created: joined}));
    if (c.oldName) events.push(event('customer.updated', joined + 30 * DAY, {id: c.id, object: 'customer', name: c.name, created: joined}));
    dates.forEach((t, i) => {
      const items = Object.entries(c.basket).map(([p, q]) => [`prod_${p}`, Math.max(1, q + jitter(1))]);
      if (c.tune && i % 4 === 1) items.push(['prod_tuneup', 1]);
      if (c.training && i === 2) items.push(['prod_training', 1]);
      events.push(event('invoice.paid', t, invoice(c.id, c.name, t, items, i % 5 === 0)));
    });
  }
  // Delivery quirks the loader must handle: a repeat delivery, an older name arriving after the newer one,
  // an invoice that was never paid, and an invoice in another currency.
  events.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  const paid = events.filter(e => e.type === 'invoice.paid');
  events.push(structuredClone(paid[10]));
  const maple = events.find(e => e.type === 'customer.created' && e.data.object.id === 'cus_maple');
  events.push({...structuredClone(maple), id: nextId('evt')});
  const open = invoice('cus_corner', 'Corner Cup', AS_OF - 5 * DAY, [['prod_training', 1]]);
  events.push(event('invoice.finalized', AS_OF - 5 * DAY, {...open, status: 'open', amount_paid: 0, status_transitions: {paid_at: null}}));
  const eur = invoice('cus_atlas', 'Atlas Design Studio', AS_OF - 8 * DAY, [['prod_house', 40]]);
  events.push(event('invoice.paid', AS_OF - 8 * DAY, {...eur, currency: 'eur', lines: {...eur.lines, data: eur.lines.data.map(l => ({...l, currency: 'eur'}))}}));
  return events; // the quirks stay at the end: they arrive late, as real deliveries can
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const events = build();
  writeFileSync(new URL('./events.json', import.meta.url), JSON.stringify(events, null, 1) + '\n');
  console.log(`Wrote ${events.length} events for ${CUSTOMERS.length} customers.`);
}
