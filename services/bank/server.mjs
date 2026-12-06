// Sandbox acquirer: a local emulator of the TBC Checkout ("TPay") API as
// documented at https://developers.tbcbank.ge. Same paths, field names,
// statuses, result codes and id-only callback:
//   POST /v1/tpay/access-token
//   POST /v1/tpay/payments              customer-present payment; with saveCard it links a card (recId)
//   POST /v1/tpay/payments/execution    merchant-initiated charge of a saved card
//   GET  /v1/tpay/payments/{payId}
//   POST /v1/tpay/payments/{payId}/cancel
//   POST /v1/tpay/payments/{recId}/delete
//
// Why an emulator: TBC documents no separate sandbox host for TPay. Testing
// there means a registered merchant on the production host with real cards,
// which the hackathon rules (and common sense) rule out.
//
// One extension on top of the documented API: `agentMandate` on
// /payments/execution. A merchant-initiated charge started by an AI agent is
// accepted only with a Payment Mandate signed by the Mindoba Guard. This is
// what makes the control component impossible to bypass.
import { pathToFileURL } from 'node:url';
import { PORTS, MERCHANTS, SANDBOX_API_KEY, sandboxSecret, url } from '../../shared/config.mjs';
import { onShopJoined } from '../../shared/shops.mjs';
import { createApp, HttpError, call, requireInternal } from '../../shared/http.mjs';
import { verify, loadPublicKeys, newId } from '../../shared/crypto.mjs';

const GUARD = 'mindoba-guard';

/** Errors in the documented RFC 7807 shape. */
function problem(status, title, detail, resultCode) {
  return new HttpError(status, title, detail, {
    type: `https://developers.tbcbank.ge/error-reference#type-${status}`,
    title,
    status,
    detail,
    systemCode: newId('sys'),
    ...(resultCode ? { resultCode } : {}),
  });
}

