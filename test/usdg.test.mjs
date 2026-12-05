// The Solana tests again, with Paxos USDG (a Token-2022 dollar) as the settlement asset on the test ledger.
// Same mandates, memos, escrow and refunds; only the asset and the token program change.
process.env.SOLANA_SETTLE = 'usdg';
await import('./e2e.test.mjs');
