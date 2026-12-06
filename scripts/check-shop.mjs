// Checks a shop's catalog file before it joins: every required field, the
// categories mandates can name, unique SKUs, sane prices, and the Guard's
// content firewall over every text a shopper's agent will read.
// Usage: npm run shop:check -- shops/<id>.json
import fs from 'node:fs';
import path from 'node:path';
import { checkShop } from '../shared/shops.mjs';

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run shop:check -- shops/<id>.json');
  process.exit(2);
}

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
const { problems, warnings } = checkShop(shop, id);

for (const w of warnings) console.log(`warning  ${w}`);
for (const p of problems) console.log(`problem  ${p}`);
if (problems.length) {
  console.log(`\n${file}: ${problems.length} problem(s). Fix them before the shop joins.`);
  process.exit(1);
}
console.log(`\n${file}: ready. ${shop.products.length} products, every text passed the firewall.`);
console.log(template ? 'Copy it to shops/<id>.json and restart to join, or upload a CSV on the console\'s "Add your shop" page.' : 'Restart the services to join.');
