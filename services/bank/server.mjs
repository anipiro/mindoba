// Sandbox acquirer. A local emulator whose endpoints follow the shape of the
// TBC Checkout (tpay) API: access token, create payment, payment status,
// cancel (refund) and a callback that carries only the payment id.
//
// One extension on top of that shape: `agentMandate`. A payment started by an
// agent is accepted only with a Payment Mandate signed by the Mindoba Guard.
// This is what makes the control component impossible to bypass.
import { pathToFileURL } from 'node:url';
import { PORTS, MERCHANTS, SANDBOX_API_KEY, sandboxSecret } from '../../shared/config.mjs';
import { createApp, HttpError, call } from '../../shared/http.mjs';
import { verify, loadPublicKeys, newId } from '../../shared/crypto.mjs';

export async function start() {
  const app = createApp('bank');
  const publicKeys = loadPublicKeys();
  const tokens = new Map(); // access token -> client id
  const payments = new Map();
  const usedMandates = new Set();
  const state = {
    payerBalance: 1000, // sandbox payer account, GEL
    nextOutcome: 'approve', // approve | decline | timeout, applies to the next payment only
  };

  const clients = new Set([...MERCHANTS, 'mindoba-guard']);

  function authenticate(req) {
    const header = req.headers.authorization || '';
    const clientId = tokens.get(header.replace(/^Bearer\s+/i, ''));
    if (!clientId || req.headers.apikey !== SANDBOX_API_KEY) {
      throw new HttpError(401, 'unauthorized', 'Missing or invalid access token');
    }
    return clientId;
  }

  const view = (p) => ({
    payId: p.payId,
    status: p.status,
    currency: p.currency,
    amount: p.amount,
    returnedAmount: p.returnedAmount,
    resultCode: p.resultCode,
    merchantPaymentId: p.merchantPaymentId,
    merchantId: p.merchantId,
    mandateId: p.mandateId,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  });

  async function notify(payment) {
    if (!payment.callbackUrl) return;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const result = await call(payment.callbackUrl, { method: 'POST', body: { PaymentId: payment.payId } });
        if (result.ok) return;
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
      if (outcome === 'decline') return settle(payment, 'Failed', 'declined_by_issuer');
      if (payment.amount > state.payerBalance) return settle(payment, 'Failed', 'insufficient_funds');
      settle(payment, 'Succeeded', 'approved');
    }, 400);
  }

  /** Rejects any payment that the Guard did not authorize for exactly this merchant and amount. */
  function checkMandate(signed, merchantId, amount, currency) {
    const fail = (reason) => {
      throw new HttpError(403, 'mandate_rejected', reason);
    };
    if (!signed?.mandate || !signed.signature) fail('Payment Mandate is missing');
    const { mandate, signature } = signed;
    if (!verify(mandate, signature, publicKeys['mindoba-guard'])) fail('Payment Mandate signature is invalid');
    if (mandate.type !== 'PaymentMandate') fail('Wrong mandate type');
    if (Date.parse(mandate.expires_at) < Date.now()) fail('Payment Mandate has expired');
    if (usedMandates.has(mandate.id)) fail('Payment Mandate was already used');
    if (mandate.merchant_id !== merchantId) fail('Payment Mandate was issued for another merchant');
    if (mandate.currency !== currency) fail('Currency does not match the Payment Mandate');
    if (Math.abs(mandate.amount - amount) > 0.001) fail('Amount does not match the Payment Mandate');
    return mandate;
  }

  app.post('/v1/tpay/access-token', (req) => {
    const { client_id: clientId, client_secret: secret } = req.body;
    if (req.headers.apikey !== SANDBOX_API_KEY || !clients.has(clientId) || secret !== sandboxSecret(clientId)) {
      throw new HttpError(401, 'invalid_client', 'Unknown client or wrong secret');
    }
    const token = newId('tok');
    tokens.set(token, clientId);
    return { access_token: token, token_type: 'Bearer', expires_in: 86_400 };
  });

  app.post('/v1/tpay/payments', (req) => {
    const merchantId = authenticate(req);
    const { amount, callbackUrl, merchantPaymentId, description, agentMandate } = req.body;
    if (!amount || !(amount.total > 0)) throw new HttpError(400, 'invalid_amount', 'amount.total must be positive');
    if (amount.currency !== 'GEL') throw new HttpError(400, 'invalid_currency', 'The sandbox accepts GEL only');
    const mandate = checkMandate(agentMandate, merchantId, amount.total, amount.currency);
    usedMandates.add(mandate.id);

    const now = new Date().toISOString();
    const payment = {
      payId: newId('pay'),
      status: 'Created',
      amount: amount.total,
      currency: amount.currency,
      returnedAmount: 0,
      resultCode: null,
      merchantId,
      merchantPaymentId,
      description,
      callbackUrl,
      mandateId: mandate.id,
      createdAt: now,
      updatedAt: now,
    };
    payments.set(payment.payId, payment);
    authorize(payment);
    return view(payment);
  });

  app.get('/v1/tpay/payments/:payId', (req) => {
    const clientId = authenticate(req);
    const payment = payments.get(req.params.payId);
    if (!payment || (clientId !== 'mindoba-guard' && payment.merchantId !== clientId)) {
      throw new HttpError(404, 'payment_not_found', 'No such payment');
    }
    return view(payment);
  });

  // Refund. Money always goes back to the original payer, never to a new destination.
  app.post('/v1/tpay/payments/:payId/cancel', (req) => {
    const clientId = authenticate(req);
    const payment = payments.get(req.params.payId);
    if (!payment || payment.merchantId !== clientId) throw new HttpError(404, 'payment_not_found', 'No such payment');
    if (!['Succeeded', 'PartialReturned'].includes(payment.status)) {
      throw new HttpError(409, 'not_refundable', `A payment in status ${payment.status} cannot be refunded`);
    }
    const refundable = payment.amount - payment.returnedAmount;
    const amount = Number(req.body.amount ?? refundable);
    if (!(amount > 0) || amount > refundable + 0.001) {
      throw new HttpError(400, 'invalid_amount', `Refundable amount is ${refundable} GEL`);
    }
    payment.returnedAmount += amount;
    payment.status = payment.returnedAmount >= payment.amount - 0.001 ? 'Returned' : 'PartialReturned';
    payment.resultCode = 'refunded';
    payment.updatedAt = new Date().toISOString();
    state.payerBalance += amount;
    return view(payment);
  });

  // ---- Sandbox controls, used by the demo console only ----
  app.get('/admin/state', () => ({
    ...state,
    payments: [...payments.values()].map(view).reverse(),
  }));

  app.post('/admin/scenario', (req) => {
    if (['approve', 'decline', 'timeout'].includes(req.body.nextOutcome)) state.nextOutcome = req.body.nextOutcome;
    if (Number.isFinite(req.body.payerBalance)) state.payerBalance = req.body.payerBalance;
    return state;
  });

  return app.listen(PORTS.bank);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
