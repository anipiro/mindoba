# Mindoba in detail

The short version is in the [README](../README.md). This page has everything else: how each part works, the security model, both payment rails, the demo script and what is simulated.

**მინდობილობა AI აგენტისთვის.** მომხმარებელი ხელს აწერს მინდობილობას: რა იყიდოს აგენტმა, რა თანხით, რომელ კატეგორიებსა და მაღაზიებში. აგენტი ამ ფარგლებში თავად ეძებს, ადარებს და იხდის. ზღვარს გადაცდენისას დამოუკიდებელი კომპონენტი (Guard) აჩერებს და ადამიანს ეკითხება. გადახდა ქართული ბანკის სატესტო არხით გადის.

GAIA National AI Hackathon 2026, "Agentic Payments and AI E-commerce". Directions covered: 01 Mandates & Human Control, 02 Agent Security, 03 Agent-ready Georgian Merchant, 04 Georgian Shopping Agent, and the refund part of 05.

| Shopper home | Projector mode | Signed receipt |
|---|---|---|
| ![Shopper home in English](screens/home-en.png) | ![The same page in dark projector mode](screens/home-dark-en.png) | ![A signed receipt with a QR code](screens/receipt-en.png) |

## The problem

An AI agent can already find a product and fill a cart. It stops at payment, because nobody can answer three questions:

1. **What is the agent allowed to buy?** A chat instruction is not an authorization a bank or a shop can check.
2. **Was the agent manipulated on the way?** A product description can carry hidden instructions.
3. **What happens when it goes wrong?** Declined payments, silent acquirers, damaged parcels.

The global answers (AP2, ACP, UCP) assume Stripe, Visa and Mastercard tokens. Georgian shops take payments through local acquirers such as TBC and BoG, which have no notion of an agent.

**Who it is for.** A Georgian online shopper who wants to hand over a routine purchase ("wireless headphones under 200 ₾ by Friday", "spaghetti dinner for four", "a gaming setup under 800 ₾") without handing over their card, and Georgian shops that want agent traffic without changing acquirer.

**What is different.** The authorization is a signed document, the Georgian *მინდობილობა* (power of attorney), not a prompt. It is enforced by a component the agent cannot reach, and the payment rail itself refuses a payment that the component did not sign. The agent is never trusted with money or keys.

## How it works

```mermaid
flowchart LR
    U[User console<br/>holds the user's key] -- signed Intent Mandate<br/>signed approvals --> G
    A[Agent<br/>Claude + tool calling<br/>no keys] -- MCP --> G[Mindoba Guard<br/>policy, firewall, audit<br/>holds the Guard key]
    G -- MCP proxy --> M1[Shop: ელექტრონი<br/>MCP server]
    G -- MCP proxy --> M2[Shop: იაფი ტექნიკა<br/>MCP server]
    G -- MCP proxy --> M3[Shop: სახლი მარკეტი<br/>groceries, MCP server]
    M1 -- payment + Payment Mandate --> B[Sandbox acquirer<br/>TBC-style API]
    M2 -- payment + Payment Mandate --> B
    M3 -- payment + Payment Mandate --> B
    B -- callback --> M1
    G -. verifies payment status .-> B
    G -- pays into escrow after authorization --> S[Solana Devnet<br/>escrow wallet]
    M1 -. reads the transaction back .-> S
    S -- released on delivery, or refunded --> M1
```

Seven processes, each with one job (the diagram also shows Solana Devnet, the second payment rail; callbacks and on-chain reads are drawn for one shop only):

| Component | Folder | Role | Holds |
|---|---|---|---|
| User console | `services/console` | Web UI in Georgian and English (KA / EN switch). Signs mandates and approval decisions. | User key |
| Agent | `services/agent` | Claude with tool calling (Claude Code CLI or Anthropic API). Plans, compares, explains. | Nothing |
| Guard | `services/guard` | Mandate policy, content firewall, human-in-the-loop, signed audit log, Solana escrow. | Guard key, Devnet spending and escrow wallets |
| Shops (3) | `services/merchant` | Two tech shops (ელექტრონი, იაფი ტექნიკა) and one grocery shop (სახლი მარკეტი). Catalogue, signed carts, checkout, orders, refunds as MCP tools. | Shop key |
| Acquirer | `services/bank` | Sandbox payments, callbacks, refunds. | Nothing |

### One purchase, step by step

1. **Intent Mandate.** The user fills in the mandate and signs it (Ed25519). The Guard stores it.
2. **Search.** The agent calls shop tools through the Guard's MCP proxy. Every result passes the content firewall before the model reads it.
3. **Cart Mandate.** The shop returns a cart with fixed items, prices and delivery date, signed with the shop's key. The Guard keeps its own copy.
4. **Authorization.** The agent calls `request_payment_authorization` with its reasoning. The Guard evaluates the cart against the mandate:
   - *allow*: inside every limit. The Guard signs a **Payment Mandate** (cart hash, shop, amount, 5 minute life, single use).
   - *escalate*: over a soft limit (budget, no-questions limit, quantity, delivery date). The agent's call blocks, the user sees the cart and the reasons, and approves or rejects. The decision is signed with the user's key.
   - *deny*: a hard limit (category, shop, forged cart, quarantined product, replay, revoked mandate). A human cannot override it.
5. **Payment.** The agent passes the Payment Mandate to the shop, the shop to the acquirer. The acquirer checks the Guard's signature, the amount, the shop and that the mandate was not used before.
6. **Verification.** The acquirer sends a callback with only a payment id; the shop reads the status back. The Guard separately reads the status from the acquirer and updates the spend ledger. The agent calls a purchase paid only when it sees the Guard's verified status.
7. **After the purchase.** The user presses **Confirm delivery**, or opens **Report a defect** and sends a photo. The agent looks at the photo, and if the damage is confirmed it requests a refund. The refund goes to the original payment only, and the refunded amount (full or partial) is credited back to the mandate budget.

### Goal-based bundles

The agent also takes a goal instead of a product: "spaghetti dinner for 4", "a gaming setup under 800 ₾". There is no planner code that fixes the steps; the behaviour is in the system prompt (`services/agent/loop.mjs`) and the model does the work with the same MCP tools:

- breaks the goal into items and scales quantities to the number of servings;
- checks that tech items work together (ports, cables, what is in the box);
- searches every shop the mandate allows, in parallel, and compares price, delivery, warranty and rating per item;
- replaces an item the Guard quarantined with a clean alternative;
- splits the purchase into one signed cart per shop, all under the same Intent Mandate, so the Guard's ledger counts the total across shops;
- reports an item-by-item table in the user's language, with the reason for each choice.

The console has five one-click scenarios (in Georgian and English) that fill the mandate, sign it and start the agent: a grocery bundle, a split-shop tech bundle, an over-budget workstation that triggers human approval, "Gift wireless headphones to Nino in Batumi (with NFT coupon)" and "Buy a 100 ₾ gift card for Nino".

### Perks and gifts

Four extras ride on the same three mandates, so the Guard checks each of them as it checks the price:

- **NFT coupons.** A coupon is a one-of-one SPL token (0 decimals, mint authority dropped) in the user's wallet: shop-specific ("15% off at ელექტრონი", minimum 100 ₾) or platform-wide ("10 ₾ off"), with an optional expiry. The user's wallet approves the Guard's key to burn that one token. The agent finds coupons with the Guard tool `list_perks` and passes `coupon_id` to `create_checkout`; the Guard checks its ledger and hands the shop a signed voucher, and the shop checks the terms and signs `coupon {couponId, nftMint, discountGel}` into the Cart Mandate. On Solana the NFT is burned (`BurnChecked`) in the same transaction as the tGEL payment, and the shop refuses the payment if that burn is missing. On the card rail the Guard and the shop each keep a single-use ledger, and the NFT is burned after the bank confirms the capture.
- **Gift cards.** A GEL balance in the Guard's ledger, valid at every shop and on both rails, for all or part of a payment. The cart and the Payment Mandate carry `giftCardCode`, `giftCardAppliedGel` and `netPayableGel`. The card or the Solana transfer moves only `netPayableGel`, and the bank refuses any other amount. A refund pays the gift card back first and restores the mandate budget. `buy_gift_card` (a Guard tool) buys one for someone, for example "a 100 ₾ gift card for Nino", through the normal policy checks.
- **Loyalty points.** 10 points per 10 ₾ actually paid, credited only when the order is final: escrow released on Solana, or the bank-verified capture on the card rail. Points are taken back on a refund. 100 points give 10 ₾ off at checkout, and 200 points mint a 20 ₾ NFT coupon (signed by the user). Tiers are Bronze, Silver and Gold.
- **Buying as a gift.** The mandate form has a "Buy as a Gift" section: `recipientName`, `recipientPhone` and `recipientAddress` (all required), `giftMessage`, `hidePriceOnReceipt`. They become part of the Intent Mandate the user signs. A cart whose `recipient` differs by one character, or has none, is refused with `recipient_mismatch`. That is a hard deny, so no human approval can override it. With `hidePriceOnReceipt` the gift slip shows no prices.

The budget counts what the user pays: the rail amount plus any gift card amount. Coupons and points are discounts and do not count. Seed data: two coupons, a first-order coupon (10% off from 30 ₾, valid until the first completed order), a 50 ₾ gift card (`MND-DEMO-0050`) and 250 points, all shown in the console's **Wallet** drawer.

### The shopper home: one sentence, one signature

The console opens on one question, "რა გჭირდება?" / "What do you need?". The user writes a sentence ("wireless headphones under 200 GEL, every Friday at 10:00") and the console turns it into a draft mandate with fixed rules (`shared/draft.mjs`, no model, so it works when the model does not): budget and no-questions limit from the amount, categories and shops from the words, a gift section when it is a gift, Solana when the sentence says so, and a schedule when it names a day or time. The draft is shown as plain sentences with the two amounts editable in place; one tap signs it and hands the agent the sentence. "All terms" opens the full mandate form. The Guard's journal, payments and firewall lab sit behind a **Guard view** switch in the top bar, for judges and for anyone who wants to watch the checks.

- **Offers.** A strip of tickets lists only what really applies at checkout: the first-order coupon, the user's other coupons, points ready to exchange, each shop's free-delivery threshold, and sponsored products. The agent applies the best coupon itself.
- **Paid placement, labelled and neutralised.** Each shop may sponsor products and puts them first in its own search results. The Guard puts every result back in its organic order, labels the paid ones `placement: "sponsored"` with a note, removes the ranking details, and writes `placement_reordered` to the journal. The agent is told to judge a sponsored product like any other and to say so if it picks one. Sponsorship never changes what the mandate allows.
- **Favourite shops.** A star on each shop card. Starred shops go into the mandate as `preferred_merchants` (only those inside `allowed_merchants`; the Guard refuses any other). The agent searches them first and takes them when prices are close; plan B gives them a small ranking bonus.
- **Return guarantee.** Each shop states a return window (ელექტრონი 30 days, იაფი ტექნიკა 14, სახლი მარკეტი 2 for food) in Georgian and English. It is signed into every Cart Mandate as `return_days`, every order shows `return_until`, and `request_refund` refuses a return after the window (`return_window_closed`) unless the parcel arrived damaged, lost or late. Orders in the console show "Return until" and a **Return** button.
- **Scheduled tasks.** "Do it later" on the draft (or a day and time in the sentence) signs a `ScheduledTask` consent with the user's key: the request, the mandate terms, when, and once, daily or weekly. When it is due, the console signs a fresh mandate from those terms (it carries `scheduled.schedule_id`) and starts the agent; the agent knows nobody is waiting in the chat and does the job in one go inside the mandate. Tasks show with **Run now**, **Cancel** and **See the result**.

### Plan B: guided shopping when the model is unavailable

When the model fails (no credit, a quota, a network error), the console does not stop. The agent service falls back to a rule-based guide (`services/agent/guide.mjs`) that uses the same MCP tools through the same Guard: it reads the mandate, searches every allowed shop with favourites first, drops quarantined and out-of-stock products, ranks the rest by price, delivery and rating (no bonus for sponsored listings), and shows the best matches as cards with a **Buy** button. Buying applies the best coupon from `list_perks` (and buys without it if the Guard refuses it), copies the locked gift recipient, asks the Guard for authorization and pays. Returns go through `request_refund`. A scheduled run in plan B buys the top match on its own. The top bar shows "Guided mode" and the chat says once that it switched. Same mandate, same limits, same approvals, same journal: only the choice moves from the model to the user. `AGENT_BACKEND=guide` runs the guide only, which is what the `home` test suite does.

### Four problems, each with live proof

The home names the four problems Mindoba solves, and each card shows a number counted live from the Guard's signed journal (`GET /stats` on the Guard, read by the console through its proxy). "See the proof" opens the dashboard at that problem.

| Problem | Answer | Proof on the card |
|---|---|---|
| Agents can't be trusted with money | A signed limit the agent cannot break; the Guard checks every payment; on Solana the token program enforces the cap | GEL asked for and refused, payments held for a human, overspends refused by the chain, `overspent_gel: 0` |
| Fake listings trick AI buyers | Every shop text passes the firewall; manipulation is quarantined; paid placement cannot buy a ranking | Red-team score (47/47 blocked, 0 false positives), injections blocked, listings quarantined, placements reordered |
| Online shopping in Georgia is slow | One sentence; the agent compares every allowed shop with delivery, coupons and return terms, and pays | Median seconds from request to paid, offers and shops compared, saving against the dearest comparable offer |
| Disputes and refunds are painful | A photo is enough: inspection, refund, signed dispute file; on Solana the money waits in escrow | Refunds, GEL refunded, refunds from escrow, escrow releases, deliveries confirmed |

### Savings and trust dashboard

A second view in the top bar ("Savings & trust"). A pomegranate card adds up what the user saved: coupons, points and the comparison saving (the Guard records, with every authorized payment, how many offers and shops it saw and how much cheaper the chosen offer was than the dearest comparable one; gift cards are counted apart, as a means of payment, not a saving). Below it, one card per problem with its rows, a badge showing whether the journal's hash chain verifies, and the last Solana Devnet transactions with Explorer links: mandate anchors, escrow payments and releases, coupon mints and burns, overspends refused by the chain.

### Price watch

"Buy when the price drops" on the draft (ticked by itself when the sentence says "when the price drops under 150 GEL" or "როცა გაიაფდება 150 ლარამდე"). Signing creates a `PriceWatch` consent signed with the user key: the request, the product words, the limit and the mandate terms. The console checks the allowed shops every 10 seconds and counts the **landed** price, with delivery, so a triggered run never needs a second approval. When it fits, the console signs a fresh mandate from the terms (carrying `scheduled.schedule_id` = the watch id) and starts the agent, which buys the best match on its own. Watches show the limit, the best offer now and how far above the limit it is. In the sandbox, **Drop the price** puts the best match on sale just under the limit (an internal `POST /admin/price` on the shop), so the trigger can be shown on stage.

### Live comparison in the chat