export async function start() {
  const app = createApp('bank');
  const publicKeys = loadPublicKeys();
  const tokens = new Map(); // access token -> client id
  const payments = new Map();
  const cards = new Map(); // recId -> saved card
  const usedMandates = new Set();
  const state = {
    payerBalance: 1000, // sandbox payer account, GEL
    nextOutcome: 'approve', // approve | decline | timeout, applies to the next agent payment only
  };
  const clients = new Set([...MERCHANTS, GUARD]);
  onShopJoined((id) => {
    clients.add(id);
    Object.assign(publicKeys, loadPublicKeys());
  });
  // In TPay the default callback URL is set in the merchant dashboard.
  const defaultCallback = (merchantId) => `${url(merchantId)}/webhooks/payment`;

  function authenticate(req) {
    const header = req.headers.authorization || '';
    const clientId = tokens.get(header.replace(/^Bearer\s+/i, ''));
    if (!clientId || req.headers.apikey !== SANDBOX_API_KEY) throw problem(401, 'Unauthorized', 'Missing or invalid apikey or access token');
    return clientId;
  }

  const view = (p) => ({
    payId: p.payId,
    status: p.status,
    currency: p.currency,
    amount: p.amount,
    confirmedAmount: p.status === 'Succeeded' || p.status === 'PartialReturned' ? p.amount - p.returnedAmount : 0,
    returnedAmount: p.returnedAmount,
    links: p.links || [],
    transactionId: p.transactionId,
    recurringCard: p.card ? { recId: p.card.recId, cardMask: p.card.cardMask, expiryDate: p.card.expiryDate } : null,
    paymentMethod: 5,
    extra: p.extra || null,
    preAuth: false,
    initiator: p.initiator,
    resultCode: p.resultCode,
    merchantPaymentId: p.merchantPaymentId,
    httpStatusCode: 200,
    developerMessage: null,
    userMessage: null,
    // Emulator-only fields, not part of TPay:
    merchantId: p.merchantId,
    mandateId: p.mandateId || null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  });

  /** TPay posts only {"PaymentId": "..."}; the merchant must read the status back. */
  async function notify(payment) {
    const target = payment.callbackUrl || defaultCallback(payment.merchantId);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        if ((await call(target, { method: 'POST', body: { PaymentId: payment.payId } })).ok) return;
      } catch {
        // retry below
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
    console.warn(`[bank] callback for ${payment.payId} was not delivered`);
  }

  function settle(payment, status, resultCode) {
    if (payment.status !== 'Created' && payment.status !== 'Processing') return;
    payment.status = status;
    payment.resultCode = resultCode;
    payment.updatedAt = new Date().toISOString();
    if (status === 'Succeeded') state.payerBalance -= payment.amount;
    notify(payment);
  }

  function authorize(payment) {
    const outcome = state.nextOutcome;
    state.nextOutcome = 'approve';
    if (outcome === 'timeout') {
      // The acquirer stays silent for a while, then the payment goes through.
      payment.status = 'Processing';
      setTimeout(() => settle(payment, 'Succeeded', 'approved'), 20_000);
      return;
    }
    setTimeout(() => {
      if (outcome === 'decline') return settle(payment, 'Failed', 'decline_general');
      if (payment.amount > state.payerBalance) return settle(payment, 'Failed', 'decline_not_sufficient_funds');
      settle(payment, 'Succeeded', 'approved');
    }, 400);
  }

  /** Rejects any agent payment that the Guard did not authorize for exactly this merchant and amount. */
  function checkMandate(signed, merchantId, amount, currency) {
    const fail = (reason) => {
      throw problem(403, 'mandate_rejected', reason);
    };
    if (!signed?.mandate || !signed.signature) fail('Payment Mandate is missing');
    const { mandate, signature } = signed;
    if (!verify(mandate, signature, publicKeys[GUARD])) fail('Payment Mandate signature is invalid');
    if (mandate.type !== 'PaymentMandate') fail('Wrong mandate type');
    if (mandate.rail !== 'tbc-card') fail('Payment Mandate was issued for another payment rail');
    if (Date.parse(mandate.expires_at) < Date.now()) fail('Payment Mandate has expired');
    if (usedMandates.has(mandate.id)) fail('Payment Mandate was already used');
    if (mandate.merchant_id !== merchantId) fail('Payment Mandate was issued for another merchant');
    if (mandate.currency !== currency) fail('Currency does not match the Payment Mandate');
    if (Math.abs(mandate.amount - amount) > 0.001) fail('Amount does not match the Payment Mandate');
    // Perks (a coupon, points, a gift card) lower what the card is charged. The Guard signed that split:
    // the card is charged exactly the net payable, never the gross total.
    if (mandate.netPayableGel != null && Math.abs(mandate.netPayableGel - amount) > 0.001) fail('Amount does not match the net payable in the Payment Mandate');
    if (mandate.netPayableGel === 0) fail('Nothing to charge: the Payment Mandate is paid by gift card');
    return mandate;
  }

  function newPayment(merchantId, fields) {
    const now = new Date().toISOString();
    const payment = {
      payId: newId('pay'),
      status: 'Created',
      currency: 'GEL',
      returnedAmount: 0,
      resultCode: null,
      transactionId: null,
      merchantId,
      createdAt: now,
      updatedAt: now,
      ...fields,
    };
    payments.set(payment.payId, payment);
    return payment;
  }

  app.post('/v1/tpay/access-token', (req) => {
    const { client_id: clientId, client_secret: secret } = req.body;
    if (req.headers.apikey !== SANDBOX_API_KEY || !clients.has(clientId) || secret !== sandboxSecret(clientId)) {
      throw problem(400, 'invalid_client', 'Client credentials are wrong');
    }
    const token = newId('tok');
    tokens.set(token, clientId);
    return { access_token: token, token_type: 'Bearer', expires_in: 86_400 };
  });

  // Customer-present payment. The cardholder finishes it on the hosted checkout
  // page (approval_url). With saveCard the result carries a recId for later
  // merchant-initiated charges; zero amount is allowed for that, as in TPay.
  app.post('/v1/tpay/payments', (req) => {
    const merchantId = authenticate(req);
    const { amount, returnurl, callbackUrl, merchantPaymentId, description, extra, saveCard, saveCardToDate } = req.body;
    if (!amount?.currency || !returnurl) throw problem(400, 'Bad Request', 'amount.currency and returnurl are required');
    if (amount.currency !== 'GEL') throw problem(400, 'Bad Request', 'The emulator accepts GEL only');
    const total = Number(amount.total || 0);
    if (total < 0 || (total === 0 && !saveCard)) throw problem(400, 'Bad Request', 'amount.total must be positive unless saveCard is set');
    const payment = newPayment(merchantId, {
      amount: total,
      initiator: 'client',
      callbackUrl,
      merchantPaymentId,
      description,
      extra,
      saveCard: Boolean(saveCard),
      saveCardToDate,
    });
    payment.links = [
      { uri: `${url('bank')}/checkout/${payment.payId}`, method: 'REDIRECT', rel: 'approval_url' },
      { uri: `${url('bank')}/v1/tpay/payments/${payment.payId}`, method: 'GET', rel: 'self' },
    ];
    return { ...view(payment), recId: null, expirationMinutes: 12 };
  });

  // Merchant-initiated charge of a saved card: the path an agent purchase takes.
  app.post('/v1/tpay/payments/execution', (req) => {
    const merchantId = authenticate(req);
    const { recId, money, initiator, merchantPaymentId, extra, agentMandate } = req.body;
    const card = cards.get(recId);
    if (!card || card.merchantId !== merchantId) throw problem(400, 'Bad Request', 'Unknown recId for this merchant');
    if (!money || !(money.amount > 0)) throw problem(400, 'Bad Request', 'money.amount must be positive');
    if (money.currency !== 'GEL') throw problem(400, 'Bad Request', 'The emulator accepts GEL only');
    if (String(initiator).toLowerCase() !== 'merchant') throw problem(400, 'Bad Request', 'Only merchant-initiated execution is emulated');
    const mandate = checkMandate(agentMandate, merchantId, money.amount, money.currency);
    usedMandates.add(mandate.id);

    const payment = newPayment(merchantId, {
      amount: money.amount,
      initiator: 'Merchant',
      card,
      merchantPaymentId,
      extra,
      mandateId: mandate.id,
      transactionId: newId('trx'),
    });
    authorize(payment);
    return view(payment);
  });

  app.get('/v1/tpay/payments/:payId', (req) => {
    const clientId = authenticate(req);
    const payment = payments.get(req.params.payId);
    if (!payment || (clientId !== GUARD && payment.merchantId !== clientId)) throw problem(404, 'Not Found', 'No such payment');
    return view(payment);
  });

  // Refund. Money always goes back to the original payer, never to a new destination.
  app.post('/v1/tpay/payments/:payId/cancel', (req) => {
    const clientId = authenticate(req);
    const payment = payments.get(req.params.payId);
    if (!payment || payment.merchantId !== clientId) throw problem(404, 'Not Found', 'No such payment');
    if (!['Succeeded', 'PartialReturned'].includes(payment.status)) {
      throw problem(400, 'Bad Request', `A payment in status ${payment.status} cannot be refunded`);
    }
    const refundable = payment.amount - payment.returnedAmount;
    const amount = Number(req.body.amount ?? refundable);
    if (!(amount > 0) || amount > refundable + 0.001) throw problem(400, 'Bad Request', `Refundable amount is ${refundable} GEL`);
    payment.returnedAmount += amount;
    payment.status = payment.returnedAmount >= payment.amount - 0.001 ? 'Returned' : 'PartialReturned';
    payment.updatedAt = new Date().toISOString();
    state.payerBalance += amount;
    return view(payment);
  });

  // Removes a saved card. Same path shape as TPay: /payments/{recId}/delete.
  app.post('/v1/tpay/payments/:recId/delete', (req) => {
    const merchantId = authenticate(req);
    const card = cards.get(req.params.recId);
    if (!card || card.merchantId !== merchantId) throw problem(404, 'Not Found', 'No such recId');
    cards.delete(req.params.recId);
    return { httpStatusCode: 200 };
  });

  // ---- Hosted checkout page (stands in for tpay.tbcbank.ge/checkout/...) ----
  app.get('/checkout/:payId', (req, res) => {
    const payment = payments.get(req.params.payId);
    if (!payment) throw problem(404, 'Not Found', 'No such payment');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Sandbox checkout</title>
      <body style="font-family:sans-serif;max-width:520px;margin:48px auto">
      <h2>Sandbox checkout (emulator)</h2>
      <p>Payment ${payment.payId}, ${payment.amount} GEL${payment.saveCard ? ', the card will be saved for later charges' : ''}. Status: ${payment.status}.</p>
      <form method="post" action="/checkout/${payment.payId}/approve"><button>Pay with the sandbox card</button></form></body>`);
  });

  // The cardholder completes the hosted page. In the demo the user console calls this on the user's behalf.
  app.post('/checkout/:payId/approve', (req) => {
    requireInternal(req);
    const payment = payments.get(req.params.payId);
    if (!payment) throw problem(404, 'Not Found', 'No such payment');
    if (payment.status !== 'Created') throw problem(400, 'Bad Request', `Payment is already ${payment.status}`);
    if (payment.amount > state.payerBalance) {
      settle(payment, 'Failed', 'decline_not_sufficient_funds');
    } else {
      if (payment.saveCard) {
        payment.card = { recId: newId('rec'), merchantId: payment.merchantId, cardMask: '4000 00** **** 0002', expiryDate: payment.saveCardToDate || '1230' };
        cards.set(payment.card.recId, payment.card);
      }
      payment.transactionId = newId('trx');
      settle(payment, 'Succeeded', 'approved');
    }
    return view(payment);
  });

  // ---- Sandbox controls, used by the demo console only ----
  app.get('/admin/state', (req) => {
    requireInternal(req);
    return {
      ...state,
      savedCards: cards.size,
      payments: [...payments.values()].filter((p) => p.amount > 0).map(view).reverse(),
    };
  });

  app.post('/admin/scenario', (req) => {
    requireInternal(req);
    if (['approve', 'decline', 'timeout'].includes(req.body.nextOutcome)) state.nextOutcome = req.body.nextOutcome;
    if (Number.isFinite(req.body.payerBalance)) state.payerBalance = req.body.payerBalance;
    return state;
  });

  return app.listen(PORTS.bank);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
