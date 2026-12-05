// Checks a shop's catalog file before it joins: every required field, the
// categories mandates can name, unique SKUs, sane prices, and the Guard's
// content firewall over every text a shopper's agent will read.
// Usage: npm run shop:check -- shops/<id>.json
import fs from 'node:fs';
import path from 'node:path';
import { CATEGORIES, SHOP_ID } from '../shared/config.mjs';
import { scanText } from '../services/guard/scanner.mjs';

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run shop:check -- shops/<id>.json');
  process.exit(2);
}

const problems = [];
const warnings = [];
let shop;
try {
  shop = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (error) {
  console.error(`Cannot read ${file}: ${error.message}`);
  process.exit(1);
}

// The template keeps its own name; a real shop file is named after its id.
const template = file.endsWith('.example');
const id = template ? String(shop.id || '') : path.basename(file).replace(/\.json$/, '');
const text = (v) => typeof v === 'string' && v.trim().length > 0;
const money = (v) => Number.isFinite(v) && v >= 0;
const sellable = CATEGORIES.filter((c) => c !== 'gift_cards');

if (!SHOP_ID.test(id)) problems.push(`File name "${id}" is not a valid shop id (a-z, 0-9, hyphens, 3 to 32 characters).`);
if (shop.id !== id) problems.push(`"id" is "${shop.id}", but the file name says "${id}". They must match.`);
for (const key of ['name', 'name_en', 'city', 'city_en', 'sells']) if (!text(shop[key])) problems.push(`"${key}" is missing.`);
for (const key of ['delivery_fee', 'free_delivery_from']) if (!money(shop[key])) problems.push(`"${key}" must be a number of GEL, 0 or more.`);
if (!Number.isInteger(shop.return_days) || shop.return_days < 0 || shop.return_days > 365) problems.push('"return_days" must be a whole number of days, 0 to 365.');
if (!text(shop.return_policy?.ka) || !text(shop.return_policy?.en)) problems.push('"return_policy" needs both "ka" and "en".');
if (!Array.isArray(shop.products) || shop.products.length === 0) problems.push('"products" must list at least one product.');

const skus = new Set();
for (const [i, p] of (shop.products || []).entries()) {
  const where = `product ${i + 1} (${p.sku || 'no sku'})`;
  if (!text(p.sku)) problems.push(`${where}: "sku" is missing.`);
  else if (skus.has(p.sku)) problems.push(`${where}: the SKU is listed twice.`);
  else skus.add(p.sku);
  for (const key of ['title', 'title_en', 'brand', 'description']) if (!text(p[key])) problems.push(`${where}: "${key}" is missing.`);
  if (!sellable.includes(p.category)) problems.push(`${where}: category "${p.category}" is not one of ${sellable.join(', ')}.`);
  if (!(Number.isFinite(p.price) && p.price > 0)) problems.push(`${where}: "price" must be more than 0.`);
  if (!(Number.isInteger(p.stock) && p.stock >= 0)) problems.push(`${where}: "stock" must be a whole number.`);
  if (!Array.isArray(p.tags)) warnings.push(`${where}: no "tags"; search will match on the title only.`);
  if (!Number.isInteger(p.delivery_days)) warnings.push(`${where}: no "delivery_days"; the agent cannot compare delivery.`);
  for (const key of ['title', 'title_en', 'description']) {
    const result = scanText(String(p[key] || ''));
    if (result.flagged) problems.push(`${where}: the firewall would quarantine the ${key} (${result.findings.map((f) => f.rule).join(', ')}).`);
  }
}
for (const sku of shop.sponsored || []) if (!skus.has(sku)) problems.push(`"sponsored" names ${sku}, which is not in "products".`);

for (const w of warnings) console.log(`warning  ${w}`);
for (const p of problems) console.log(`problem  ${p}`);
if (problems.length) {
  console.log(`\n${file}: ${problems.length} problem(s). Fix them before the shop joins.`);
  process.exit(1);
}
console.log(`\n${file}: ready. ${shop.products.length} products, ${skus.size} SKUs, every text passed the firewall.`);
console.log(template ? 'Copy it to shops/<id>.json and restart to join.' : 'Restart the services to join.');
