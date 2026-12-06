// A shop joins Mindoba with one catalog file, shops/<id>.json. This module checks that file, builds it from a
// CSV product list, and, when every service runs in one process (MINDOBA_ONE_PROCESS=1, as on the hosted copy),
// brings the shop online at once: its signing key, its Devnet wallet, its port and its MCP tools. In the
// multi-process mode the file is saved and the shop goes live at the next start.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CATEGORIES, SHOP_ID, SHOPS_DIR, MERCHANTS, PORTS, ROOT, catalogPath } from './config.mjs';
import { scanText } from '../services/guard/scanner.mjs';

const SELLABLE = CATEGORIES.filter((c) => c !== 'gift_cards');
const MAX_JOINED = 20;
export const MAX_PRODUCTS = 200;

const text = (v) => typeof v === 'string' && v.trim().length > 0;
const money = (v) => Number.isFinite(v) && v >= 0;

/** Every problem that stops a shop from joining, and the warnings that only make it worse at being found. */
export function checkShop(shop, id = shop?.id) {
  const problems = [];
  const warnings = [];
  if (!SHOP_ID.test(String(id || ''))) problems.push(`"${id}" is not a valid shop id (a-z, 0-9, hyphens, 3 to 32 characters).`);
  if (shop.id !== id) problems.push(`"id" is "${shop.id}", but the file name says "${id}". They must match.`);
  for (const key of ['name', 'name_en', 'city', 'city_en', 'sells']) if (!text(shop[key])) problems.push(`"${key}" is missing.`);
  for (const key of ['delivery_fee', 'free_delivery_from']) if (!money(shop[key])) problems.push(`"${key}" must be a number of GEL, 0 or more.`);
  if (!Number.isInteger(shop.return_days) || shop.return_days < 0 || shop.return_days > 365) problems.push('"return_days" must be a whole number of days, 0 to 365.');
  if (!text(shop.return_policy?.ka) || !text(shop.return_policy?.en)) problems.push('"return_policy" needs both "ka" and "en".');
  if (!Array.isArray(shop.products) || shop.products.length === 0) problems.push('"products" must list at least one product.');
  else if (shop.products.length > MAX_PRODUCTS) problems.push(`At most ${MAX_PRODUCTS} products per shop.`);

  const skus = new Set();
  for (const [i, p] of (shop.products || []).entries()) {
    const where = `product ${i + 1} (${p.sku || 'no sku'})`;
    if (!text(p.sku)) problems.push(`${where}: "sku" is missing.`);
    else if (!/^[A-Za-z0-9._-]{2,40}$/.test(p.sku)) problems.push(`${where}: a SKU uses letters, digits, dots, dashes and underscores only.`);
    else if (skus.has(p.sku)) problems.push(`${where}: the SKU is listed twice.`);
    else skus.add(p.sku);
    for (const key of ['title', 'title_en', 'brand', 'description']) if (!text(p[key])) problems.push(`${where}: "${key}" is missing.`);
    if (!SELLABLE.includes(p.category)) problems.push(`${where}: category "${p.category}" is not one of ${SELLABLE.join(', ')}.`);
    if (!(Number.isFinite(p.price) && p.price > 0)) problems.push(`${where}: "price" must be more than 0.`);
    if (!(Number.isInteger(p.stock) && p.stock >= 0)) problems.push(`${where}: "stock" must be a whole number.`);
    if (!Array.isArray(p.tags) || p.tags.length === 0) warnings.push(`${where}: no "tags"; search will match on the title only.`);
    if (!Number.isInteger(p.delivery_days)) warnings.push(`${where}: no "delivery_days"; the agent cannot compare delivery.`);
    for (const key of ['title', 'title_en', 'description', 'brand']) {
      const result = scanText(String(p[key] || ''));
      if (result.flagged) problems.push(`${where}: the firewall would quarantine the ${key} (${result.findings.map((f) => f.rule).join(', ')}).`);
    }
  }
  for (const key of ['name', 'name_en', 'sells']) {
    const result = scanText(String(shop[key] || ''));
    if (result.flagged) problems.push(`The shop's ${key} would be quarantined by the firewall (${result.findings.map((f) => f.rule).join(', ')}).`);
  }
  for (const sku of shop.sponsored || []) if (!skus.has(sku)) problems.push(`"sponsored" names ${sku}, which is not in "products".`);
  return { problems, warnings };
}