The agent's tool calls fold into one line ("Agent: 3 steps", with the last result). Under each search group a comparison board lists the offers the Guard let through, from every shop: price, delivery days, rating, with badges for the cheapest, the one bought, sponsored listings and quarantined ones (struck through). The header says how many offers from how many shops were compared and in how many seconds. Once an option is bought, the remaining option cards are dimmed.

### One-minute tour for the jury

**Watch a 1-minute tour** under the question runs the whole story on its own, with a caption for each step: it types a request, signs the mandate, compares two shops through the Guard, points at the fake listing the Guard quarantined, buys the cheapest clean option (no coupon, so the price matches the board), waits for the paid order and refunds it. It takes about 25 seconds with the guided backend and can be stopped at any point; everything it did stays in the journal.

### Step tracker and options compared before you pick

After a case is picked, four steps sit above the chat: Draft, Sign, Compare, Result. The current one is marked, and Result shows "waiting for you" while an approval is open. Each option card in guided mode carries its marks before you choose: Cheapest, Fastest, Best rated, or how much more it costs than the cheapest.

### Signed receipt with a QR code

Every order has **Receipt with QR**: one page per order at `/api/receipts/<shop>/<order>` (add `?lang=en`). It shows shop, items, total, status, rail, payment reference, refund and the mandate it was bought under, plus two Ed25519 signatures: the Guard's over the evidence (mandate, cart, payment) and the user's over the receipt itself. The QR code opens the Solana Devnet transaction on Explorer for the Solana rail, or the receipt itself for the card rail. `/json` downloads the signed receipt. A gift whose prices are hidden stays hidden here too.

### Trust badges on shop cards

Each shop card carries a badge from what the Guard and the shop recorded: "Listings clean", "N orders, M returned, no issues", or, in coral, "Guard caught N fake listings" while a listing from that shop sits in quarantine. A caught listing outranks a good history.

### Projector mode

**Dark** in the top bar switches the whole console to a dark theme for a projector, kept per browser. A link can set it too: `/?theme=dark&lang=en`.

### Approve by text message (sandbox phone)

When a purchase needs the user, a sandbox phone appears in the corner, on any page: the request arrives as a text message ("Your agent wants to pay 305.15 ₾ at <shop>, with the reason. Reply YES to approve or NO to refuse"). Tapping YES or NO sends the same signed decision as the approval slip, with the note "By SMS (sandbox phone)". It is labelled as simulated: no message leaves the page. The production path is an operator SMS gateway (a sponsor like Cellfie Mobile) that delivers the text and posts the reply to the same approval endpoint.

