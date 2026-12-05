// Creates the Devnet wallets and shows their balances.
//   --airdrop   also asks the Devnet RPC for 1 test SOL for the payer wallet.
//   --token     creates tGEL, a test stablecoin on Devnet (1 tGEL = 1 GEL, 6 decimals), and
//               mints 10 000 tGEL into the user's own wallet. The mint authority is the
//               payer wallet; nobody else can create tGEL. Written to data/keys/solana-token.json.
//               After this, restart the services: the Solana rail then settles in tGEL from
//               the user's wallet through a delegation capped at each mandate's budget.
//   --mint N    mints N more tGEL into the user's wallet.
import fs from 'node:fs';
import path from 'node:path';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { MERCHANTS, KEYS_DIR } from '../shared/config.mjs';
import { ensureWallets, lamportsToSol, devnet, explorerAddress, explorerTx, RPC_URL, loadWallet, tokenAccount } from '../shared/solana.mjs';

const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const TOKEN_FILE = path.join(KEYS_DIR, 'solana-token.json');
const DECIMALS = 6;
const firstLine = (error) => String(error.message).split(/\r?\n/)[0];

const addresses = ensureWallets(['user', 'payer', 'escrow', ...MERCHANTS]);
console.log(`RPC: ${RPC_URL}`);
const conn = await devnet();
const payer = loadWallet('payer');

if (process.argv.includes('--airdrop')) {
  try {
    const signature = await conn.requestAirdrop(payer.publicKey, LAMPORTS_PER_SOL);
    await conn.confirmTransaction(signature, 'confirmed');
    console.log('Airdrop of 1 test SOL confirmed.');
  } catch (error) {
    console.log(`Airdrop failed: ${firstLine(error)}`);
    console.log('Fund the payer wallet by hand at https://faucet.solana.com (choose Devnet).');
  }
}

// Small SOL floats: each shop pays the network fee of a refund from its own wallet, the escrow
// wallet stays rent-exempt, and the user's wallet pays for its own approvals and revocations.
try {
  const floats = { user: 0.03, escrow: 0.01, ...Object.fromEntries(MERCHANTS.map((m) => [m, 0.01])) };
  if ((await conn.getBalance(payer.publicKey)) >= 0.1 * LAMPORTS_PER_SOL) {
    for (const [name, sol] of Object.entries(floats)) {
      const want = sol * LAMPORTS_PER_SOL;
      if ((await conn.getBalance(new PublicKey(addresses[name]))) < want / 2) {
        const tx = new Transaction().add(
          SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: new PublicKey(addresses[name]), lamports: want }),
          memo(`mindoba-float:${name}`),
        );
        console.log(`Sent a ${sol} SOL float to ${name}: ${await sendAndConfirmTransaction(conn, tx, [payer], { commitment: 'confirmed' })}`);
      }
    }
  }
} catch (error) {
  console.log(`Could not top up the wallets: ${firstLine(error)}`);
}

function memo(text) {
  return new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(text, 'utf8') });
}
function u64(n) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(n));
  return buffer;
}
function createAta(owner, mint) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: tokenAccount(owner, mint), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(owner), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(mint), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent
  });
}
function mintTo(mint, owner, tokens) {
  // MintToChecked: mint, destination, mint authority; amount and decimals in the data.
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: new PublicKey(mint), isSigner: false, isWritable: true },
      { pubkey: tokenAccount(owner, mint), isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([14]), u64(Math.round(tokens * 10 ** DECIMALS)), Buffer.from([DECIMALS])]),
  });
}

let token = fs.existsSync(TOKEN_FILE) ? JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')) : null;

if (process.argv.includes('--token') && !token) {
  const mint = Keypair.generate();
  const rent = await conn.getMinimumBalanceForRentExemption(82);
  // InitializeMint2: decimals, mint authority (the payer wallet), no freeze authority.
  const init = new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([20, DECIMALS]), payer.publicKey.toBuffer(), Buffer.from([0])]),
  });
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: 82, programId: TOKEN_PROGRAM }),
    init,
    createAta(addresses.user, mint.publicKey.toBase58()),
    mintTo(mint.publicKey.toBase58(), addresses.user, 10_000),
    memo('mindoba-tgel: test stablecoin for the Mindoba demo, 1 tGEL = 1 GEL, Devnet only, no value'),
  );
  const signature = await sendAndConfirmTransaction(conn, tx, [payer, mint], { commitment: 'confirmed' });
  token = { mint: mint.publicKey.toBase58(), symbol: 'tGEL', decimals: DECIMALS, per_gel: 1, mint_authority: addresses.payer, created: signature };
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(token, null, 2));
  console.log(`\nCreated tGEL ${token.mint} and minted 10 000 tGEL to the user's wallet: ${explorerTx(signature)}`);
  console.log('Restart the services so that the Solana rail settles in tGEL.');
}

const extra = process.argv.indexOf('--mint');
if (extra > -1 && token) {
  const tokens = Number(process.argv[extra + 1]);
  if (tokens > 0) {
    const tx = new Transaction().add(createAta(addresses.user, token.mint), mintTo(token.mint, addresses.user, tokens), memo(`mindoba-tgel-mint:${tokens}`));
    console.log(`Minted ${tokens} tGEL to the user's wallet: ${explorerTx(await sendAndConfirmTransaction(conn, tx, [payer], { commitment: 'confirmed' }))}`);
  }
}

for (const [name, address] of Object.entries(addresses)) {
  let line;
  try {
    line = `${lamportsToSol(await conn.getBalance(new PublicKey(address)))} SOL`;
    if (token) {
      try {
        const info = (await conn.getParsedAccountInfo(tokenAccount(address, token.mint))).value?.data?.parsed?.info;
        if (info) {
          line += `, ${info.tokenAmount.uiAmountString} tGEL`;
          if (info.delegate) line += ` (delegate ${info.delegate.slice(0, 6)}… may move ${info.delegatedAmount.uiAmountString})`;
        }
      } catch {
        // no token account
      }
    }
  } catch (error) {
    line = `unreachable (${firstLine(error)})`;
  }
  console.log(`${name.padEnd(14)} ${address}  ${line}`);
}
if (token) console.log(`\ntGEL mint on Explorer: ${explorerAddress(token.mint)}`);
console.log(`User wallet on Explorer: ${explorerAddress(addresses.user)}`);
