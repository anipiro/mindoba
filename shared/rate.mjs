// USD to GEL, for the dollar tokens (USDC, USDG) on the Solana rail.
//
// Order: TBC Bank's Exchange Rates API (official NBG rate) when TBC_API_KEY is set, then the National Bank of
// Georgia's public JSON, then a fixed fallback. The launcher reads it once at start and hands it to every service,
// so a shop's quote and the Guard's check always use the same rate for the whole run.
// MINDOBA_RATE=fixed skips the network (the tests use it).

export const FALLBACK_USD_GEL = 2.7;
const TBC_HOST = process.env.TBC_API_HOST || 'https://test-api.tbcbank.ge';
const NBG_URL = 'https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/?currencies=USD';

async function getJson(url, headers = {}, ms = 4000) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Finds a USD rate in a response whose exact shape may vary: an object with code/currency USD and a rate. */
function findUsd(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUsd(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const code = String(value.code || value.currency || value.currencyCode || value.ccy || '').toUpperCase();
    const rate = Number(value.rate ?? value.value ?? value.officialRate ?? value.middleRate);
    if (code === 'USD' && rate > 0) return { rate: rate / Number(value.quantity || 1), date: value.validFromDate || value.date || null };
    for (const child of Object.values(value)) {
      const found = findUsd(child);
      if (found) return found;
    }
  }
  return null;
}

/** @returns {Promise<{usd_gel: number, source: 'tbc'|'nbg'|'fixed', date: string|null}>} */
export async function fetchUsdRate() {
  if (process.env.MINDOBA_RATE === 'fixed') return { usd_gel: FALLBACK_USD_GEL, source: 'fixed', date: null };
  if (process.env.TBC_API_KEY) {
    try {
      const found = findUsd(await getJson(`${TBC_HOST}/v1/exchange-rates/nbg?currency=USD`, { apikey: process.env.TBC_API_KEY }));
      if (found) return { usd_gel: found.rate, source: 'tbc', date: found.date };
    } catch {
      // fall through to the National Bank's own feed
    }
  }
  try {
    const found = findUsd(await getJson(NBG_URL));
    if (found) return { usd_gel: found.rate, source: 'nbg', date: found.date };
  } catch {
    // offline: the fixed rate below
  }
  return { usd_gel: FALLBACK_USD_GEL, source: 'fixed', date: null };
}

/** What the launcher handed down, as the services see it. */
export function currentRate() {
  const usd = Number(process.env.MINDOBA_USD_GEL);
  return usd > 0
    ? { usd_gel: usd, source: process.env.MINDOBA_RATE_SOURCE || 'fixed', date: process.env.MINDOBA_RATE_DATE || null }
    : { usd_gel: FALLBACK_USD_GEL, source: 'fixed', date: null };
}