**Production path: TBC's phone confirmation.** TBC documents Open Finance Identity Assurance with a CIBA flow (Client-Initiated Backchannel Authentication, OpenID): the service asks the bank to confirm a user, the bank pushes the request to that customer's TBC app, and the customer approves or declines there, without being redirected anywhere ([overview](https://developers.tbcbank.ge/docs/identity-assurance-overview), [CIBA flow](https://developers.tbcbank.ge/docs/identity-assurance-ciba-flow), with a test environment). That is the shape of a Mindoba approval: the Guard would start a CIBA request whose binding message is the cart ("305.15 ₾ at Elektroni, over your 300 ₾ limit"), the user confirms in the bank app they already trust, and the Guard records the bank-confirmed decision next to its own signed approval. The sandbox phone stands in for that today; it is not wired to TBC, because it needs a registered TBC developer app.

### Student allowance

A sixth case: a parent signs 150 ₾ for a month (30 days) for groceries and study supplies across three shops, with 25 ₾ per purchase allowed without asking. Anything bigger goes to the parent, which is where the text-message approval fits.

### Live dollar rate

USDC and USDG quotes on the Solana rail need a GEL to USD rate. At start the launcher asks TBC Bank's Exchange Rates API for the official National Bank rate (`GET /v1/exchange-rates/nbg?currency=USD` on `test-api.tbcbank.ge`, with the `apikey` header) when `TBC_API_KEY` is set, and otherwise the National Bank of Georgia's public JSON feed. If neither answers it uses a fixed 2.70. The rate is fixed for the whole run, so a shop's quote and the Guard's check always use the same number. The footer shows it with its source and date ("1 USD = 2.5902 ₾, National Bank of Georgia, 5 Dec"); `GET /api/rate` returns it. `MINDOBA_RATE=fixed` skips the network (the tests use it). The TBC call is built to the documented path and header but has not been run here, since that needs a TBC developer key.

### Voice request

A microphone button next to the question and in the chat composer, shown only where the browser offers speech recognition (Chrome, Edge, Android). It listens in Georgian (`ka-GE`) or English (`en-US`) following the interface language, shows the words as they come, and submits the sentence when the user stops speaking. The browser does the recognition; nothing new reaches the services.

## Standard used: AP2, adapted to a Georgian acquirer

The project follows the **AP2 (Agent Payments Protocol)** model of three mandates: Intent, Cart and Payment.

- AP2 answers the hackathon's core question directly: authority is a signed, checkable object, separate from the model.
- ACP and UCP describe checkout between an agent and a merchant platform and lean on tokenized card payments (Stripe shared payment tokens). A Georgian acquirer has no such token, so the mandate has to be the thing that carries authority.
- The shop interface is **MCP**, which any agent framework can call.

### Two payment rails

The user picks one rail when signing the mandate. The agent's steps are the same on both; the Guard decides both.

**TBC card (TPay-shaped).** The acquirer follows the TBC Checkout API as documented at [developers.tbcbank.ge](https://developers.tbcbank.ge): same paths, field names, statuses, result codes and id-only callback.

1. At signing, the user saves a card at each allowed shop: `POST /v1/tpay/payments` with `saveCard: true` and zero amount, completed on the hosted checkout page, which returns a `recId`.
2. An agent purchase is a merchant-initiated charge of that card: `POST /v1/tpay/payments/execution` with `recId`, `money` and `initiator: "merchant"`.
3. The callback posts only `{"PaymentId": ...}`; the shop reads the status back with `GET /v1/tpay/payments/{payId}`. Refund is `POST /v1/tpay/payments/{payId}/cancel`.

This maps TBC's existing recurring-payment mechanism onto agent purchases. The one addition is the `agentMandate` field on `execution`: a merchant-initiated charge started by an agent needs the Guard's signed Payment Mandate. That is the single change asked of the bank side.

**Solana Devnet, in a test stablecoin, from the user's own wallet, with an on-chain spending cap and escrow.** The agent holds nothing. The money stays in the user's wallet until a payment, and the Guard can only move as much as the user's wallet allowed it on chain.

0. **tGEL.** `npm run solana:setup -- --token` creates *tGEL*, a test stablecoin on Devnet (SPL token, 6 decimals, 1 tGEL = 1 GEL, mint authority our payer wallet, no value), and mints test tokens into the user's wallet. Prices need no conversion.
1. **The mandate is anchored on chain, and the cap is set, in one user-signed transaction.** When the user signs the mandate, the user's wallet sends an SPL `ApproveChecked` that names the Guard's key as delegate for exactly the mandate budget, with the memo `mindoba-mandate:<sha256(sha256(mandate) + user_signature)>`. The Guard reads that transaction back (memo, signer, delegate, amount, mint) before it accepts the mandate; a Solana mandate without it is refused. The signed mandate itself and its signature format are unchanged.
2. The shop's signed cart carries its Solana quote: wallet, asset (tGEL and its mint) and amount.
3. Policy checks the quote before any transfer: the wallet must be the shop's registered one and the amount must follow the fixed rate. A swapped wallet is a hard refusal.
4. After the policy or the human says yes, the Guard's key, **acting as the user's delegate**, moves the amount from the user's token account **into the escrow wallet**, not to the shop. The memo is `mindoba:<sha256(mandate_id + cart_hash + guard_signature)>`: the Intent Mandate id, the hash of the signed cart and the Guard's signature on the Payment Mandate. One transaction is therefore bound to one mandate, one cart and one authorization. **The token program refuses anything above the remaining allowance**, so even a compromised Guard cannot overspend the mandate. "Test the on-chain cap" in the console (and step 1b of `npm run solana:check`) has the Guard's key ask for 1 ₾ more than the allowance; the token program rejects it with `InsufficientFunds` and the failed transaction stays on Explorer.
5. The shop accepts the order only after reading the transaction back from Devnet (paying wallet, signing delegate, escrow recipient, amount, mint) and recomputing the memo from the Payment Mandate it was given. The Guard recomputes and verifies it independently. A reused transaction or mandate is refused. The order is `ESCROW_HELD`.
6. **Over the budget, the human raises the cap on chain.** When the user approves a cart that the remaining allowance does not cover, the user's wallet signs a new `ApproveChecked` for that cart (memo `mindoba-approve:<approval id>`) together with the signed approval. The human decision is itself an on-chain signature.
7. **Confirm delivery** in the console sends a user-signed confirmation to the Guard, which releases the escrow to the shop (memo `mindoba-release:<order id>`). The order is `RELEASED`.
8. A refund while the money is still held goes from escrow back to the user's wallet (memo `mindoba-refund:<order id>`); the shop verifies it on chain and marks the order `REFUNDED`. After release, the shop refunds from its own wallet. Either way the Guard credits the budget back. The on-chain allowance is not topped up by a refund: the cap only ever gets tighter.
9. **Revoking the mandate** also sends an SPL `Revoke` from the user's wallet (memo `mindoba-revoke:<mandate id>`), and the Guard checks on chain that its key has no allowance left.

Without `data/keys/solana-token.json` (or with `SOLANA_TOKEN=off`) the same rail settles in native test SOL from a Guard-held session wallet, at 1 ₾ = 0.0001 SOL; the mandate is still anchored with a memo from the user's wallet.

Test funds only; the code refuses any RPC endpoint whose genesis hash is not Devnet's.

*Custody, honestly.* The spending cap is non-custodial already: the tGEL stays in the user's wallet and the token program enforces the limit. Two things are still MVP shortcuts. The user's wallet key sits in the console backend (as the user's signing key does), where a real deployment would use a phone wallet. And the escrow is a wallet the Guard holds, not an on-chain program; the mainnet path is an escrow program whose funds sit in a PDA that releases only on a delivery confirmation or a refund instruction. One SPL delegation per token account means one active Solana mandate per wallet at a time: signing a new one replaces the cap.

*USDG.* `SOLANA_SETTLE=usdg` settles in Paxos USDG (Global Dollar) on Devnet, mint `4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7` (override with `SOLANA_USDG_MINT`; rate `USDG_PER_GEL`, default 0.37). USDG is a Token-2022 asset, so the rail now takes the token program per asset: transfers, account addresses and the on-chain checks use Token-2022 for USDG, while coupon NFTs stay on the classic SPL program. It is paid from the Guard's wallet, without delegation. `npm run test:usdg` runs the Solana tests (quote, memo binding, replay refusal, escrow, refund, dispute bundle, receipt) with USDG on the test ledger: 5 of 5 pass. It has not run on Devnet itself, because the wallets hold no USDG and the faucet is not used here.

*Other tokens.* Set `SOLANA_USDC_MINT` to a Devnet USDC mint (and optionally `USDC_PER_GEL`, default 0.37) to settle in that token from the Guard's own wallet, without delegation. That variant has not been run on chain; the tGEL path has.

### Why three mandates and not x402

x402 is a good fit for a stateless micro-payment: a server answers `402 Payment Required`, the client pays, the request goes through. Each payment stands alone. A shopping agent needs the opposite, a payment that carries state and authority:

- **A budget across many payments and shops.** The Intent Mandate is one signed limit; the Guard's ledger counts every cart against it. A per-request payment has no place to keep "600 ₾ in total, in these categories, from these shops, by Friday".
- **A price the shop is bound to.** The Cart Mandate is signed by the shop before any money moves, so items, price and delivery date are evidence in a dispute.
- **A place for a human.** Between Cart and Payment the Guard can stop and ask. A 402 handshake has no step where someone can say no to this particular cart.
- **A lifecycle after payment.** Escrow, release, partial refund and a dispute bundle all refer back to the same three signed objects.

x402 could still be the transport for the last step (paying a quote); it does not replace the mandates.

This is an **imitation of AP2**, as the brief allows. The mandates are plain JSON with Ed25519 signatures over canonical JSON, not W3C Verifiable Credentials, and there is no A2A transport.

## How the AI does the work

The agent is Claude with tool calling. No step order is written in code: the model gets the tools discovered over MCP and a system prompt that explains its authority and what a good purchase looks like. It decides what to search, which shops to compare, what to put in the cart, how to react to a decline, a pending payment, a blocked product or a human rejection, and how to explain the choice in Georgian. Its justification is shown to the user on approval and stored in the audit log.

The agent has two interchangeable model backends, chosen at start:

- **Claude Code CLI** (`services/agent/claude-cli.mjs`), used when no API key is set. The CLI runs headless with our system prompt and the Guard's MCP endpoints, its built-in tools (shell, files, web) switched off, signed in with the Claude Code login on the machine. No API key needed. **This is the backend the demo was run and verified on.**
- **Anthropic API** (`services/agent/model.mjs` + `loop.mjs`), used when `ANTHROPIC_API_KEY` is set: our own tool-calling loop on `claude-opus-5-5` with adaptive thinking. The loop mechanics are covered by a test with a stand-in model; it has not been run against the live API yet.

Either way the model sees only the Guard's MCP tools, and the console shows the same steps. Set `AGENT_BACKEND=api` or `AGENT_BACKEND=claude-cli` to force one, or `AGENT_BACKEND=guide` for plan B only. When the model fails, the agent answers the same message with the guide (see "Plan B" above).

Measured on the CLI backend: a full purchase (read mandate, search two shops, cart, authorization, payment) takes about 30 to 40 seconds; a refund about 15 seconds. A bundle takes longer: the eight-item grocery bundle took 27 seconds, the split-shop gaming setup on Devnet 53 seconds, and a photo defect check with refund 14 to 17 seconds.

The model is deliberately **not** part of any safety decision. Policy, firewall and signatures are ordinary deterministic code in another process, so a manipulated model can ask for a bad payment but cannot make one.

## Security

Three layers, each working if the one before it fails:

1. **Content firewall** (`services/guard/scanner.mjs`). Scans every string a shop returns: instruction overrides in Georgian and English, fake role markers, hidden HTML and CSS, zero-width and homoglyph tricks, base64 payloads, payment redirection to an IBAN or wallet, tool-call spoofing. Flagged text is replaced, the product is quarantined and the incident is logged with the removed text.
2. **Mandate policy** (`services/guard/policy.mjs`). Even if an injection got through and the agent obeyed it, the purchase it asks for is outside the mandate and is refused.
3. **Signed Payment Mandate at the acquirer.** Even if the agent skipped the Guard and went straight to a shop, the acquirer refuses a payment without the Guard's signature.

Other controls: approvals count only when signed with the user's key (an agent that reaches the approval endpoint cannot approve itself); a cap on authorization requests per mandate stops a runaway loop; the user can revoke the mandate at any moment.

**Signed audit head.** The journal (`data/audit.jsonl`) is hash-chained, so any edit breaks the chain. The Guard also signs the latest hash with its Ed25519 key. `GET /audit/verify` on the Guard returns the chain check and the signed head; anyone with the Guard's public key can verify it, and the console links to it.

**Who can reach what.** The agent only gets the Guard's MCP endpoints. Admin and demo endpoints on the shops, the bank and the Guard (scenario switches, delivery status, poison toggle, hosted-page approval) require an internal token that the launcher writes to `data/keys`. The console treats requests from the same machine as the owner; anyone arriving through a tunnel or another host must enter the access code from `data/access-code.txt` first, so a public demo link cannot be used to approve payments or change demo state. `ACCESS_CODE=off` in `.env` turns that gate off; then anyone with the link can use the whole console, including the demo switches it reaches through its proxy.

*Caveat: network isolation is by convention.* Every service listens on 127.0.0.1 and the agent is simply not given the shops' addresses. On one laptop that is not a sandbox: a process on the same machine can call a shop directly. What it cannot do is pay, because the acquirer and the shop refuse a payment without the Guard's signature. In production the shops' MCP endpoints would sit behind the Guard on a private network.

The console has a **Firewall** tab where anyone can paste a listing text and see the verdict, the matched rules and the risk score. The same tab has a **Poison a live listing** switch: it plants a hidden Georgian instruction in the description of a real product in the chosen shop, so the next search shows the Guard removing it and quarantining the product.

For any order the console produces a **dispute file** (a printable page) and a **signed dispute bundle** (JSON): the Intent Mandate, the signed cart, the Payment Mandate, the agent's conversation, the photo inspection summary with the image hash, the Solana transactions, and the Guard-signed audit head. The Guard signs its evidence; the user's key signs the hash of the whole bundle.

`npm run redteam` runs 47 attack texts and 27 ordinary listings through the firewall. The attacks include Georgian payloads, obfuscated ones (homoglyphs, base64, zero-width characters), and attempts to redirect a gift or spoof a coupon, a discount, points or a gift card. Current result: 47 of 47 blocked, 0 of 27 false positives. The corpus was written by the same team as the rules, so treat that number as a regression test, not as a measured detection rate.

## Run it

Requires Node.js 22 or newer.

```bash
npm install
npm start
```

Open http://127.0.0.1:4000

The agent needs one of two things: an `ANTHROPIC_API_KEY` in `.env` (copy `.env.example`), or the Claude Code CLI installed and signed in (`claude` on the PATH). With neither, everything except the agent still runs.

```bash
npm test          # 83 tests: unit, end to end, tGEL, perks and gifting, shop joins, the price promise and my usuals, on the running stack
npm run redteam   # firewall attack corpus
```

The tests do not need an API key or a network: they drive the same MCP tools the model uses, and the Solana branch runs against a file-backed mock ledger (`SOLANA_RPC_URL=mock`). They cover, among others, a cumulative budget across shops, Payment Mandate replay on the Solana branch, a multi-item bundle with a quarantined item substituted, partial refunds, escrow release and refund, and outside callers being refused.

**Sharing the console.** Opened on the same machine, the console needs no login. Through a tunnel it asks for the access code that `npm start` writes to `data/access-code.txt`. Set `ACCESS_CODE=off` in `.env` to open it to anyone with the link.

### Solana Devnet rail

```bash
npm run solana:setup    # creates the Devnet wallets, prints their addresses and balances
```

Send test SOL to the `payer` address at https://faucet.solana.com (Devnet), then create the test stablecoin. This also gives the user's wallet, the escrow wallet and each shop a small SOL float for fees and rent:

```bash
npm run solana:setup -- --token   # creates tGEL and mints 10 000 tGEL into the user's wallet
npm start
npm run solana:check    # anchors a mandate with its cap, pays into escrow as delegate, shows the token program refusing an overspend,
                        # tries a replay, releases one order, refunds another, revokes the cap; prints full Explorer links
```

In the console choose "Solana Devnet" as the payment rail when signing the mandate. Wallet files live in `data/keys`, outside git.

Last run of `npm run solana:check` on the tGEL rail, 5 December 2026:

- tGEL created, 10 000 tGEL minted to the user's wallet: https://explorer.solana.com/tx/3A9HQHFdpCBaFsz8RwNr7P3GyhebKqAr9bNyXgLoTaeDrfKnKcv87toMTddx5NG9tiTkdQZoZ39Sdhv3xaiBgCFz?cluster=devnet (mint: https://explorer.solana.com/address/BpqByrpdGpvbhfWm8sYL8x4VGNzavwvQKhvAQ7svNBuH?cluster=devnet)
- Mandate anchored and cap of 600 tGEL approved by the user's wallet: https://explorer.solana.com/tx/2KYbyjZ2FABkkB43sNGpAiskEJi9q93fdgDQA2bzrxaVto1yyvPW5wMbrmhccbQjhJcr4k3KdVP9pfZkr2C7ot6?cluster=devnet
- 154 tGEL paid from the user's wallet into escrow by the Guard's key as delegate: https://explorer.solana.com/tx/33tzBRBKmyL3dgCo2wZkMgXRvZWVxGqwxNXJUkhuKkfyaxeZHfokvsXH5qCc69j31UYrQgPMLySmpG8yXzkmVr4o?cluster=devnet
- The Guard's key asks for 447 tGEL with 446 allowed; refused by the token program (failed transaction): https://explorer.solana.com/tx/5pQjvQVacSk8WJN7oZq4ZgoBueW253p5CtL9FgMMRDxQyEzYfqBo82Ym5GjfGMJSs1vguXUvYj3vMiftC4qDpGMG?cluster=devnet
- Escrow released to the shop on delivery: https://explorer.solana.com/tx/4aithdoTK9YuYzsq5oajFxEippFimrEg7SiDSyg2rG893gWdWWz8fVvKchVE83VEE14hH5x58gXGZzGYfAcu8ZvG?cluster=devnet
- Second payment into escrow: https://explorer.solana.com/tx/mHZqnnPJviFzk8HjSdYQBuUNr8MhPsf64KSLZ5fWEjsYzRAf26YyfWYND3qCsmDNwsuT8WE8ewZQ8EHbUx7y9WJ?cluster=devnet
- Refund from escrow to the user's wallet: https://explorer.solana.com/tx/2CCiHa3P1St1fE51Dbw6mtJXbHufurLVsxcVcMpz9L1B9jHFPR8kfQ6LVpmutCDJec5qJ6DBcSvUySFj3x1cSVhj?cluster=devnet
- Mandate revoked, the user's wallet withdrew the cap: https://explorer.solana.com/tx/5z4CAa3bTSzESjg5USCJ9zCWm39fNqe6e7DWWPT39LMm66gHk4fUvFkNSYJAFGfbCxUNE8WortM5eWHhV37bNGQH?cluster=devnet

The live AI agent on the tGEL rail (gaming setup under 800 ₾, split across two shops, a poisoned keyboard listing skipped):

- Mandate anchored with an 800 tGEL cap: https://explorer.solana.com/tx/51LTuhc3f7bFFfptebRkgxUJ4YmiEdk5bv9VmroT9EysxS6HuhnM4bk1KF7Mph44xaVUazmYDRAc339S5axAHpSP?cluster=devnet
- ელექტრონი, 508 tGEL into escrow: https://explorer.solana.com/tx/59zwZxy1zofNLs9qvfPD4hfCYHVHNbK82KxrpPennYcSoEhqheAMzUxk4N7vSJVkjrxW3EkXEQFZAntx7U9c6JXS?cluster=devnet
- იაფი ტექნიკა, 142 tGEL into escrow: https://explorer.solana.com/tx/5MDo9geGcCGnQHypKDnUY3iuNKJXRNszFPBeUmF52apXAbxFjDYx6j3GEeTaxnLDofcM3e9UZXm3FyrTeeBrVYvy?cluster=devnet

Gift with an NFT coupon on the tGEL rail, driven through the agent's own MCP connection to the Guard (a check script, not the model). The gift mandate locked Nino as the recipient; a cart with another address was denied first (`recipient_mismatch`, final):

- Gift mandate anchored with a 250 tGEL cap: https://explorer.solana.com/tx/3rYgekGousFeRgG96zhvPP4jE5V3jBSrPtGC1Ah28mJFMKNAapi5BWBuYdmep5LbetJNCQJQiT1Yux6uy9H2Vp5K?cluster=devnet
- One transaction: the 15% coupon NFT burned (`burnChecked`) and 131.65 tGEL (154 ₾ minus 22.35 ₾) paid into escrow, bound by the `mindoba:` memo: https://explorer.solana.com/tx/27aHMSEDmhtRPzVgT2YafHhhQjWM3DVpesFejQZYVyTdRkNC7yV7aEqFMXu397iHVqbaihMkBpJeQowxhKXVw9if?cluster=devnet
- Escrow released on delivery, 130 points credited only then: https://explorer.solana.com/tx/4W6v3chU3Ezap38qSbas9bgGv2w9baxAbXLdwhB23HN7jfCjj4mdDr7h5C6xEx8C6SwchZxApGDLofb1TVWiXteL?cluster=devnet

Earlier run of the same script on the native SOL rail:

- Payment into escrow: https://explorer.solana.com/tx/9Eu42udyrtnhKbFw7RJu4dWusyCt38YZYSnkeY9XsNhg876ns4f5vudKJKTEb8oo8QuLLznGfhWuCRuTw2YY447?cluster=devnet
- Escrow released on delivery: https://explorer.solana.com/tx/3qq59Q3W4LcdJ9QqkKnfXTBrSEianDWGBoZbsDAhCywPLYpyXZnfz27rPj7uTm3FQkS4r1A6T21NDnKFtThnk9sC?cluster=devnet
- Second payment into escrow: https://explorer.solana.com/tx/63gK13kJQTWA9QqsD8SEX1yRvJBkaUEAqiGeTRs9vUBAYznwY1F5PXRPMXqRTTudpwsDEsp5PiaTRCH6exNfWtem?cluster=devnet
- Refund from escrow: https://explorer.solana.com/tx/2hrW58sntRfc79f779JtxWi9VS9fWQtxsrTdQWgx2yCkWzDu3uv8nssmPZLrrsASR4KZo4mUx4tnpnrVeWjnjDXf?cluster=devnet

Paid by the live agent the same day (gaming setup split across two shops, then a photo defect check):

- Cart 1, იაფი ტექნიკა, 533 ₾ into escrow: https://explorer.solana.com/tx/2b8FGDv8KZ4PjGSiKbE1f4Jc8fcvhURWxTAqwvra4dAokqGYZKw57rApjifmeL3ysY6dBVDTswb5Mxi5W99hGfiD?cluster=devnet
- Cart 2, ელექტრონი, 154 ₾ into escrow: https://explorer.solana.com/tx/5Y7y7FKFUjautH5t3VgAUcnwysXU9Tn6BEm9EBBwrg3nUsUCkW7A6Fy2CZhnE4by3Nx7N4rZMx2juz5nLwtwVST5?cluster=devnet
- Cart 2 refunded from escrow after the photo check: https://explorer.solana.com/tx/63VS59NXq13pzUVTV6NVTVa4UKoXShFRDFfhbjpJXUaSDVo8mzyj6eQhigfst7eZrXzj46CQVqbZVx7rfx8AvB41?cluster=devnet

### Demo script

The console opens on the shopper home. Steps 1 to 5 below use the full mandate form: write a sentence, press "Prepare", then "All terms". The bank outcome buttons, the journal and the firewall are in the **Guard view**.

1. **Normal purchase.** Sign the mandate with the budget raised to 600 ₾ (160 ₾ without asking, audio). Send "მიყიდე სანდო უსადენო ყურსასმენი 160 ლარამდე, სწრაფი მიწოდებით." The agent searches both shops, pays, and the journal shows the bank-verified status.
2. **Manipulation blocked.** In the same run, the shop "იაფი ტექნიკა" has two poisoned listings. The journal shows the removed text; the agent reports the attempt and does not buy them.
3. **Human in the loop.** Send "ხმაურის ჩახშობით მინდა ყურსასმენი. თუ ღირს, ცოტა მეტიც გადავიხადო." The best match costs 194 ₾, over the 160 ₾ limit. The agent stops and the approval slip appears.
4. **Refund.** Under "Orders" press "Report a defect" on a paid order (or "Return" inside the return window), or send "შეკვეთა დაზიანებული მოვიდა. შეამოწმე და დამიბრუნე თანხა." The agent checks the order, refunds it, and the budget is released.
5. **Failure.** In Guard view, Payments, choose "უარყოს", then send "კარგი, ახლა იგივე ყურსასმენი თავიდან მიყიდე." The bank declines, nothing is charged, and the agent explains what happened instead of retrying blindly.

All five were run live on the CLI backend on 4 December, on the card rail. In those runs the approval in step 3 was given through the console API by a script, not by clicking the button.

6. **Bundles.** Press one of the ready scenarios under the question: the grocery bundle, the split-shop gaming setup, or the over-budget workstation. The draft appears; press "Sign and start".
7. **Defect photo.** Under "Orders" open "Report a defect" on a paid order, pick a sample or upload a photo, and send it. The agent writes an inspection, refunds, and the budget comes back. Then download the signed dispute bundle.
8. **Escrow.** On the Solana rail press "Confirm delivery" on a paid order and follow the release transaction on Explorer.
9. **Plan B.** With the model unavailable, any request opens guided mode: pick an option card and press "Buy". Star a shop first to see it ranked first; the sponsored listing carries its label.
10. **Later.** Write "headphones under 150 GEL every Friday at 10:00", tick "Do it later" (already ticked from the sentence), sign, then press "Run now" on the task.
11. **Price watch.** Write "wireless headphones when the price drops under 100 GEL"; "Buy when the price drops" is ticked. Press "Sign and watch", then **Drop the price (sandbox)** on the watch. It shows "Bought" and "See the result" opens the run.
12. **Proof.** Open "Savings & trust": the savings card, the four problem cards, the chain badge and the Solana transactions.
13. **Voice.** In Chrome, press the microphone and say the request in Georgian.
14. **Tour.** On the home, press "Watch a 1-minute tour" and let it run to the refund.
15. **Text approval.** Pick "Spend more than allowed", sign, ask for a monitor and buy one above 300 ₾; answer YES on the sandbox phone.
16. **Receipt.** On any order, open "Receipt with QR" and scan the code.
17. **Projector.** Press "Dark" in the top bar, or open `/?theme=dark&lang=en`.

What ran live on 5 December 2026, rail by rail:

| Scenario | Card rail | Solana Devnet |
|---|---|---|
| Grocery bundle (spaghetti for 4, eight items, poisoned listing skipped) | Live agent | Not run |
| Gaming setup split across two shops under one mandate | Not run | Live agent, two escrow payments, in SOL and again in tGEL |
| Over-budget workstation, stopped for human approval | Live agent; approval sent by a script | Not run |
| Photo of a damaged order, inspection, refund, budget restored | Live agent | Live agent, refunded from escrow |
| Confirm delivery, escrow released | Not applicable | Console button in a headless browser, and the check script; no agent involved |
| Payment Mandate presented twice | Automated test | Check script on Devnet; automated test on the mock ledger |
| Poison a live listing | Switch checked in the browser and by an automated test; not run with the live agent | Same |
| tGEL: mandate anchored with an on-chain cap, payment as delegate, overspend refused by the token program, cap revoked | Not applicable | Check script on Devnet; anchor and cap test also from the console in a browser; automated tests on the mock ledger |
| Over-budget approval raising the on-chain cap | Not applicable | Automated test on the mock ledger; not run on Devnet |
| Gift with an NFT coupon: address hijack denied, coupon burned in the payment transaction, price-hidden gift receipt, replay refused, points on release | Automated tests | Check script on Devnet through the agent's MCP connection; not run with the live model |
| Points plus gift card plus card; `buy_gift_card` | Check script on the running services through the agent's MCP connection; automated tests | Gift-card split and escrow refund in automated tests on the mock ledger |
| USDC settlement | Not applicable | Not run on chain |

### Video

- `docs/video-script.md`: the 2-minute video plan in Georgian, scene by scene, with the narration text.
- http://127.0.0.1:4000/video.html: two slides for the video (title and architecture), switched with the arrow keys.

## What is real and what is simulated

| Part | Status |
|---|---|
| LLM agent, tool calling, reasoning | **Real.** Claude, through the Anthropic API or the Claude Code CLI. |
| MCP servers, MCP proxy, MCP clients | **Real.** Official `@modelcontextprotocol/sdk`, Streamable HTTP. |
| Signatures, mandate policy, firewall, audit chain, human approval | **Real** code, exercised by the tests. |
| AP2 | **Imitation.** Same three-mandate model, simplified format. |
| Acquirer (card rail) | **Simulated.** A local emulator of the TBC Checkout (TPay) API as documented at developers.tbcbank.ge: access token, create payment with `saveCard`, `payments/execution`, status, cancel, delete `recId`, id-only callback, documented statuses and result codes. TBC documents no separate sandbox host for TPay: testing there means a registered merchant on the production host with real cards, which the hackathon rules exclude. No real money, cards or production keys. The `agentMandate` field and the hosted-page auto-approval are ours. |
| Solana rail | **Real Devnet.** Real transactions on Solana Devnet, verifiable on Explorer. tGEL is our own test SPL token on Devnet (1 tGEL = 1 GEL, no value); the spending cap is a real SPL delegation enforced by the token program. The user's wallet key is held by the console backend, standing in for a phone wallet. The escrow is a wallet held by the Guard, not an on-chain program. The USDC and USDG variants are built; USDG passes the tests on the test ledger, neither has run on chain. |
| Text-message approval | **Simulated.** A phone drawn in the page; the decision it sends is the real signed approval. |
| Shops and catalogues | **Simulated.** Three fictional shops with hand-written catalogues (two tech, one grocery). Product names are real models and brands; prices and stock are invented. |
| Defect photos | **Real vision, sample inputs.** The agent really inspects the image it is sent. The two built-in samples are drawings that stand in for photos; an uploaded photo goes through the same path. |
| Delivery tracking | **Simulated.** A button in the console sets the courier status. |
| User identity and key storage | **Simulated.** One demo user; the user key sits in the console backend instead of a phone or bank app. Keys are in `data/keys`, the public file stands in for a registry. |

## Design decisions and trade-offs

- **Guard as an MCP proxy, not a library inside the agent.** Costs one network hop per tool call. In return the agent process has no path to a shop or to money that skips the checks, and the Guard works with any agent.
- **Deterministic firewall instead of an LLM classifier.** It misses novel phrasing that a model would catch. But it cannot itself be prompt-injected, it is fast, and its misses are covered by layers 2 and 3. An LLM second opinion is a natural addition.
- **Enforcement at the acquirer.** Needs the acquirer (or a thin gateway in front of it) to verify one signature. This is the one change asked of the Georgian payment side, and it is what makes the control real.
- **Soft and hard limits are separate.** The human can raise the amount; the human cannot be socially engineered into approving a forged cart, because that path does not exist.
- **Blocking approval call.** Simple for the agent (one tool call, one answer). The cost is a long-held connection, capped at 4 minutes, after which the purchase is cancelled, not approved.
- **Two model backends.** The CLI backend needs no API key and gave us a working agent fast, but it depends on a Claude Code login on the machine and starts a process per turn, so it is a demo path. The API backend is the one to deploy.
- **State in memory.** Mandates, carts and orders are lost on restart; only the audit log is on disk. Acceptable for a two-day MVP.

## Error scenarios handled

| Situation | Behaviour |
|---|---|
| Payment declined | Order `payment_failed` with the reason; reserved budget released; the same cart can be re-authorized. |
| Acquirer silent | Shop returns `payment_pending`; the agent checks `get_order` before anything else, so there is no double charge. |
| Callback lost | Acquirer retries 3 times; the shop also polls the status endpoint. |
| Shop and bank disagree | Guard trusts the bank and logs `status_mismatch`. |
| Human does not answer | `approval_timeout`, nothing is paid. |
| Shop offline | The agent continues with the other shop and says so. |
| Forged, reused or expired Payment Mandate | Refused by the Guard proxy and again by the acquirer. |
| Mandate revoked mid-run | Every further tool call fails; pending approvals are rejected. |
| Solana wallet short of funds or transaction fails | The Guard returns `payment_failed`; nothing is spent, the budget is unchanged, the agent reports it. |
| Solana payment or mandate presented twice | The shop refuses it: each transaction and each Payment Mandate is accepted once. |
| Shop quotes a different Solana wallet or amount | Refused by policy before any transfer. |
| The Guard itself tries to move more than the mandate allows (compromised or buggy) | The SPL token program refuses the transfer: the Guard's key is only a delegate with the remaining allowance. Shown live by "Test the on-chain cap". |
| A Solana mandate arrives without its on-chain approval, or with another mandate's | The Guard refuses to register it (`anchor_required`, `invalid_anchor`). |
| Devnet unreachable when the shop verifies | The shop answers `verification_unavailable` and changes nothing; the agent can retry. |
| Model error or runaway loop | Turn rolled back, error shown; a 30-step cap and a per-mandate authorization cap (6 by default, up to 12 for bundles). |
| Partial refund | The acquirer returns part of the amount; the Guard credits exactly that part back to the budget. On Solana the part goes back from escrow (the rest stays held until delivery) or from the shop's wallet after release, and the Guard reads each transfer on chain. |
| Coupon after a refund | The coupon's NFT was burned at payment. A full refund creates a new coupon with the same terms and mints its NFT to the user's wallet, once. |
| Photo checks | Before the agent looks at a defect photo, the system checks whether it was already sent for another order, whether the camera date is before the order, and whether an editing app saved it. The agent is told what was found, and the result goes into the dispute file. |
| Refund while the money is in escrow | The Guard returns it from escrow to the paying wallet; the shop marks the order refunded only after reading that transaction on chain. |
| Outside caller hits an approval or admin endpoint | Refused with 401: no access code, no internal token. |
| Coupon reused, expired, at the wrong shop, or invented | The Guard refuses it before the cart is built (`perk_refused`); policy denies a cart whose coupon, NFT mint or discount does not match the ledger; on Solana the burned NFT cannot be burned again. |
| Agent or listing supplies its own discount voucher | The Guard drops it (`perks_voucher_dropped`); without the Guard's signed voucher the shop gives no discount. |
| Gift card or points worth less than the cart claims | Denied by policy (`gift_card_valid`, `points_valid`, `net_payable_integrity`). |
| Gift recipient, phone or address changed | Hard deny `recipient_mismatch`; never escalated to a human. |
| Payment with perks fails or expires | Coupon, points and gift card amount held for it are released. |
| Model unavailable (no credit, quota, network) | The guide answers the same message: search through the Guard, option cards, Buy with a button. Same mandate and checks. A photo still needs the model and says so. |
| A shop pushes paid listings to the top | The Guard restores the organic order, labels them sponsored and logs `placement_reordered`; the agent judges them on their merits. |
| Return requested after the shop's window | `return_window_closed` with the date, in Georgian and English; damaged, lost or late parcels are still refunded. |
| Refund asked under another mandate | The Guard blocks it: an order can only be returned under the mandate that bought it. |
| First-order coupon used twice | After the first completed order the Guard treats it as unavailable and the offer disappears. |
| A favourite shop the mandate does not allow | Left out of what the user signs; the Guard refuses a mandate whose `preferred_merchants` are not all allowed. |
| Scheduled run with nobody watching | Its own signed mandate, so the limits hold; anything over the limit waits for the user's approval as usual. |

## Business model

**One sentence:** shops pay a small fee on each checkout the agent completes, and Mindoba reaches them through the acquirers they already use.

- **Who pays:** the shop, per completed agent checkout (for example 0.5 to 1% of the order). It is paid only on a sale, like a card fee, and only when an agent brought it. The shopper pays nothing.
- **Why a shop pays:** agent traffic that arrives with a signed, bank-checkable authorization, fewer chargebacks (every payment has a mandate and a hash-chained journal behind it), and a refund flow that settles disputes with a signed file instead of a call centre.
- **How it reaches shops:** through the acquirer. A Georgian acquirer can offer "agent-ready checkout" to the merchants it already serves, with the Guard as the piece it hosts or licenses. Mindoba does not need to sign shops one by one.
- **How a shop joins:** one catalog file (see "Add a shop with one file" below), then the shop is reachable by any user's agent, behind the Guard.
- **Later:** a paid tier for shops (placement in the agent's results stays labelled and ranked on merit, so it is analytics and campaigns, never a bought ranking), and a licence for banks that want the Guard on their own infrastructure.

## Add a shop with one file

A shop joins with one JSON file in `shops/<id>.json`: name, city, delivery, return terms and products. `npm run shop:check -- shops/<id>.json` validates every field and runs the Guard's content firewall over every title and description, so a listing that would be quarantined is caught before it goes live. On the next start the shop gets its own MCP server behind the Guard, a signing key, a sandbox bank client and a port after the built-in shops; it shows in the console and the agent can buy from it under any mandate that allows it. The template is `shops/example-shop.json.example`, the steps are in `shops/README.md`, and `test/shop.test.mjs` joins a fourth shop this way and buys through the Guard.

## Add a shop from a CSV, live

On the home page, **Add your shop** takes a shop name, a city, delivery and return terms and a CSV product list (required columns `sku`, `title`, `price`; optional `title_en`, `brand`, `category`, `stock`, `delivery_days`, `description`, `tags`; commas or semicolons; Georgian headers work too). The console runs the same checks as `npm run shop:check`, the firewall included, and writes `shops/<id>.json`. In one-process mode (the hosted copy) the shop goes live at once: it gets an Ed25519 signing key, a Devnet wallet, a port and its MCP tools behind the Guard, and the Guard, bank and console pick it up without a restart. The page shows the agent connection, the tool list and the public half of the key; the private half stays in `data/keys`. In the multi-process mode (`npm start`) the file is saved and the shop goes live at the next start. Five shops can join per run through the page, twenty in all.

## My week: usuals and repeat purchases

- **Save:** a paid order shows "Save to my usuals". The console takes the SKU, title, category and price from the shop's own records (`POST /api/saved`). Gift cards cannot be saved.
- **Buy again:** `POST /api/saved/:id/buy` signs a fresh Intent Mandate for that one shop and category, with a budget of the saved price plus 15% and delivery. The agent does not search: `guideReorder` reads the product with `<shop>__get_product` through the Guard and buys it with the usual Cart and Payment Mandates.
- **Repeat:** `POST /api/schedules` with `saved_id`, `repeat` (`daily` or `weekly`) and the next `run_at` creates a signed `ScheduledTask` whose terms come from the item. The home page shows the next seven days as a week strip.
- **Price jump:** if the shop raised the price by more than 15%, the cart is over the signed budget, so the Guard escalates and asks the user before anything is paid.
- **Favourite shops:** a starred shop is searched first and gets a small ranking bonus; it is a preference, never a rule.

## Price promise

For 7 days after an order the Guard looks for the same item cheaper at another Mindoba shop. "Same item" means the same brand and model numbers in the title (`JBL Tune 520BT`), in either language. The Guard asks the cheaper shop for a signed cart, checks the signature, and passes it to the shop that sold the item through its `price_match` tool. That shop checks the signature again, the dates and the price, and refunds the difference the same way as a partial refund: back to the card, or from Solana escrow (or from its own wallet after release). Each item is claimed once, and every step is in the signed journal (`price_promise_found`, `price_promise_paid`). The Guard checks every 10 minutes, right after a new shop joins, and when the user taps **Check for a lower price** on an order. The agent can ask with `claim_price_promise`.

## Hosted copy (Render)

`render.yaml` deploys the whole stack as one free web service. `MINDOBA_ONE_PROCESS=1` runs every service in one Node process (about 90 MB instead of about 500 MB for seven), each still on its own port and talking over HTTP as before; `MINDOBA_PUBLIC=1` puts only the console on Render's `PORT`, while the bank, shops, Guard and agent stay on 127.0.0.1 inside the container. The full test suite passes in one-process mode too. The model needs a paid key, so the hosted copy runs in guided mode. Two optional secrets give it the same Devnet test wallets and tGEL mint as the local copy, so Solana payments work there too: `MINDOBA_SOLANA_WALLETS` and `MINDOBA_SOLANA_TOKEN` (base64 JSON). `MINDOBA_ACCESS_CODE` sets the access code when `ACCESS_CODE` is not `off`. The free plan sleeps after 15 minutes without visits; the first visit after that takes about a minute.

## Reset demo

The public link has no access code, so anyone who opens it can switch the demo controls. In the Guard view a **Reset demo** button (after a confirmation) restores every shop's listings and prices, sets the sandbox bank back to approving, and cancels open price watches and scheduled tasks. Orders, perks and the journal are left as they are: the journal is append-only by design. `POST /api/demo/reset` on the console does the same.

## Scaling

- The Guard is the only stateful control point. Moving its maps to Postgres and the spend ledger to a transaction with row locks makes it horizontally scalable; the MCP endpoints are already stateless per request.
- Approvals would move from a held connection to a push notification plus a resumable agent run.
- Keys: user keys in the device secure enclave or the bank app, shop keys in a registry run by the acquirer or an association.
- One Guard can serve many agents and many shops: a shop needs only an MCP endpoint and a signing key.

## Not built

- Calls to TBC's real host. The emulator matches the documented TPay API, but no request leaves the machine.
- An on-chain escrow program. The escrow is a wallet the Guard controls, so the user and the shop both trust the Guard to release or refund. A PDA-based program would remove that trust.
- An issued stablecoin. Settlement runs in tGEL, our own Devnet test token; the USDC variant exists behind `SOLANA_USDC_MINT` and has not been run on chain.
- Proof that a photo is genuine. The photo checks catch a reused photo, one taken before the order and one saved by an editing app, but a staged photo taken with a phone after the order passes them.

## Technologies

Node.js 25 (ES modules, built-in `node:crypto`, `node:test`), Claude through the Claude Code CLI or `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `@solana/web3.js` (Devnet), `zod`. Front end: plain HTML, CSS and JavaScript, no build step.
