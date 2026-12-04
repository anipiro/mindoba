// Creates the Devnet wallets and shows their balances.
// `node scripts/solana-setup.mjs --airdrop` also asks the Devnet RPC for 1 test SOL for the payer wallet.
import { MERCHANTS } from '../shared/config.mjs';
import { ensureWallets, balanceOf, lamportsToSol, devnet, explorerAddress, RPC_URL, transferWithMemo, loadWallet } from '../shared/solana.mjs';
import { PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';

const addresses = ensureWallets(['payer', ...MERCHANTS]);
console.log(`RPC: ${RPC_URL}`);

if (process.argv.includes('--airdrop')) {
  try {
    const conn = await devnet();
    const signature = await conn.requestAirdrop(new PublicKey(addresses.payer), LAMPORTS_PER_SOL);
    await conn.confirmTransaction(signature, 'confirmed');
    console.log('Airdrop of 1 test SOL confirmed.');
  } catch (error) {
    console.log(`Airdrop failed: ${error.message.split('\n')[0]}`);
    console.log('Fund the payer wallet by hand at https://faucet.solana.com (choose Devnet).');
  }
}

// Each shop keeps a small float so that it can pay the network fee of a refund.
try {
  const float = 0.01 * LAMPORTS_PER_SOL;
  if ((await balanceOf(addresses.payer)) >= 0.05 * LAMPORTS_PER_SOL) {
    for (const merchant of MERCHANTS) {
      if ((await balanceOf(addresses[merchant])) < float / 2) {
        const signature = await transferWithMemo(loadWallet('payer'), addresses[merchant], float, `mindoba-float:${merchant}`);
        console.log(`Sent a 0.01 SOL float to ${merchant}: ${signature}`);
      }
    }
  }
} catch (error) {
  console.log(`Could not top up the shop wallets: ${error.message.split('\n')[0]}`);
}

for (const [name, address] of Object.entries(addresses)) {
  let balance = 'unknown';
  try {
    balance = `${lamportsToSol(await balanceOf(address))} SOL`;
  } catch (error) {
    balance = `unreachable (${error.message.split('\n')[0]})`;
  }
  console.log(`${name.padEnd(14)} ${address}  ${balance}`);
}
console.log(`\nPayer wallet on Explorer: ${explorerAddress(addresses.payer)}`);