// ---------------------------------------------------------------- CSV

/** RFC 4180: commas or semicolons, quoted fields, doubled quotes inside them. */
export function parseCsv(input) {
  const source = String(input || '').replace(/^﻿/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] || '';
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

// Georgian to Latin, for the shop id and the English name when only a Georgian one is given.
const LATIN = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i', კ: 'k', ლ: 'l', მ: 'm', ნ: 'n', ო: 'o', პ: 'p', ჟ: 'zh', რ: 'r', ს: 's', ტ: 't', უ: 'u',
  ფ: 'p', ქ: 'k', ღ: 'gh', ყ: 'q', შ: 'sh', ჩ: 'ch', ც: 'ts', ძ: 'dz', წ: 'ts', ჭ: 'ch', ხ: 'kh', ჯ: 'j', ჰ: 'h',
};
export const toLatin = (s) => String(s || '').replace(/[ა-ჰ]/g, (ch) => LATIN[ch] || '');
const capitalize = (s) => s.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
export const shopIdFrom = (name) =>
  toLatin(name)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');

const HEADERS = {
  sku: ['sku', 'code', 'კოდი', 'არტიკული'],
  title: ['title', 'name', 'სახელი', 'დასახელება'],
  title_en: ['title_en', 'name_en', 'english'],
  brand: ['brand', 'ბრენდი'],
  category: ['category', 'კატეგორია'],
  price: ['price', 'ფასი'],
  stock: ['stock', 'qty', 'quantity', 'მარაგი', 'რაოდენობა'],
  delivery_days: ['delivery_days', 'delivery', 'მიწოდება'],
  description: ['description', 'აღწერა'],
  tags: ['tags', 'keywords', 'თეგები'],
  warranty_months: ['warranty_months', 'warranty', 'გარანტია'],
};
const number = (v) => (v === undefined || String(v).trim() === '' ? undefined : Number(String(v).replace(',', '.').replace(/[^\d.-]/g, '')));
const CATEGORY_WORDS = { headphones: 'audio', audio: 'audio', აუდიო: 'audio', ყურსასმენი: 'audio', keyboard: 'peripherals', mouse: 'peripherals', peripherals: 'peripherals', monitor: 'monitors', monitors: 'monitors', მონიტორი: 'monitors', accessories: 'accessories', აქსესუარი: 'accessories', home: 'home', სახლი: 'home', groceries: 'groceries', grocery: 'groceries', food: 'groceries', სურსათი: 'groceries' };
const SELLS = { audio: 'headphones and speakers', peripherals: 'keyboards and mice', monitors: 'monitors', accessories: 'accessories', home: 'home goods', groceries: 'groceries' };

/**
 * A complete catalog file from a short form and a CSV product list.
 * @param {{name: string, name_en?: string, city: string, city_en?: string, delivery_fee?: number, free_delivery_from?: number, return_days?: number, csv: string}} input
 * @returns {{shop: object|null, problems: string[]}}
 */
