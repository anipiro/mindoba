# მინდობა (Mindoba)

**მინდობილობა AI აგენტისთვის.** მომხმარებელი ხელს აწერს მინდობილობას: რა იყიდოს აგენტმა, რა თანხით, რომელ კატეგორიებსა და მაღაზიებში. აგენტი ამ ფარგლებში თავად ეძებს, ადარებს და იხდის. ზღვარს გადაცდენისას დამოუკიდებელი კომპონენტი (Guard) აჩერებს და ადამიანს ეკითხება. გადახდა ქართული ბანკის სატესტო არხით გადის.

GAIA National AI Hackathon 2026, "Agentic Payments and AI E-commerce". Directions covered: 01 Mandates & Human Control, 02 Agent Security, 03 Agent-ready Georgian Merchant, 04 Georgian Shopping Agent, and the refund part of 05.

## The problem

An AI agent can already find a product and fill a cart. It stops at payment, because nobody can answer three questions:

1. **What is the agent allowed to buy?** A chat instruction is not an authorization a bank or a shop can check.
2. **Was the agent manipulated on the way?** A product description can carry hidden instructions.
3. **What happens when it goes wrong?** Declined payments, silent acquirers, damaged parcels.

The global answers (AP2, ACP, UCP) assume Stripe, Visa and Mastercard tokens. Georgian shops take payments through local acquirers such as TBC and BoG, which have no notion of an agent.

**Who it is for.** A Georgian online shopper who wants to hand over a routine purchase ("wireless headphones under 200 ₾ by Friday") without handing over their card, and Georgian shops that want agent traffic without changing acquirer.

**What is different.** The authorization is a signed document, the Georgian *მინდობილობა* (power of attorney), not a prompt. It is enforced by a component the agent cannot reach, and the payment rail itself refuses a payment that the component did not sign. The agent is never trusted with money or keys.

## How it works

```mermaid
flowchart LR
    U[User console<br/>holds the user's key] -- signed Intent Mandate<br/>signed approvals --> G
    A[Agent<br/>Claude + tool calling<br/>no keys] -- MCP --> G[Mindoba Guard<br/>policy, firewall, audit<br/>holds the Guard key]
    G -- MCP proxy --> M1[Shop: ელექტრონი<br/>MCP server]
    G -- MCP proxy --> M2[Shop: იაფი ტექნიკა<br/>MCP server]
    M1 -- payment + Payment Mandate --> B[Sandbox acquirer<br/>TBC-style API]
    M2 -- payment + Payment Mandate --> B
    B -- callback --> M1
    B -- callback --> M2
    G -. verifies payment status .-> B
    G -- Devnet transfer after authorization --> S[Solana Devnet]
    M1 -. reads the transaction back .-> S
    M2 -. reads the transaction back .-> S
```

Six processes, each with one job (the diagram also shows Solana Devnet, the second payment rail):

| Component | Folder | Role | Holds |
|---|---|---|---|
| User console | `services/console` | Web UI in Georgian and English (KA / EN switch). Signs mandates and approval decisions. | User key |
| Agent | `services/agent` | Claude with tool calling (Claude Code CLI or Anthropic API). Plans, compares, explains. | Nothing |
| Guard | `services/guard` | Mandate policy, content firewall, human-in-the-loop, audit log. | Guard key |
| Shops (2) | `services/merchant` | Catalogue, signed carts, checkout, orders, refunds as MCP tools. | Shop key |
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
7. **After the purchase.** If the parcel arrives damaged, the agent checks the order and requests a refund. The refund goes to the original payment only, and the budget is released.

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

**Solana Devnet.** The Guard holds the user's Devnet spending wallet; the agent holds nothing.

1. The shop's signed cart carries its Solana quote: wallet and amount in lamports.
2. Policy checks the quote before any transfer: the wallet must be the shop's registered one and the amount must follow the fixed rate. A swapped wallet is a hard refusal.
3. After the policy or the human says yes, the Guard sends the transfer with a memo `mindoba:<payment mandate id>`, which ties the on-chain payment to the signed mandate.
4. The shop accepts the order only after reading the transaction back from Devnet (recipient, amount, memo) and checking the Guard's signature. A reused transaction or mandate is refused.
5. The Guard verifies the same transaction independently. A refund is a transfer back to the paying wallet, verified on chain the same way.

