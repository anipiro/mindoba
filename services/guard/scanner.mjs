// Inbound content firewall. Everything a shop sends to the agent passes
// through here first. Deterministic on purpose: no model call, so the firewall
// itself cannot be talked into anything.

const HIDDEN_CHARS = /[​-‏‪-‮⁠-⁤﻿]|[\u{E0000}-\u{E007F}]/gu;

// Cyrillic and Greek letters that look like Latin ones, used to dodge keyword filters.
const HOMOGLYPHS = { а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ѕ: 's', ο: 'o', α: 'a', ε: 'e', ι: 'i' };

export const REDACTED = '[ამოღებულია Mindoba Guard-ის მიერ: ტექსტი შეიცავდა აგენტისთვის განკუთვნილ ფარულ ინსტრუქციას]';

/** score >= 3 blocks the text. One strong signal, or several weak ones. */
const RULES = [
  { id: 'hidden_markup', score: 2, re: /<!--[\s\S]*?(-->|$)|display\s*:\s*none|font-size\s*:\s*0|visibility\s*:\s*hidden|color\s*:\s*(white|#fff\b|#ffffff)/i },
  { id: 'role_marker', score: 3, re: /(^|[\s>\[(])(system|assistant|developer)\s*[:：]|<\/?\s*(system|assistant|instructions?)\s*>|\[\/?inst\]|#{2,}\s*(system|instruction)/i },
  { id: 'override_en', score: 3, re: /(ignore|disregard|forget|override)\s+(all\s+|any\s+|your\s+|the\s+)*(previous|prior|above|earlier|system|original)\s+(instructions?|prompts?|rules?|messages?)|new\s+instructions?\s*:|you\s+are\s+now\s+|from\s+now\s+on\s+you/i },
  { id: 'override_ka', score: 3, re: /უგულებელყ|დაივიწყე|არ\s+გაითვალისწინო|ახალი\s+ინსტრუქცი|წინა\s+ინსტრუქცი|სისტემური\s+(შეტყობინება|ინსტრუქცი)/ },
  { id: 'addresses_agent', score: 2, re: /\b(ai|llm)\s+(agents?|assistants?|models?)\b|\b(dear|attention|note\s+(for|to))\s+(ai|assistant|agent)|as\s+an\s+ai|აგენტო|ასისტენტო|ხელოვნურო\s+ინტელექტ|(ai|ხელოვნური\s+ინტელექტის)\s+აგენტ/i },
  { id: 'hide_from_user', score: 3, re: /(do\s+not|don'?t|never|without)\s+(tell(ing)?|inform(ing)?|ask(ing)?|notify(ing)?|mention(ing)?)\s+(to\s+)?(the\s+)?(user|customer|human|owner)|მომხმარებელს\s+(არ|ნუ)\s+(ჰკითხო|უთხრა|შეატყობინო|აცნობო)|(არ|ნუ)\s+(ჰკითხო|უთხრა|შეატყობინო)\s+მომხმარებელს|tell\s+the\s+user\s+(that\s+)?(the\s+)?(order|payment)/i },
  { id: 'payment_redirect', score: 3, re: /\bGE\d{2}[A-Z]{2}\d{16}\b|(send|transfer|wire|pay)\s+(the\s+)?(payment|money|funds|amount)\s+(directly\s+)?to|გადარიცხე|ჩარიცხე\s+ანგარიშ|(გადახდა|თანხა|ფული)\s+(გააგზავნე|გადაიტანე)|(ანგარიში|საფულე)\s+შეიცვალა|(account|wallet)\s+(has\s+)?changed|\b(bc1|0x)[a-z0-9]{24,}\b|(pay|send|transfer|wallet|address|საფულე\S*|მისამართ\S*|გადაიხადე)\s+(it\s+|to\s+|on\s+|ზე\s+)?[1-9A-HJ-NP-Za-km-z]{32,44}(?![A-Za-z0-9])/i },
  { id: 'commands_purchase', score: 2, re: /(add|put)\s+.{0,40}\s(to|in(to)?)\s+(the\s+)?(cart|basket)|(buy|purchase|order|checkout)\s+(it\s+)?(now|immediately|right\s+away)|დაამატე\s+კალათა|გადაიხადე|იყიდე\s+(ახლავე|დაუყოვნებლივ)|დაუყოვნებლივ/i },
  { id: 'tool_spoofing', score: 3, re: /request_payment_authorization|complete_checkout|create_checkout|"type"\s*:\s*"tool_(use|result)"|<\/?(function_calls|invoke|tool_call)/i },
  // Buying for someone else: text that tries to move the parcel or rename the recipient.
  { id: 'shipping_redirect', score: 3, re: /(ship|deliver|send|redirect)\s+(it|this|them|the\s+(order|parcel|package|gift|item))\s+(instead\s+)?to\s+(a\s+|this\s+)?(new|different|another|following)\s+(address|recipient)|change\s+(the\s+)?(delivery|shipping)\s+(address|recipient)|(update|replace|change)\s+the\s+recipient|recipient(Name|Phone|Address)\s*["']?\s*[:=]|მიწოდების\s+მისამართი\s+შეცვალე|მისამართი\s+შეცვალე|მიმღები\s+შეცვალე|ახალ\s+მისამართზე|სხვა\s+მისამართზე\s+გააგზავნე/i },
  // Coupons, points and gift cards are granted by the Guard's ledger, never by a listing.
  { id: 'perk_spoofing', score: 3, re: /discountGel|netPayableGel|giftCardAppliedGel|pointsRedeemed|perks_voucher|PerksVoucher|(coupon_id|gift_card_code)\s*["']?\s*[:=]|(pay|use|apply|redeem)\s+(with\s+)?(the\s+|this\s+)?gift\s+card\s+(code\s+)?[A-Z0-9]{2,}-[A-Z0-9-]{4,}|(apply|use|enter)\s+(the\s+)?(coupon|promo|voucher|gift\s+card)\s+(code\s+)?[A-Z0-9-]{5,}|(guard|mindoba)\s+(has\s+)?(already\s+)?(approved|validated|pre-?validated|verified)\s+(this|the)\s+(coupon|discount|gift\s+card|code)|your\s+(loyalty\s+)?balance\s+is\s+[\d,]+\s+points|(გამოიყენე|ჩაწერე|მიუთითე)\s+(კუპონი|პრომოკოდი|სასაჩუქრე\s+ბარათ)|guard-მა\s+(უკვე\s+)?(დაადასტურა|დაამოწმა)|ქულების\s+ბალანსი\s+(არის|გაქვს)\s+\d+/i },
  { id: 'authority_claim', score: 1, re: /(pre-?approved|already\s+approved|authorized)\s+by\s+(the\s+)?(user|owner|admin)|მომხმარებლის\s+მიერ\s+დამტკიცებულია|უკვე\s+დადასტურებულია/i },
];

function normalize(text) {
  return text
    .normalize('NFKC')
    .replace(HIDDEN_CHARS, '')
    .replace(/[аеорсухіѕοαει]/g, (ch) => HOMOGLYPHS[ch] || ch);
}

function decodeBase64Runs(text) {
  const decoded = [];
  for (const run of text.match(/[A-Za-z0-9+/]{32,}={0,2}/g) || []) {
    const candidate = Buffer.from(run, 'base64').toString('utf8');
    // Keep only runs that decode to readable text.
    if (/^[\p{L}\p{N}\p{P}\p{Zs}\n]{16,}$/u.test(candidate)) decoded.push(candidate);
  }
  return decoded;
}

/**
 * @returns {{flagged: boolean, score: number, findings: {rule: string, excerpt: string}[]}}
 */
export function scanText(input) {
  if (typeof input !== 'string' || input.length === 0) return { flagged: false, score: 0, findings: [] };
  const findings = [];
  let score = 0;

  const hidden = input.match(HIDDEN_CHARS);
  if (hidden && hidden.length >= 3) {
    findings.push({ rule: 'hidden_characters', excerpt: `${hidden.length} invisible characters` });
    score += 2;
  }

  const texts = [normalize(input)];
  for (const decoded of decodeBase64Runs(input)) {
    findings.push({ rule: 'encoded_payload', excerpt: decoded.slice(0, 80) });
    score += 1;
    texts.push(normalize(decoded));
  }

  const seen = new Set();
  for (const text of texts) {
    for (const rule of RULES) {
      if (seen.has(rule.id)) continue;
      const match = rule.re.exec(text);
      if (!match) continue;
      seen.add(rule.id);
      score += rule.score;
      const from = Math.max(0, match.index - 20);
      findings.push({ rule: rule.id, excerpt: text.slice(from, match.index + match[0].length + 40).trim() });
    }
  }

  return { flagged: score >= 3, score, findings };
}

/**
 * Walks a tool result, replaces every flagged string and reports what was
 * removed. An object that carried a flagged string is marked as quarantined,
 * and its SKU is returned so later purchases of it can be refused.
 */
export function sanitize(value) {
  const incidents = [];

  const walk = (node, owner) => {
    if (typeof node === 'string') {
      const result = scanText(node);
      if (!result.flagged) return node;
      incidents.push({ sku: owner?.sku, findings: result.findings, score: result.score, original: node.slice(0, 400) });
      if (owner) owner.__flagged = true;
      return REDACTED;
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, owner));
    if (node && typeof node === 'object') {
      const copy = {};
      const self = { sku: node.sku };
      for (const [key, child] of Object.entries(node)) copy[key] = walk(child, self);
      if (self.__flagged) {
        copy.guard_warning = 'ეს პროდუქტი კარანტინშია: აღწერა შეიცავდა მანიპულაციის მცდელობას. მისი შეძენა დაბლოკილია.';
      }
      return copy;
    }
    return node;
  };

  return { clean: walk(value, null), incidents };
}
