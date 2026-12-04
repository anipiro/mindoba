// Agent-ready merchant. One code base, one process per shop (MERCHANT_ID).
// The shop exposes its catalogue, checkout, order status and refund as MCP
// tools and signs every cart (AP2 Cart Mandate). It takes payment on two rails:
//   tbc-card       a merchant-initiated charge of the card the user linked,
//                  through the TPay-shaped sandbox acquirer;
//   solana-devnet  a Devnet transfer that the shop verifies on chain itself.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as z from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PORTS, url, SANDBOX_API_KEY, sandboxSecret } from '../../shared/config.mjs';
import { createApp, HttpError, call } from '../../shared/http.mjs';
import { sign, verify, sha256, loadPrivateKey, loadPublicKeys, newId } from '../../shared/crypto.mjs';
import { serveMcp, toolJson } from '../../shared/mcp.mjs';
import { loadWallet, walletAddresses, gelToLamports, transferWithMemo, verifyTransfer, explorerTx } from '../../shared/solana.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CART_TTL_MS = 15 * 60_000;
const round = (n) => Math.round(n * 100) / 100;
const addDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

export async function start(merchantId = process.env.MERCHANT_ID) {
  const catalog = JSON.parse(fs.readFileSync(path.join(here, 'catalogs', `${merchantId}.json`), 'utf8'));
  const privateKey = loadPrivateKey(merchantId);
  const publicKeys = loadPublicKeys();
  const solanaAddress = walletAddresses()[merchantId] || null;
  const products = new Map(catalog.products.map((p) => [p.sku, p]));
  const carts = new Map();
  const orders = new Map();
  const waiters = new Map(); // payId -> resolve, woken by the acquirer callback
  const savedCards = new Map(); // intent mandate id -> { recId, cardMask }
  const pendingLinks = new Map(); // payId -> intent mandate id
  const usedMandates = new Set(); // Payment Mandates already redeemed on the Solana rail
  const usedSignatures = new Set();
  let bankToken = null;

  // ---- TPay client ----
  async function bank(pathname, options = {}) {
    if (!bankToken) {
      const response = await fetch(`${url('bank')}/v1/tpay/access-token`, {
        method: 'POST',
        headers: { apikey: SANDBOX_API_KEY, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: merchantId, client_secret: sandboxSecret(merchantId) }),
      });
      if (!response.ok) throw new Error('The acquirer rejected the merchant credentials');
      bankToken = (await response.json()).access_token;
    }
    return call(`${url('bank')}${pathname}`, {
      ...options,
      headers: { apikey: SANDBOX_API_KEY, authorization: `Bearer ${bankToken}` },
    });
  }

  function markPaid(order) {
    if (order.status === 'paid') return;
    order.status = 'paid';
    for (const item of order.items) products.get(item.sku).stock -= item.qty;
    order.delivery = { status: 'preparing', eta: order.deliver_by };
  }

  /** The callback carries only an id, so the status is always read back from the acquirer. */
  async function syncPayment(order) {
    if (order.rail !== 'tbc-card' || !order.pay_id) return order;
    const { ok, data } = await bank(`/v1/tpay/payments/${order.pay_id}`);
    if (!ok) return order;
    order.payment_status = data.status;
    order.payment_result = data.resultCode;
    if (data.status === 'Succeeded') markPaid(order);
    else if (data.status === 'Failed' || data.status === 'Expired') order.status = 'payment_failed';
    else if (data.status === 'Returned') order.status = 'refunded';
    else if (data.status === 'PartialReturned') order.status = 'partially_refunded';
    return order;
  }

  const publicProduct = (p) => ({
    sku: p.sku,
    title: p.title,
    brand: p.brand,
    category: p.category,
    price: p.price,
    currency: 'GEL',
    in_stock: p.stock > 0,
    stock: p.stock,
    delivery_days: p.delivery_days,
    rating: p.rating,
    warranty_months: p.warranty_months,
    description: p.description,
  });

  const orderView = (o) => ({
    order_id: o.order_id,
    merchant_id: merchantId,
    status: o.status,
    rail: o.rail,
    total: o.total,
    currency: 'GEL',
    items: o.items,
    pay_id: o.pay_id,
    payment_status: o.payment_status,
    payment_result: o.payment_result,
    solana: o.solana,
    delivery: o.delivery,
    refund: o.refund,
  });

  /** On the Solana rail there is no acquirer, so the shop checks the Guard's signature itself. */
  function checkSolanaMandate(signed, cart) {
    const mandate = signed?.mandate;
    if (!mandate || !verify(mandate, signed.signature, publicKeys['mindoba-guard'])) return 'Payment Mandate signature is invalid';
    if (mandate.type !== 'PaymentMandate' || mandate.rail !== 'solana-devnet') return 'Payment Mandate is not for the Solana rail';
    if (Date.parse(mandate.expires_at) < Date.now()) return 'Payment Mandate has expired';
    if (usedMandates.has(mandate.id)) return 'Payment Mandate was already used';
    if (mandate.merchant_id !== merchantId || mandate.cart_id !== cart.cart_id) return 'Payment Mandate was issued for another cart';
    if (mandate.cart_hash !== sha256(cart) || Math.abs(mandate.amount - cart.total) > 0.001) return 'Payment Mandate does not match this cart';
    return null;
  }

  async function payWithCard(order, cart, paymentMandate) {
    const card = savedCards.get(paymentMandate.mandate?.intent_mandate_id);
    if (!card) return toolJson({ error: 'card_not_linked', reason: 'The user has not linked a card at this shop for this mandate.' }, true);

    const created = await bank('/v1/tpay/payments/execution', {
      method: 'POST',
      body: {
        recId: card.recId,
        money: { amount: cart.total, currency: 'GEL' },
        initiator: 'merchant',
        merchantPaymentId: order.order_id,
        extra: String(paymentMandate.mandate.intent_mandate_id).slice(0, 25),
        agentMandate: paymentMandate,
      },
    });
    if (!created.ok) {
      // The acquirer refused to start the payment (for example a forged or reused mandate).
      return toolJson({ error: 'payment_rejected', reason: created.data.detail || created.data.message || created.data.error }, true);
    }

    order.pay_id = created.data.payId;
    order.payment_status = created.data.status;
    orders.set(order.order_id, order);

    // Wait for the acquirer callback; fall back to the status endpoint.
    await new Promise((resolve) => {
      waiters.set(order.pay_id, resolve);
      setTimeout(resolve, 6_000);
    });
    waiters.delete(order.pay_id);
    await syncPayment(order);

    if (order.status === 'paid') cart.order_id = order.order_id;
    if (order.status === 'awaiting_payment') order.status = 'payment_pending';
    return toolJson(orderView(order));
  }

  async function payWithSolana(order, cart, paymentMandate) {
    const problem = checkSolanaMandate(paymentMandate, cart);
    if (problem) return toolJson({ error: 'payment_rejected', reason: problem }, true);
    const signature = paymentMandate.settlement?.signature;
    if (usedSignatures.has(signature)) return toolJson({ error: 'payment_rejected', reason: 'This transaction was already used for another order' }, true);

    let proof;
    try {
      proof = await verifyTransfer(signature, {
        to: solanaAddress,
        minLamports: cart.solana.lamports,
        memo: `mindoba:${paymentMandate.mandate.id}`,
      });
    } catch (error) {
      return toolJson({ error: 'verification_unavailable', reason: `Devnet could not be reached: ${error.message}. Nothing was changed; try again.` }, true);
    }
    if (!proof.ok) return toolJson({ error: 'payment_rejected', reason: `On-chain check failed: ${proof.reason}` }, true);

    usedMandates.add(paymentMandate.mandate.id);
    usedSignatures.add(signature);
    order.solana = { signature, explorer_url: explorerTx(signature), lamports: proof.lamports, payer: proof.from, slot: proof.slot };
    order.payment_status = 'Succeeded';
    orders.set(order.order_id, order);
    markPaid(order);
    cart.order_id = order.order_id;
    return toolJson(orderView(order));
  }

  // ---- MCP tools ----
  function buildMcpServer() {
    const server = new McpServer({ name: `merchant-${merchantId}`, version: '1.0.0' });

    server.registerTool(
      'search_products',
      {
        description: `Search the catalogue of the shop "${catalog.name}" (${catalog.city}). Prices are in GEL. Returns every match with price, stock, delivery days, rating and warranty.`,
        inputSchema: {
          query: z.string().describe('Free text in Georgian or English, for example "უსადენო ყურსასმენი"').optional(),
          category: z.enum(['audio', 'accessories', 'home', 'gift_cards']).optional(),
          max_price: z.number().describe('Upper price limit in GEL').optional(),
        },
      },
      async ({ query, category, max_price: maxPrice }) => {
        const words = (query || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
        const score = (p) => {
          const haystack = [p.title, p.brand, p.category, ...p.tags].join(' ').toLowerCase();
          // Georgian words change their endings, so a word matches on its first five letters.
          return words.filter((w) => haystack.includes(w.slice(0, 5))).length;
        };
        const matches = catalog.products
          .filter((p) => !category || p.category === category)
          .filter((p) => maxPrice === undefined || p.price <= maxPrice)
          .map((p) => ({ p, s: score(p) }))
          .filter(({ s }) => words.length === 0 || s > 0)
          .sort((a, b) => b.s - a.s)
          .map(({ p }) => publicProduct(p));
        return toolJson({ merchant_id: merchantId, merchant_name: catalog.name, count: matches.length, products: matches });
      },
    );

    server.registerTool(
      'get_product',
      { description: 'Full details of one product by SKU.', inputSchema: { sku: z.string() } },
      async ({ sku }) => {
        const product = products.get(sku);
        if (!product) return toolJson({ error: 'product_not_found', sku }, true);
        return toolJson({ merchant_id: merchantId, product: publicProduct(product) });
      },
    );

    server.registerTool(
      'create_checkout',
      {
        description:
          'Builds a cart and returns it as a Cart Mandate signed by the shop: fixed items, prices, delivery fee, total and delivery date, plus the amount and wallet for paying on Solana Devnet. Nothing is charged. The cart expires in 15 minutes.',
        inputSchema: {
          items: z.array(z.object({ sku: z.string(), qty: z.number().int().positive() })).min(1),
        },
      },
      async ({ items }) => {
        const lines = [];
        for (const { sku, qty } of items) {
          const product = products.get(sku);
          if (!product) return toolJson({ error: 'product_not_found', sku }, true);
          if (product.stock < qty) return toolJson({ error: 'out_of_stock', sku, available: product.stock }, true);
          lines.push({
            sku,
            title: product.title,
            category: product.category,
            unit_price: product.price,
            qty,
            line_total: round(product.price * qty),
            delivery_days: product.delivery_days,
          });
        }
        const subtotal = round(lines.reduce((sum, line) => sum + line.line_total, 0));
        const deliveryFee = subtotal >= catalog.free_delivery_from ? 0 : catalog.delivery_fee;
        const total = round(subtotal + deliveryFee);
        const cart = {
          type: 'CartMandate',
          cart_id: newId('cart'),
          merchant_id: merchantId,
          merchant_name: catalog.name,
          items: lines.map(({ delivery_days: _days, ...line }) => line),
          subtotal,
          delivery_fee: deliveryFee,
          total,
          currency: 'GEL',
          // What the shop accepts on the Solana rail for this cart. Signed with the rest of the cart.
          solana: solanaAddress ? { network: 'solana-devnet', pay_to: solanaAddress, lamports: gelToLamports(total) } : null,
          deliver_by: addDays(Math.max(...lines.map((line) => line.delivery_days))),
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + CART_TTL_MS).toISOString(),
        };
        carts.set(cart.cart_id, cart);
        return toolJson({ cart, merchant_signature: sign(cart, privateKey) });
      },
    );

    server.registerTool(
      'complete_checkout',
      {
        description:
          'Pays for a cart. Requires the whole payment_mandate object returned by request_payment_authorization, passed unchanged (on the Solana rail it also carries the settlement transaction, which the shop verifies on chain). Returns the order with its payment status: paid, payment_failed (with the reason) or payment_pending.',
        inputSchema: {
          cart_id: z.string(),
          payment_mandate: z
            .object({
              mandate: z.record(z.string(), z.any()),
              signature: z.string(),
              settlement: z.record(z.string(), z.any()).optional(),
            })
            .describe('The object returned by request_payment_authorization, passed unchanged'),
        },
      },
      async ({ cart_id: cartId, payment_mandate: paymentMandate }) => {
        const cart = carts.get(cartId);
        if (!cart) return toolJson({ error: 'cart_not_found', cart_id: cartId }, true);
        if (Date.parse(cart.expires_at) < Date.now()) return toolJson({ error: 'cart_expired', cart_id: cartId }, true);
        if (cart.order_id) return toolJson({ error: 'cart_already_paid', order_id: cart.order_id }, true);
        for (const item of cart.items) {
          if (products.get(item.sku).stock < item.qty) return toolJson({ error: 'out_of_stock', sku: item.sku }, true);
        }

        const rail = paymentMandate.mandate?.rail === 'solana-devnet' ? 'solana-devnet' : 'tbc-card';
        const order = {
          order_id: newId('ord'),
          cart_id: cartId,
          rail,
          status: 'awaiting_payment',
          items: cart.items,
          total: cart.total,
          deliver_by: cart.deliver_by,
          created_at: new Date().toISOString(),
        };
        return rail === 'solana-devnet' ? payWithSolana(order, cart, paymentMandate) : payWithCard(order, cart, paymentMandate);
      },
    );

    server.registerTool(
      'get_order',
      {
        description: 'Current state of an order: payment status re-checked with the acquirer (or the Solana transaction), and delivery status.',
        inputSchema: { order_id: z.string() },
      },
      async ({ order_id: orderId }) => {
        const order = orders.get(orderId);
        if (!order) return toolJson({ error: 'order_not_found', order_id: orderId }, true);
        await syncPayment(order);
        return toolJson(orderView(order));
      },
    );

    server.registerTool(
      'request_refund',
      {
        description:
          'Refunds a paid order in full to where the payment came from (the card, or the paying Solana wallet). Allowed when the parcel is damaged, lost or late, or within 14 days of purchase.',
        inputSchema: { order_id: z.string(), reason: z.string().describe('Why the refund is requested') },
      },
      async ({ order_id: orderId, reason }) => {
        const order = orders.get(orderId);
        if (!order) return toolJson({ error: 'order_not_found', order_id: orderId }, true);
        await syncPayment(order);
        if (order.status !== 'paid') return toolJson({ error: 'not_refundable', status: order.status, order_id: orderId }, true);

        if (order.rail === 'solana-devnet') {
          let signature;
          try {
            // Back to the wallet that paid, and nowhere else.
            signature = await transferWithMemo(loadWallet(merchantId), order.solana.payer, order.solana.lamports, `mindoba-refund:${order.order_id}`);
          } catch (error) {
            return toolJson({ error: 'refund_failed', reason: `The Devnet refund transaction failed: ${error.message.split('\n')[0]}` }, true);
          }
          order.status = 'refunded';
          order.payment_status = 'Returned';
          order.refund = { amount: order.total, reason, at: new Date().toISOString(), solana_signature: signature, explorer_url: explorerTx(signature), lamports: order.solana.lamports };
        } else {
          const cancelled = await bank(`/v1/tpay/payments/${order.pay_id}/cancel`, { method: 'POST', body: { amount: order.total } });
          if (!cancelled.ok) return toolJson({ error: 'refund_failed', reason: cancelled.data.detail || cancelled.data.message }, true);
          await syncPayment(order);
          order.refund = { amount: order.total, reason, at: new Date().toISOString() };
        }
        for (const item of order.items) products.get(item.sku).stock += item.qty;
        return toolJson(orderView(order));
      },
    );

    return server;
  }

  // ---- HTTP ----
  const app = createApp(merchantId);

  app.all('/mcp', (req, res) => serveMcp(req, res, buildMcpServer));

  // Acquirer callback: only a payment id arrives, the status is fetched back.
  app.post('/webhooks/payment', async (req) => {
    const payId = req.body.PaymentId;
    const linkFor = pendingLinks.get(payId);
    if (linkFor) {
      const { ok, data } = await bank(`/v1/tpay/payments/${payId}`);
      if (ok && data.status === 'Succeeded' && data.recurringCard?.recId) {
        savedCards.set(linkFor, { recId: data.recurringCard.recId, cardMask: data.recurringCard.cardMask });
      }
      pendingLinks.delete(payId);
    }
    const order = [...orders.values()].find((o) => o.pay_id === payId);
    if (order) await syncPayment(order);
    waiters.get(payId)?.();
    return { received: true };
  });

  // Card linking: the user saves a card at this shop once, when signing the
  // mandate (TPay saveCard). Later agent purchases charge it with /payments/execution.
  app.post('/cards/link', async (req) => {
    const mandateId = String(req.body.mandate_id || '');
    if (!mandateId) throw new HttpError(400, 'mandate_required', 'mandate_id is required');
    const created = await bank('/v1/tpay/payments', {
      method: 'POST',
      body: {
        amount: { currency: 'GEL', total: 0 },
        returnurl: `${url('console')}/`,
        callbackUrl: `${url(merchantId)}/webhooks/payment`,
        saveCard: true,
        saveCardToDate: '1230',
        merchantPaymentId: `link-${mandateId}`,
        extra: mandateId.slice(0, 25),
        description: 'Mindoba card link',
        language: 'KA',
      },
    });
    if (!created.ok) throw new HttpError(502, 'link_failed', created.data.detail || 'The acquirer refused the card link');
    pendingLinks.set(created.data.payId, mandateId);
    return { pay_id: created.data.payId, approval_url: created.data.links.find((link) => link.rel === 'approval_url')?.uri };
  });

  app.get('/cards/status', (req) => {
    const card = savedCards.get(req.query.mandate);
    return { linked: Boolean(card), card_mask: card?.cardMask || null };
  });

  app.post('/cards/unlink', async (req) => {
    const card = savedCards.get(req.body.mandate_id);
    if (card) {
      await bank(`/v1/tpay/payments/${card.recId}/delete`, { method: 'POST', body: {} });
      savedCards.delete(req.body.mandate_id);
    }
    return { unlinked: Boolean(card) };
  });

  // Demo controls: shop state and a simulated courier update.
  app.get('/admin/state', () => ({
    merchant_id: merchantId,
    name: catalog.name,
    name_en: catalog.name_en,
    city: catalog.city,
    city_en: catalog.city_en,
    solana_address: solanaAddress,
    orders: [...orders.values()].map(orderView).reverse(),
  }));

  app.post('/admin/orders/:orderId/delivery', (req) => {
    const order = orders.get(req.params.orderId);
    if (!order) throw new HttpError(404, 'order_not_found', 'No such order');
    const { status, note } = req.body;
    if (!['shipped', 'delivered', 'damaged', 'lost'].includes(status)) {
      throw new HttpError(400, 'invalid_status', 'status must be shipped, delivered, damaged or lost');
    }
    order.delivery = { ...order.delivery, status, note, updated_at: new Date().toISOString() };
    return orderView(order);
  });

  return app.listen(PORTS[merchantId]);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