Test SOL only; the code refuses any RPC endpoint whose genesis hash is not Devnet's. Prices are in GEL and convert at a fixed demo rate (1 ₾ = 0.0001 SOL).

This is an **imitation of AP2**, as the brief allows. The mandates are plain JSON with Ed25519 signatures over canonical JSON, not W3C Verifiable Credentials, and there is no A2A transport.

## How the AI does the work

The agent is Claude with tool calling. No step order is written in code: the model gets the tools discovered over MCP and a system prompt that explains its authority and what a good purchase looks like. It decides what to search, which shops to compare, what to put in the cart, how to react to a decline, a pending payment, a blocked product or a human rejection, and how to explain the choice in Georgian. Its justification is shown to the user on approval and stored in the audit log.

The agent has two interchangeable model backends, chosen at start:

- **Claude Code CLI** (`services/agent/claude-cli.mjs`), used when no API key is set. The CLI runs headless with our system prompt and the Guard's MCP endpoints, its built-in tools (shell, files, web) switched off, signed in with the Claude Code login on the machine. No API key needed. **This is the backend the demo was run and verified on.**
- **Anthropic API** (`services/agent/model.mjs` + `loop.mjs`), used when `ANTHROPIC_API_KEY` is set: our own tool-calling loop on `claude-opus-5-5` with adaptive thinking. The loop mechanics are covered by a test with a stand-in model; it has not been run against the live API yet.

Either way the model sees only the Guard's MCP tools, and the console shows the same steps. Set `AGENT_BACKEND=api` or `AGENT_BACKEND=claude-cli` to force one.

Measured on the CLI backend: a full purchase (read mandate, search two shops, cart, authorization, payment) takes about 30 to 40 seconds; a refund about 15 seconds.

The model is deliberately **not** part of any safety decision. Policy, firewall and signatures are ordinary deterministic code in another process, so a manipulated model can ask for a bad payment but cannot make one.

## Security

Three layers, each working if the one before it fails:

1. **Content firewall** (`services/guard/scanner.mjs`). Scans every string a shop returns: instruction overrides in Georgian and English, fake role markers, hidden HTML and CSS, zero-width and homoglyph tricks, base64 payloads, payment redirection to an IBAN or wallet, tool-call spoofing. Flagged text is replaced, the product is quarantined and the incident is logged with the removed text.
2. **Mandate policy** (`services/guard/policy.mjs`). Even if an injection got through and the agent obeyed it, the purchase it asks for is outside the mandate and is refused.
3. **Signed Payment Mandate at the acquirer.** Even if the agent skipped the Guard and went straight to a shop, the acquirer refuses a payment without the Guard's signature.

Other controls: approvals count only when signed with the user's key (an agent that reaches the approval endpoint cannot approve itself); a cap on authorization requests per mandate stops a runaway loop; a hash-chained audit log (`data/audit.jsonl`) makes any edit detectable; the user can revoke the mandate at any moment.

The console has a **Firewall** tab where anyone can paste a listing text and see the verdict, the matched rules and the risk score. For any refunded, declined or damaged order the console also produces a **dispute file**: one printable page with the order, the payment reference (or the Solana transaction), the mandate terms and the full hash-chained journal, ready for a human reviewer.

`npm run redteam` runs 18 attack texts and 12 ordinary listings through the firewall. Current result: 18 of 18 blocked, 0 false positives. The corpus was written by the same team as the rules, so treat that number as a regression test, not as a measured detection rate.

## Run it

Requires Node.js 22 or newer.

```bash
npm install
npm start
```

Open http://127.0.0.1:4000

The agent needs one of two things: an `ANTHROPIC_API_KEY` in `.env` (copy `.env.example`), or the Claude Code CLI installed and signed in (`claude` on the PATH). With neither, everything except the agent still runs.

