# მინდობა (Mindoba)

**გეგმა შენია. საქმე — მისი.**

**You make the plan. It does the rest.**

Mindoba is an AI shopping agent for Georgian online shops that can only spend inside a limit you sign. It compares every shop, applies your coupons and pays, by card through a TBC-shaped sandbox or on Solana Devnet. A separate Guard checks every step, and the agent never holds money or keys.

**Live:** https://mindoba.onrender.com (guided mode, test money only)

GAIA National AI Hackathon 2026, "Agentic Payments and AI E-commerce". Directions covered: 01 Mandates & Human Control, 02 Agent Security, 03 Agent-ready Georgian Merchant, 04 Georgian Shopping Agent, and the refund part of 05.

| Shopper home | ქართულად | Projector mode |
|---|---|---|
| ![Shopper home in English](docs/screens/home-en.png) | ![The same page in Georgian](docs/screens/home-ka.png) | ![Dark projector mode](docs/screens/home-dark-en.png) |

## What it does

- **One sentence to a paid order.** "Dinner for four", "a work setup", "a gift for Nino": the agent searches the shops, compares price with delivery, coupons and return terms, and buys.
- **A signed limit, not a prompt.** You sign a *მინდობილობა* (mandate) with a total budget, a limit per purchase, and the categories and shops it may use. Above your limit the agent stops and asks you: in the console, or on a sandbox phone that stands in for the Mindoba mobile app's notification.
- **A firewall against fake listings.** Shop text passes through the Guard before the agent reads it. Hidden instructions are quarantined and paid placement cannot buy a ranking: 47 of 47 test attacks blocked, 0 of 27 false alarms.
- **Two payment rails.** A card rail shaped like TBC's TPay API, and Solana Devnet with escrow, where the token program itself caps what the agent can spend.
- **After the purchase.** Escrow releases to the shop when you confirm delivery. Refunds can be full or partial on both rails. The system checks a damage photo before the agent looks at it, and you get a signed receipt with a QR code and a signed dispute file.
- **My week: usuals and repeat purchases.** Save anything you bought once (butter, milk, a cable) and buy it again in one tap, with no search: the agent reads the same product by SKU. Put it in your week like a calendar event, every day or every Tuesday at 09:00. Each run is signed, limited to that one shop and item, and if the price jumps more than 15% the Guard asks you before paying. Favourite shops are searched first.
- **Price promise.** For 7 days after an order, if the same item is cheaper at another shop, the Guard gets that price as a signed cart and the shop pays the difference back, on the card or from Solana escrow.
- **Any shop can join.** Upload a CSV product list on **Add your shop**: Mindoba checks it, gives the shop a signing key and an agent connection, and the agent can buy from it at once.
- **Try to trick the agent.** One tap sends a poisoned listing through the firewall live, so you can watch it get caught.
- **Perks and family use.** NFT coupons, loyalty points, gift cards, a student allowance a parent approves, price watch and scheduled purchases.

## Try it in a minute

1. Open the live link and press **Watch a 1-minute tour**, or:
2. Tap **Dinner for four**, then **Sign**. The agent compares eight groceries across shops, applies a coupon and pays once.
3. Under **Watch a case**, open **Spend more than allowed**. The Guard stops a pricier setup and asks you first.
4. Open **Savings & trust**. Every number there is counted from the Guard's signed, hash-chained journal.

## How it works

```mermaid
flowchart LR
    U[Console<br/>holds your key] -- signed mandate and approvals --> G
    A[Agent<br/>Claude, no keys] -- MCP tools --> G[Guard<br/>policy, firewall, signed journal]
    G --> S[Shops<br/>signed carts]
    G --> B[Card sandbox]
    G --> C[Solana Devnet<br/>escrow]
```

The agent can only call tools that the Guard exposes. Every purchase uses three signed objects, following AP2: the Intent Mandate you sign, the Cart the shop signs, and the Payment Mandate the Guard signs. The payment rail refuses any payment that the Guard did not sign.

## Run it locally

Requires Node.js 22 or newer.

```bash
npm install
npm start         # open http://127.0.0.1:4000
npm test          # 83 tests, no API key or network needed
npm run redteam   # firewall attack corpus: 47/47 blocked
```

The agent uses an `ANTHROPIC_API_KEY` from `.env` or a signed-in Claude Code CLI. Without either, guided mode runs the same purchases through the same Guard.

## More

- [Mindoba in detail](docs/details.md): how each part works, the security model, both payment rails, the demo script, what is real and what is simulated, the business model and what is not built yet.
- [Overview in English (PDF)](docs/Mindoba-overview-en.pdf) and [in Georgian (PDF)](docs/Mindoba-overview-ka.pdf).
- [Video script](docs/video-script.md).

Built with Node.js, Claude, `@modelcontextprotocol/sdk`, `@solana/web3.js` and plain HTML, CSS and JavaScript (no build step).