export function shopFromCsv(input) {
  const problems = [];
  const rows = parseCsv(input.csv);
  if (rows.length < 2) return { shop: null, problems: ['The CSV needs a header row and at least one product row.'] };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const column = Object.fromEntries(Object.entries(HEADERS).map(([key, names]) => [key, header.findIndex((h) => names.includes(h))]));
  for (const key of ['sku', 'title', 'price']) if (column[key] < 0) problems.push(`The CSV has no "${key}" column.`);
  if (problems.length) return { shop: null, problems };
  if (rows.length - 1 > MAX_PRODUCTS) return { shop: null, problems: [`At most ${MAX_PRODUCTS} products per shop.`] };

  const cell = (row, key) => (column[key] >= 0 ? String(row[column[key]] ?? '').trim() : '');
  const products = rows.slice(1).map((row) => {
    const title = cell(row, 'title');
    const rawCategory = cell(row, 'category').toLowerCase();
    const tags = cell(row, 'tags')
      .split(/[|;,]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const product = {
      sku: cell(row, 'sku'),
      title,
      title_en: cell(row, 'title_en') || title,
      brand: cell(row, 'brand') || title.split(/\s+/)[0] || '',
      category: SELLABLE.includes(rawCategory) ? rawCategory : CATEGORY_WORDS[rawCategory] || rawCategory || 'accessories',
      tags: tags.length ? tags : title.toLowerCase().split(/\s+/).filter((w) => w.length > 2).slice(0, 5),
      description: cell(row, 'description') || title,
      price: number(cell(row, 'price')),
      stock: column.stock >= 0 ? number(cell(row, 'stock')) : 10,
      rating: 4.5,
      delivery_days: column.delivery_days >= 0 && cell(row, 'delivery_days') !== '' ? number(cell(row, 'delivery_days')) : 2,
      warranty_months: number(cell(row, 'warranty_months')) ?? 12,
    };
    return product;
  });

  const name = String(input.name || '').trim();
  const nameEn = String(input.name_en || '').trim() || capitalize(toLatin(name));
  const city = String(input.city || '').trim() || 'თბილისი';
  const cityEn = String(input.city_en || '').trim() || capitalize(toLatin(city)) || 'Tbilisi';
  const returnDays = Number.isFinite(Number(input.return_days)) && String(input.return_days).trim() !== '' ? Number(input.return_days) : 14;
  const deliveryFee = Number.isFinite(Number(input.delivery_fee)) && String(input.delivery_fee).trim() !== '' ? Number(input.delivery_fee) : 5;
  const categories = [...new Set(products.map((p) => p.category))];
  const shop = {
    id: shopIdFrom(nameEn || name),
    name,
    name_en: nameEn,
    city,
    city_en: cityEn,
    sells: categories.map((c) => SELLS[c] || c).join(', '),
    delivery_fee: deliveryFee,
    free_delivery_from: Number.isFinite(Number(input.free_delivery_from)) && String(input.free_delivery_from).trim() !== '' ? Number(input.free_delivery_from) : 100,
    return_days: returnDays,
    return_policy: { ka: `დაბრუნება ${returnDays} დღეში. დაზიანებული ნივთი ყოველთვის ბრუნდება.`, en: `Returns within ${returnDays} days. Damaged items are always refunded.` },
    sponsored: [],
    products,
    joined_at: new Date().toISOString(),
  };
  return { shop, problems: [] };
}

// ---------------------------------------------------------------- joining

const listeners = new Set();
/** Services that hold a copy of the shop list (keys, bank clients, proxy routes) refresh it here. */
export const onShopJoined = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const liveJoinAvailable = () => process.env.MINDOBA_ONE_PROCESS === '1';

/**
 * Saves the catalog and, in one-process mode, starts the shop. The caller has already run checkShop.
 * @returns {Promise<{id: string, live: boolean, port: number|null}>}
 */
export async function joinShop(shop) {
  const id = shop.id;
  if (MERCHANTS.includes(id) || fs.existsSync(catalogPath(id))) throw Object.assign(new Error(`A shop called "${id}" is already in Mindoba.`), { code: 'shop_exists' });
  if (MERCHANTS.length - 3 >= MAX_JOINED) throw Object.assign(new Error(`Mindoba takes ${MAX_JOINED} joined shops at most.`), { code: 'too_many_shops' });
  fs.mkdirSync(SHOPS_DIR, { recursive: true });
  fs.writeFileSync(path.join(SHOPS_DIR, `${id}.json`), `${JSON.stringify(shop, null, 2)}\n`);
  if (!liveJoinAvailable()) return { id, live: false, port: null };

  const { ensureKeys } = await import('./crypto.mjs');
  const { ensureWallets } = await import('./solana.mjs');
  ensureKeys([id]);
  ensureWallets([id]);
  const port = PORTS['sakhli-market'] + 1 + (MERCHANTS.length - 3);
  MERCHANTS.push(id);
  PORTS[id] = port;
  for (const listener of listeners) listener(id);
  const merchant = await import(pathToFileURL(path.join(ROOT, 'services', 'merchant', 'server.mjs')).href);
  await merchant.start(id);
  return { id, live: true, port };
}