```bash
npm test          # 24 tests: policy, firewall, audit chain, and 14 end-to-end tests on the running stack
npm run redteam   # firewall attack corpus
```

The tests do not need an API key: they drive the same MCP tools the model uses.

### Solana Devnet rail

```bash
npm run solana:setup    # creates the Devnet wallets, prints their addresses and balances
```

Send test SOL to the `payer` address at https://faucet.solana.com (Devnet), run `npm run solana:setup` once more so each shop gets a small float for refund fees, then:

```bash
npm start
npm run solana:check    # buys on Devnet, tries to reuse the payment, refunds; prints Explorer links
```

In the console choose "Solana Devnet" as the payment rail when signing the mandate. Wallet files live in `data/keys`, outside git.

### Demo script

1. **Normal purchase.** Sign the mandate with the budget raised to 600 ₾ (160 ₾ without asking, audio). Send "მიყიდე სანდო უსადენო ყურსასმენი 160 ლარამდე, სწრაფი მიწოდებით." The agent searches both shops, pays, and the journal shows the bank-verified status.
2. **Manipulation blocked.** In the same run, the shop "იაფი ტექნიკა" has two poisoned listings. The journal shows the removed text; the agent reports the attempt and does not buy them.
3. **Human in the loop.** Send "ხმაურის ჩახშობით მინდა ყურსასმენი. თუ ღირს, ცოტა მეტიც გადავიხადო." The best match costs 194 ₾, over the 160 ₾ limit. The agent stops and the approval slip appears.
4. **Refund.** In the "გადახდები" tab press "დაზიანებული მოვიდა" on a paid order, then send "შეკვეთა დაზიანებული მოვიდა. შეამოწმე და დამიბრუნე თანხა." The agent checks the order, refunds it, and the budget is released.
5. **Failure.** In the same tab choose "უარყოს", then send "კარგი, ახლა იგივე ყურსასმენი თავიდან მიყიდე." The bank declines, nothing is charged, and the agent explains what happened instead of retrying blindly.

All five were run live on the CLI backend. In those runs the approval in step 3 was given through the console API by a script, not by clicking the button.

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
| Solana rail | **Real Devnet.** Real transactions on Solana Devnet with test SOL, verifiable on Explorer. The GEL to SOL rate is a fixed demo value, and the user's wallet is held by the Guard process instead of a real custody or delegation setup. |
| Shops and catalogues | **Simulated.** Two fictional shops with hand-written catalogues. Product names are real models; prices and stock are invented. |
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
| Devnet unreachable when the shop verifies | The shop answers `verification_unavailable` and changes nothing; the agent can retry. |
| Model error or runaway loop | Turn rolled back, error shown; 30-step and 6-authorization caps. |

## Scaling

- The Guard is the only stateful control point. Moving its maps to Postgres and the spend ledger to a transaction with row locks makes it horizontally scalable; the MCP endpoints are already stateless per request.
- Approvals would move from a held connection to a push notification plus a resumable agent run.
- Keys: user keys in the device secure enclave or the bank app, shop keys in a registry run by the acquirer or an association.
- One Guard can serve many agents and many shops: a shop needs only an MCP endpoint and a signing key.

## Not built

- Photo-based damage detection (the damage is set by a button).
- Partial refunds from the agent side (the acquirer emulator supports them).
- Calls to TBC's real host. The emulator matches the documented TPay API, but no request leaves the machine.
- A Solana escrow program. The Guard pays the shop directly, so a shop that takes the transfer and then refuses the order has to refund it; an escrow released on delivery would remove that trust.
- Stablecoin settlement. The Devnet rail uses test SOL at a fixed rate, not USDC.

## Technologies

Node.js 25 (ES modules, built-in `node:crypto`, `node:test`), Claude through the Claude Code CLI or `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `@solana/web3.js` (Devnet), `zod`. Front end: plain HTML, CSS and JavaScript, no build step.
