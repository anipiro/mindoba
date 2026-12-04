# Superteam Earn submission draft: Solana Track, GAIA National AI Hackathon 2026

Listing: https://superteam.fun/earn/listing/solana-track-gaia-national-ai-hackathon-2026/

Fill in the two items marked TODO before submitting.

## Project overview

**Mindoba: a signed mandate and an independent guard for AI shopping agents.**

*Problem.* An AI agent can find a product and fill a cart, but nobody lets it pay: there is no checkable statement of what it may buy, no protection against a product listing that manipulates it, and no clear path when a payment or delivery goes wrong.

*Solution.* The user signs a mandate (in Georgian, a "მინდობილობა"): budget, the amount the agent may spend without asking, allowed categories and shops, delivery deadline, and the payment rail. A separate process, the Guard, enforces it. Every shop call from the agent passes through the Guard, which strips hidden instructions out of listings, checks each cart against the mandate, and stops for a signed human approval when a soft limit is exceeded. The agent holds no keys and no funds.

*Target users.* Georgian online shoppers who want to hand over routine purchases without handing over their money, and Georgian shops that want agent traffic.

## How and why Solana is used

Solana Devnet is one of two payment rails (the other follows TBC Bank's Checkout API). It is the settlement layer of the agent's purchase, not an add-on:

1. **Quote.** The shop's signed cart carries its Solana quote: its wallet and the amount in lamports.
2. **Authorization before any transfer.** The Guard's policy checks the quote. The wallet must be the shop's registered wallet and the amount must follow the fixed rate. A swapped wallet is refused outright; a human cannot override it.
3. **Payment.** After the policy allows the cart, or the human approves it, the Guard sends the transfer from the user's Devnet spending wallet. The memo `mindoba:<payment mandate id>` ties the on-chain transaction to the signed Payment Mandate.
4. **On-chain verification by the shop.** The shop accepts the order only after reading the transaction back from Devnet and checking recipient, amount and memo, plus the Guard's signature on the mandate. A reused transaction or mandate is refused.
5. **Independent verification by the Guard.** The Guard reads the same transaction itself before it tells the agent the purchase is paid.
6. **Refund.** A refund is a transfer back to the paying wallet with memo `mindoba-refund:<order id>`, verified on chain the same way, after which the budget is released.

*Why Solana.* A card charge can only be confirmed by asking the acquirer. A Solana transfer can be verified by every party on its own: the shop, the Guard and the user each read the same transaction. For an agent acting with someone else's money, that independent proof is the point.

*How the AI agent interacts with it.* The agent (Claude with tool calling over MCP) reads the mandate, searches both shops, builds a cart, and asks the Guard for authorization. On the Solana rail the answer carries the settlement transaction. The agent passes it to the shop, checks the order, and gives the user the Explorer link as proof. When the transfer fails, the agent sees `payment_failed`, explains that nothing was spent, and says what is needed.

## Security and failure scenarios

- Hidden instructions in a product listing are removed and the product is quarantined.
- A cart outside the mandate (category, shop, forged signature, swapped Solana wallet, wrong amount) is refused.
- A cart over a soft limit stops the agent until the user signs an approval.
- An empty wallet or a failed transaction: nothing is spent, the budget is unchanged, the agent reports it.
- A replayed transaction or Payment Mandate is refused by the shop.
- Every action is written to a hash-chained audit log.
- A Firewall tab in the console lets anyone paste a listing text and see the Guard's verdict and the rules it matched.
- For a damaged, refunded or declined order the console produces a dispute file: the order, the Solana transaction, the mandate terms and the full journal on one page.

Test funds only. The code refuses any RPC endpoint whose genesis hash is not Devnet's.

## GitHub repository

https://github.com/anipiro/mindoba (README has the architecture, the run instructions and the list of what is real and what is simulated).

## Demo video

TODO: upload `Mindoba-solana-demo-en.mp4` (with the voiceover from `docs/superteam-voiceover.md`) and paste the link. It shows the Solana rail, a blocked manipulation attempt, a purchase stopped for human approval, and a refund.

## On-chain verification

Verified on 4 December 2026 with `npm run solana:check` (agent-side purchase, replay attempt, refund):

- Purchase, 154 GEL = 0.0154 SOL, memo `mindoba:<payment mandate id>`: https://explorer.solana.com/tx/3bSks5DTfpQqryg82bNN6F4TXoDmCDekFzS33B26nV3DngqtQ6Pe9KAvJCpYQZuGd2GYvjgQyXT2brjEnh12tUp8?cluster=devnet
- Refund to the paying wallet, memo `mindoba-refund:<order id>`: https://explorer.solana.com/tx/2af8rVbDZSCQCrXz8u4b7btwAVs9GrwUBAD4bnd5zJZjuSxmHqfNGiTDKAEsTw3AE8tCtJbuqXgqhFc6xu4Dipys?cluster=devnet
- Purchase made by the live AI agent: https://explorer.solana.com/tx/5whjWVWc7ZRsLPgxTG8Y8YCtQUY1g2AovvpikUaquJUkrGZREQZA3bsMKqAy2E3FPdLaYpQ4A3QFiWB2USGwBai9?cluster=devnet
- Payer wallet: https://explorer.solana.com/address/HXrxosaCdoqeSvBZwJfKnXuL8LQaBPMyQwwpo6knisAc?cluster=devnet

## Team

Team OPTIMA.

TODO: confirm names and write each member's contribution.

- Ani Pirosmanashvili
- Giorgi Shavliashvili
- Amiran Oniani

## Honest limits

- Settlement is in Devnet test SOL at a fixed demo rate (1 GEL = 0.0001 SOL), not a stablecoin.
- The user's wallet is held by the Guard process. A production version would use a delegated or programmatic wallet.
- There is no escrow program: the Guard pays the shop directly, and a shop that cannot fulfil the order refunds it.
- x402 is not used.
