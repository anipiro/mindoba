// Solana Devnet rail: transfers that carry a memo binding them to a Payment
// Mandate, and independent on-chain verification of those transfers.
//
// Devnet only: the RPC endpoint's genesis hash is checked and anything else is
// refused.
//
// Settlement asset, in order of precedence:
//   SOLANA_USDC_MINT set   an existing SPL token (Devnet USDC), paid by the Guard's wallet;
//   SOLANA_SETTLE=usdg     Paxos USDG (Global Dollar) on Devnet, a Token-2022 asset, paid by the Guard's
//                          wallet. With SOLANA_RPC_URL=mock it settles on the test ledger instead;
//   data/keys/solana-token.json (written by `npm run solana:setup -- --token`)
//                          tGEL, a test stablecoin minted on Devnet for this demo
//                          (1 tGEL = 1 GEL). It is paid from the user's own wallet
//                          through an SPL delegation: the user's wallet approves
//                          the Guard's key for exactly the mandate budget, so the
//                          token program itself refuses any spend above it;
//   otherwise              native test SOL. SOLANA_TOKEN=off forces this.
//
// SOLANA_RPC_URL=mock switches to a file-backed ledger with the same interface.
// It exists for the automated tests only, so that escrow, replay and refund
// logic can be exercised without test funds or a network.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import { DATA_DIR, KEYS_DIR } from './config.mjs';
import { sha256 } from './crypto.mjs';

export const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
export const MOCK = RPC_URL === 'mock';
/** First 32 characters of the Devnet genesis hash, the same value the CAIP-2 id "solana:EtWT…" uses. */
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** Paxos USDG on Solana Devnet (Token-2022), from Paxos' developer docs. Override with SOLANA_USDG_MINT. */
export const USDG_DEVNET_MINT = process.env.SOLANA_USDG_MINT || '4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7';
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

export const USDC_PER_GEL = Number(process.env.USDC_PER_GEL || 0.37);
/** USDG is a dollar too: the same rate unless set apart. */
export const USDG_PER_GEL = Number(process.env.USDG_PER_GEL || USDC_PER_GEL);
/** A stable placeholder mint for the test ledger (any valid 32-byte key works there). */
const MOCK_MINT = new PublicKey(crypto.createHash('sha256').update('mindoba-mock-tgel').digest()).toBase58();

function loadToken() {
  if (process.env.SOLANA_SETTLE === 'usdg') {
    const mint = MOCK ? new PublicKey(crypto.createHash('sha256').update('mindoba-mock-usdg').digest()).toBase58() : USDG_DEVNET_MINT;
    return { mint, symbol: 'USDG', decimals: 6, per_gel: USDG_PER_GEL, delegated: false, program: TOKEN_2022 };
  }
  if (process.env.SOLANA_USDC_MINT) return { mint: process.env.SOLANA_USDC_MINT, symbol: 'USDC', decimals: 6, per_gel: USDC_PER_GEL, delegated: false };
  if (process.env.SOLANA_TOKEN === 'off') return null;
  if (MOCK && process.env.SOLANA_TOKEN === 'mock') return { mint: MOCK_MINT, symbol: 'tGEL', decimals: 6, per_gel: 1, delegated: true };
  const file = path.join(KEYS_DIR, 'solana-token.json');
  if (!fs.existsSync(file)) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { decimals: 6, per_gel: 1, symbol: 'tGEL', ...config, delegated: true };
}

/** The SPL settlement token, or null for native SOL. */
export const TOKEN = loadToken();
/** The token program of the settlement asset: classic SPL, or Token-2022 for USDG. */
const TOKEN_PROGRAM = new PublicKey(TOKEN?.program || SPL_TOKEN);
const PARSED_PROGRAM = TOKEN?.program === TOKEN_2022 ? 'spl-token-2022' : 'spl-token';
/** Coupon NFTs stay on the classic SPL token program whatever asset settles. */
const COUPON_PROGRAM = new PublicKey(SPL_TOKEN);
export const USDC_MINT = TOKEN?.mint || null; // kept for older call sites: the mint of whatever token settles
export const ASSET = TOKEN ? TOKEN.symbol : 'SOL';
const DECIMALS = TOKEN?.decimals ?? 9;
/**
 * Which wallet the money comes from. With a delegated token it is the user's own
 * wallet ("user"); the Guard's key ("payer") only signs as the capped delegate.
 * Otherwise the Guard's custodial session wallet ("payer") pays directly.
 */
export const FUNDING_WALLET = TOKEN?.delegated ? 'user' : 'payer';
export const DELEGATED = Boolean(TOKEN?.delegated);

/** Demo conversion only: shop prices are in GEL. */
export const LAMPORTS_PER_GEL = Number(process.env.LAMPORTS_PER_GEL || 100_000);
export const gelToLamports = (gel) => Math.round(Number(gel) * LAMPORTS_PER_GEL);
export const lamportsToSol = (lamports) => lamports / LAMPORTS_PER_SOL;
export const explorerTx = (signature) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
export const explorerAddress = (address) => `https://explorer.solana.com/address/${address}?cluster=devnet`;

/** What a shop asks for on the Solana rail for a GEL total. Part of the signed cart. */
export function quoteFor(totalGel, payTo) {
  if (TOKEN) return { network: 'solana-devnet', asset: TOKEN.symbol, mint: TOKEN.mint, pay_to: payTo, amount: gelToUnits(totalGel) };
  return { network: 'solana-devnet', asset: 'SOL', pay_to: payTo, lamports: gelToLamports(totalGel) };
}
/** GEL to the settlement asset's smallest unit at the fixed demo rate. */
export const gelToUnits = (gel) => (TOKEN ? Math.round(Number(gel) * TOKEN.per_gel * 10 ** TOKEN.decimals) : gelToLamports(gel));
/** Amount of a quote in the asset's smallest unit. */
export const quoteUnits = (quote) => (quote && quote.asset !== 'SOL' ? quote.amount : quote?.lamports);
export const formatUnits = (units, asset = ASSET) =>
  asset === 'SOL' ? `${lamportsToSol(units).toFixed(4)} SOL` : `${(units / 10 ** DECIMALS).toFixed(2)} ${asset}`;
export const rateText = () =>
  TOKEN ? `1 ₾ = ${TOKEN.per_gel} ${TOKEN.symbol}` : `1 ₾ = ${(LAMPORTS_PER_GEL / 1e9).toFixed(4)} SOL`;

/**
 * The memo that anchors a signed Intent Mandate on chain: a digest over the
 * mandate's canonical hash and the user's signature. The mandate itself, and
 * its signature format, are unchanged; anyone holding both can recompute this.
 */
export const mandateAnchorMemo = (mandate, userSignature) => `mindoba-mandate:${sha256(`${sha256(mandate)}${userSignature}`)}`;

/**
 * The memo of a checkout transfer: a digest over the Intent Mandate id, the
 * cart hash and the Guard's signature on the Payment Mandate. Anyone holding
 * the signed mandate can recompute it and match it to the transaction on Explorer.
 */
export function settlementMemo(signed) {
  const { intent_mandate_id: mandateId, cart_hash: cartHash } = signed.mandate;
  return `mindoba:${sha256(`${mandateId}${cartHash}${signed.signature}`)}`;
}

// ---------------------------------------------------------------- wallets
const walletFile = (name) => path.join(KEYS_DIR, `solana-${name}.json`);

/** Creates a Devnet wallet for each party that has none. The files stay in data/keys, outside git. */
export function ensureWallets(names) {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  // A hosted copy starts with an empty disk. MINDOBA_SOLANA_WALLETS (a secret: base64 of {"user": [..64 bytes..], ...})
  // brings the same Devnet test wallets, and MINDOBA_SOLANA_TOKEN (base64 of solana-token.json) the same tGEL mint.
  // Test funds only; the RPC check still refuses anything but Devnet.
  const imported = process.env.MINDOBA_SOLANA_WALLETS ? JSON.parse(Buffer.from(process.env.MINDOBA_SOLANA_WALLETS, 'base64').toString('utf8')) : {};
  for (const [name, secret] of Object.entries(imported)) {
    if (!fs.existsSync(walletFile(name))) fs.writeFileSync(walletFile(name), JSON.stringify(secret));
  }
  const tokenFile = path.join(KEYS_DIR, 'solana-token.json');
  if (process.env.MINDOBA_SOLANA_TOKEN && !fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, Buffer.from(process.env.MINDOBA_SOLANA_TOKEN, 'base64').toString('utf8'));
  const addresses = {};
  for (const name of names) {
    if (!fs.existsSync(walletFile(name))) {
      fs.writeFileSync(walletFile(name), JSON.stringify([...Keypair.generate().secretKey]));
    }
    addresses[name] = loadWallet(name).publicKey.toBase58();
  }
  fs.writeFileSync(path.join(KEYS_DIR, 'solana-addresses.json'), JSON.stringify(addresses, null, 2));
  return addresses;
}

export const loadWallet = (name) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(walletFile(name), 'utf8'))));

/** Public addresses of every party, the Solana counterpart of the public key registry. */
export function walletAddresses() {
  const file = path.join(KEYS_DIR, 'solana-addresses.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

// ---------------------------------------------------------------- test ledger
const ledgerFile = () => path.join(DATA_DIR, 'mock-ledger.json');
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const readLedger = () => (fs.existsSync(ledgerFile()) ? JSON.parse(fs.readFileSync(ledgerFile(), 'utf8')) : { balances: {}, txs: {} });
const mockBalance = (ledger, address) => ledger.balances[address] ?? 5 * LAMPORTS_PER_SOL;

const mockSignature = () => Array.from(crypto.randomBytes(88), (byte) => BASE58[byte % 58]).join('');
const saveTx = (ledger, tx) => {
  const signature = mockSignature();
  ledger.txs[signature] = { ...tx, asset: ASSET, slot: Object.keys(ledger.txs).length + 1 };
  fs.writeFileSync(ledgerFile(), JSON.stringify(ledger));
  return signature;
};

/** The test ledger plays the token program's delegate rule too: a delegate may move at most what is approved. */
function mockTransfer(authority, toAddress, units, memo, ownerAddress, burn = null) {
  const ledger = readLedger();
  ledger.delegations ||= {};
  const signer = authority.publicKey.toBase58();
  const source = ownerAddress || signer;
  if (burn) mockBurnCheck(ledger, signer, burn);
  if (source !== signer) {
    const grant = ledger.delegations[source];
    if (!grant || grant.delegate !== signer) throw new Error('owner does not match (test ledger): this key is not the delegate');
    if (grant.units < units) throw new Error('insufficient funds (test ledger): above the delegated allowance');
    grant.units -= units;
  }
  if (mockBalance(ledger, source) < units) throw new Error('insufficient funds (test ledger)');
  ledger.balances[source] = mockBalance(ledger, source) - units;
  ledger.balances[toAddress] = mockBalance(ledger, toAddress) + units;
  if (burn) ledger.nfts[burn.mint].burned = true;
  return saveTx(ledger, { from: source, authority: signer, to: toAddress, units, memo, ...(burn ? { burned: burn.mint } : {}) });
}

/** The token program's burn rule for a coupon NFT: the owner or its approved delegate, once. */
function mockBurnCheck(ledger, signer, { mint, owner }) {
  const nft = ledger.nfts?.[mint];
  if (!nft) throw new Error('invalid mint (test ledger): no such coupon NFT');
  if (nft.burned) throw new Error('insufficient funds (test ledger): the coupon NFT was already burned');
  if (nft.owner !== owner) throw new Error('owner does not match (test ledger): the coupon NFT is in another wallet');
  if (signer !== owner && nft.delegate !== signer) throw new Error('owner does not match (test ledger): this key may not burn the coupon NFT');
}

// ---------------------------------------------------------------- chain access
let connection = null;
let checked = false;

/** Returns a connection, after making sure the endpoint really is Devnet. */
export async function devnet() {
  connection ||= new Connection(RPC_URL, 'confirmed');
  if (!checked) {
    const genesis = await connection.getGenesisHash();
    if (!genesis.startsWith(DEVNET_GENESIS)) throw new Error('SOLANA_RPC_URL is not a Devnet endpoint. Only Devnet is allowed.');
    checked = true;
  }
  return connection;
}

export const tokenAccount = (owner, mint, program = TOKEN_PROGRAM) =>
  PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), program.toBuffer(), new PublicKey(mint).toBuffer()], ATA_PROGRAM)[0];

/** Balance in the settlement asset's smallest unit (lamports, or token base units). */
export async function balanceOf(address) {
  if (MOCK) return mockBalance(readLedger(), address);
  const conn = await devnet();
  if (!TOKEN) return conn.getBalance(new PublicKey(address));
  try {
    return Number((await conn.getTokenAccountBalance(tokenAccount(address, TOKEN.mint))).value.amount);
  } catch {
    return 0; // no token account yet
  }
}

/** The token instructions of one transfer: create the recipient's account if needed, then TransferChecked. */
function transferInstructions(authority, ownerAddress, toAddress, units, feePayer = authority) {
  const mint = new PublicKey(TOKEN.mint);
  const destination = tokenAccount(toAddress, TOKEN.mint);
  return [
    // Creates the recipient's token account if it does not exist yet (idempotent).
    new TransactionInstruction({
      programId: ATA_PROGRAM,
      keys: [
        { pubkey: feePayer, isSigner: true, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: new PublicKey(toAddress), isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([1]),
    }),
    // TransferChecked: the mint and decimals are part of the instruction, so a wrong token cannot be sent.
    // The authority is the owner, or a delegate within its allowance.
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [
        { pubkey: tokenAccount(ownerAddress, TOKEN.mint), isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: authority, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([Buffer.from([12]), u64(units), Buffer.from([TOKEN.decimals])]),
    }),
  ];
}

/**
 * Sends `units` of the settlement asset with a memo and waits for confirmation.
 * `feePayer` lets one wallet pay the network fee for another (the escrow wallet
 * holds exactly what it owes and nothing for fees). `owner` names the wallet
 * whose token account is debited when `from` signs as its delegate.
 * @returns {Promise<string>} the transaction signature
 */
export async function transferWithMemo(from, toAddress, units, memo, { feePayer = from, owner = null, burn = null } = {}) {
  if (MOCK) return mockTransfer(from, toAddress, units, memo, owner, burn);
  const conn = await devnet();
  const transaction = new Transaction();
  transaction.feePayer = feePayer.publicKey;
  // A coupon NFT burned in the same transaction: the discount and the payment land together or not at all.
  if (burn) transaction.add(burnIx(burn.owner, burn.mint, from.publicKey));
  if (TOKEN) {
    transaction.add(...transferInstructions(from.publicKey, owner || from.publicKey.toBase58(), toAddress, units, feePayer.publicKey));
  } else {
    transaction.add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: new PublicKey(toAddress), lamports: units }));
  }
  transaction.add(memoIx(memo));
  const signers = feePayer === from ? [from] : [feePayer, from];
  return sendAndConfirmTransaction(conn, transaction, signers, { commitment: 'confirmed' });
}

const memoIx = (memo) => new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memo, 'utf8') });
const u64 = (units) => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(units));
  return buffer;
};

/**
 * The user's wallet signs one transaction that (a) anchors the signed mandate
 * with a memo and (b), when the token is delegated, approves the Guard's key as
 * delegate for exactly `units`: the on-chain spending cap. Approve sets the
 * allowance (it does not add to it), so signing again replaces the cap.
 * @returns {Promise<string>} the transaction signature
 */
export async function approveDelegate(owner, delegateAddress, units, memo) {
  if (MOCK) {
    const ledger = readLedger();
    ledger.delegations ||= {};
    const ownerAddress = owner.publicKey.toBase58();
    if (DELEGATED) ledger.delegations[ownerAddress] = { delegate: delegateAddress, units };
    return saveTx(ledger, { type: DELEGATED ? 'approve' : 'memo', from: ownerAddress, delegate: DELEGATED ? delegateAddress : null, units: DELEGATED ? units : 0, memo });
  }
  const conn = await devnet();
  const transaction = new Transaction();
  transaction.feePayer = owner.publicKey;
  if (DELEGATED) {
    // ApproveChecked: source token account, mint, delegate, owner; amount and decimals in the data.
    transaction.add(
      new TransactionInstruction({
        programId: TOKEN_PROGRAM,
        keys: [
          { pubkey: tokenAccount(owner.publicKey, TOKEN.mint), isSigner: false, isWritable: true },
          { pubkey: new PublicKey(TOKEN.mint), isSigner: false, isWritable: false },
          { pubkey: new PublicKey(delegateAddress), isSigner: false, isWritable: false },
          { pubkey: owner.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([Buffer.from([13]), u64(units), Buffer.from([TOKEN.decimals])]),
      }),
    );
  }
  transaction.add(memoIx(memo));
  return sendAndConfirmTransaction(conn, transaction, [owner], { commitment: 'confirmed' });
}

/** The user's wallet withdraws the Guard's allowance (SPL Revoke), with a memo naming the mandate. */
export async function revokeDelegate(owner, memo) {
  if (MOCK) {
    const ledger = readLedger();
    if (ledger.delegations) delete ledger.delegations[owner.publicKey.toBase58()];
    return saveTx(ledger, { type: 'revoke', from: owner.publicKey.toBase58(), units: 0, memo });
  }
  const conn = await devnet();
  const transaction = new Transaction();
  transaction.feePayer = owner.publicKey;
  transaction.add(
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [
        { pubkey: tokenAccount(owner.publicKey, TOKEN.mint), isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([5]),
    }),
    memoIx(memo),
  );
  return sendAndConfirmTransaction(conn, transaction, [owner], { commitment: 'confirmed' });
}

/** What the chain says about the user's token account: balance, delegate and remaining allowance. */
export async function readDelegation(ownerAddress) {
  if (MOCK) {
    const ledger = readLedger();
    const grant = ledger.delegations?.[ownerAddress];
    return { balance: mockBalance(ledger, ownerAddress), delegate: grant?.delegate || null, allowance: grant?.units || 0 };
  }
  const conn = await devnet();
  const info = await conn.getParsedAccountInfo(tokenAccount(ownerAddress, TOKEN.mint), 'confirmed');
  const parsed = info.value?.data?.parsed?.info;
  if (!parsed) return { balance: 0, delegate: null, allowance: 0 };
  return { balance: Number(parsed.tokenAmount.amount), delegate: parsed.delegate || null, allowance: Number(parsed.delegatedAmount?.amount || 0) };
}

/**
 * Checks a mandate anchor on chain: the memo must be there, signed by the
 * user's wallet, and with a delegated token the approval must name the Guard's
 * key for exactly the expected allowance.
 */
export async function verifyAnchor(signature, { memo, owner, delegate, units }) {
  if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) return { ok: false, reason: 'not a transaction signature' };
  if (MOCK) {
    const tx = readLedger().txs[signature];
    if (!tx) return { ok: false, reason: 'transaction not found on Devnet' };
    if (tx.memo !== memo) return { ok: false, reason: 'memo does not match the signed mandate' };
    if (tx.from !== owner) return { ok: false, reason: "not signed by the user's wallet" };
    if (DELEGATED && (tx.type !== 'approve' || tx.delegate !== delegate || tx.units !== units)) return { ok: false, reason: 'the approval does not match the mandate budget' };
    return { ok: true, slot: tx.slot };
  }
  const conn = await devnet();
  let parsed = null;
  for (let attempt = 0; attempt < 5 && !parsed; attempt += 1) {
    parsed = await conn.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (!parsed) await new Promise((resolve) => setTimeout(resolve, 800));
  }
  if (!parsed) return { ok: false, reason: 'transaction not found on Devnet' };
  if (parsed.meta?.err) return { ok: false, reason: 'transaction failed on chain' };
  const instructions = parsed.transaction.message.instructions;
  if (!instructions.some((ix) => ix.program === 'spl-memo' && String(ix.parsed) === memo)) return { ok: false, reason: 'memo does not match the signed mandate' };
  const signers = parsed.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey.toBase58());
  if (!signers.includes(owner)) return { ok: false, reason: "not signed by the user's wallet" };
  if (DELEGATED) {
    const approve = instructions.find((ix) => ix.program === PARSED_PROGRAM && ix.parsed?.type === 'approveChecked');
    const info = approve?.parsed.info;
    if (!info || info.delegate !== delegate || info.owner !== owner || info.mint !== TOKEN.mint || Number(info.tokenAmount.amount) !== units) {
      return { ok: false, reason: 'the approval does not match the mandate budget' };
    }
  }
  return { ok: true, slot: parsed.slot };
}

/**
 * Deliberately asks the token program to move more than the allowance, as a
 * compromised Guard would. The transaction is sent without simulation so that
 * the refusal lands on chain and can be shown on Explorer.
 * @returns {Promise<{signature: string|null, refused: boolean, error: string}>}
 */
export async function attemptOverspend(delegate, ownerAddress, toAddress, units, memo) {
  if (MOCK) {
    try {
      mockTransfer(delegate, toAddress, units, memo, ownerAddress);
      return { signature: null, refused: false, error: '' };
    } catch (error) {
      const ledger = readLedger();
      const signature = saveTx(ledger, { type: 'failed', from: ownerAddress, authority: delegate.publicKey.toBase58(), to: toAddress, units, memo, err: error.message });
      return { signature, refused: true, error: error.message };
    }
  }
  const conn = await devnet();
  const transaction = new Transaction();
  transaction.feePayer = delegate.publicKey;
  transaction.add(transferInstructions(delegate.publicKey, ownerAddress, toAddress, units).at(-1), memoIx(memo));
  transaction.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  transaction.sign(delegate);
  const signature = await conn.sendRawTransaction(transaction.serialize(), { skipPreflight: true });
  let err = null;
  try {
    err = (await conn.confirmTransaction(signature, 'confirmed')).value.err;
  } catch (thrown) {
    // web3.js throws the on-chain error object itself when the transaction failed.
    if (thrown && typeof thrown === 'object' && 'InstructionError' in thrown) err = thrown;
    else throw thrown;
  }
  if (!err) return { signature, refused: false, error: '' };
  // Token program error 1 is InsufficientFunds: for a delegate, more than its allowance.
  const custom = err.InstructionError?.[1]?.Custom;
  const error = custom === 1 ? 'spl-token InsufficientFunds (error 1): above the delegated allowance' : JSON.stringify(err);
  return { signature, refused: true, error };
}

/**
 * Reads a transaction back from the chain and checks it against what was agreed.
 * @param {string} signature
 * @param {{to: string, minUnits: number, memo?: string, from?: string}} expected
 * @returns {Promise<{ok: boolean, reason?: string, units?: number, from?: string, slot?: number}>}
 */
export async function verifyTransfer(signature, { to, minUnits, memo, from, authority, burnMint }) {
  if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) {
    return { ok: false, reason: 'not a transaction signature' };
  }
  let found; // { to, from, units, memos, slot }

  if (MOCK) {
    const tx = readLedger().txs[signature];
    if (!tx) return { ok: false, reason: 'transaction not found on Devnet' };
    if (tx.type && tx.type !== 'transfer') return { ok: false, reason: tx.type === 'failed' ? 'transaction failed on chain' : 'no transfer to the expected wallet' };
    found = { to: tx.to, from: tx.from, authority: tx.authority || tx.from, units: tx.units, memos: [tx.memo], slot: tx.slot, burned: tx.burned ? [tx.burned] : [] };
  } else {
    const conn = await devnet();
    let parsed = null;
    for (let attempt = 0; attempt < 5 && !parsed; attempt += 1) {
      parsed = await conn.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (!parsed) await new Promise((resolve) => setTimeout(resolve, 800));
    }
    if (!parsed) return { ok: false, reason: 'transaction not found on Devnet' };
    if (parsed.meta?.err) return { ok: false, reason: 'transaction failed on chain' };
    const instructions = parsed.transaction.message.instructions;
    const memos = instructions.filter((ix) => ix.program === 'spl-memo').map((ix) => String(ix.parsed));
    const burned = instructions.filter((ix) => ix.program === 'spl-token' && ix.parsed?.type === 'burnChecked').map((ix) => ix.parsed.info.mint);
    if (TOKEN) {
      const destination = tokenAccount(to, TOKEN.mint).toBase58();
      const transfer = instructions.find(
        (ix) => ix.program === PARSED_PROGRAM && ix.parsed?.type === 'transferChecked' && ix.parsed.info.destination === destination && ix.parsed.info.mint === TOKEN.mint,
      );
      if (!transfer) return { ok: false, reason: 'no token transfer to the expected wallet' };
      // "from" is the owner of the debited account (the wallet the money left), "authority" who signed for it.
      const keys = parsed.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
      const sourceIndex = keys.indexOf(transfer.parsed.info.source);
      const sourceOwner = (parsed.meta?.preTokenBalances || []).find((b) => b.accountIndex === sourceIndex)?.owner;
      const authority = transfer.parsed.info.authority || transfer.parsed.info.multisigAuthority;
      found = { to, from: sourceOwner || authority, authority, units: Number(transfer.parsed.info.tokenAmount.amount), memos, slot: parsed.slot, burned };
    } else {
      const transfer = instructions.find((ix) => ix.program === 'system' && ix.parsed?.type === 'transfer' && ix.parsed.info.destination === to);
      if (!transfer) return { ok: false, reason: 'no transfer to the expected wallet' };
      found = { to, from: transfer.parsed.info.source, authority: transfer.parsed.info.source, units: transfer.parsed.info.lamports, memos, slot: parsed.slot, burned };
    }
  }

  if (found.to !== to) return { ok: false, reason: 'no transfer to the expected wallet' };
  if (found.units < minUnits) return { ok: false, reason: 'transferred amount is too low' };
  if (from && found.from !== from) return { ok: false, reason: 'transfer came from an unexpected wallet' };
  if (authority && found.authority !== authority) return { ok: false, reason: 'transfer was signed by an unexpected key' };
  if (memo && !found.memos.includes(memo)) return { ok: false, reason: 'memo does not match the Payment Mandate' };
  if (burnMint && !found.burned.includes(burnMint)) return { ok: false, reason: 'the coupon NFT was not burned in this transaction' };
  return { ok: true, units: found.units, from: found.from, authority: found.authority, slot: found.slot };
}

// ---------------------------------------------------------------- coupon NFTs
// A coupon is a one-of-one SPL token (0 decimals, supply 1, mint authority
// dropped after the mint) held in the user's wallet. The user's wallet approves
// the Guard's key as delegate for that single token, so the Guard can burn it
// in the same transaction as the payment that redeems it, and only once.

/** BurnChecked of one coupon NFT from the owner's token account; `authority` is the owner or its delegate. */
function burnIx(ownerAddress, mint, authority) {
  return new TransactionInstruction({
    programId: COUPON_PROGRAM,
    keys: [
      { pubkey: tokenAccount(ownerAddress, mint, COUPON_PROGRAM), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(mint), isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([15]), u64(1), Buffer.from([0])]),
  });
}

/**
 * Mints a coupon NFT into `ownerAddress`. The Guard's key (`authority`) is the
 * mint authority and pays; the authority is removed in the same transaction, so
 * no second copy can ever exist.
 * @returns {Promise<{mint: string, signature: string}>}
 */
export async function mintCouponNft(authority, ownerAddress, memo) {
  const mint = Keypair.generate();
  if (MOCK) {
    const ledger = readLedger();
    ledger.nfts ||= {};
    const address = mint.publicKey.toBase58();
    ledger.nfts[address] = { owner: ownerAddress, delegate: null, burned: false, authority: authority.publicKey.toBase58() };
    return { mint: address, signature: saveTx(ledger, { type: 'nft_mint', from: authority.publicKey.toBase58(), to: ownerAddress, mint: address, units: 1, memo }) };
  }
  const conn = await devnet();
  const rent = await conn.getMinimumBalanceForRentExemption(82);
  const account = tokenAccount(ownerAddress, mint.publicKey, COUPON_PROGRAM);
  const transaction = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: authority.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: 82, programId: COUPON_PROGRAM }),
    // InitializeMint2: 0 decimals, the Guard's key as mint authority, no freeze authority.
    new TransactionInstruction({ programId: COUPON_PROGRAM, keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }], data: Buffer.concat([Buffer.from([20, 0]), authority.publicKey.toBuffer(), Buffer.from([0])]) }),
    new TransactionInstruction({
      programId: ATA_PROGRAM,
      keys: [
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: account, isSigner: false, isWritable: true },
        { pubkey: new PublicKey(ownerAddress), isSigner: false, isWritable: false },
        { pubkey: mint.publicKey, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: COUPON_PROGRAM, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([1]),
    }),
    // MintToChecked: exactly one token.
    new TransactionInstruction({
      programId: COUPON_PROGRAM,
      keys: [
        { pubkey: mint.publicKey, isSigner: false, isWritable: true },
        { pubkey: account, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([Buffer.from([14]), u64(1), Buffer.from([0])]),
    }),
    // SetAuthority(MintTokens -> none): the supply is fixed at one for good.
    new TransactionInstruction({
      programId: COUPON_PROGRAM,
      keys: [
        { pubkey: mint.publicKey, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([6, 0, 0]),
    }),
    memoIx(memo),
  );
  transaction.feePayer = authority.publicKey;
  const signature = await sendAndConfirmTransaction(conn, transaction, [authority, mint], { commitment: 'confirmed' });
  return { mint: mint.publicKey.toBase58(), signature };
}

/** The user's wallet approves `delegateAddress` to burn its one coupon NFT (ApproveChecked, amount 1). */
export async function approveCouponNft(owner, mint, delegateAddress, memo) {
  const ownerAddress = owner.publicKey.toBase58();
  if (MOCK) {
    const ledger = readLedger();
    const nft = ledger.nfts?.[mint];
    if (!nft || nft.owner !== ownerAddress || nft.burned) throw new Error('owner does not match (test ledger): no such coupon NFT in this wallet');
    nft.delegate = delegateAddress;
    return saveTx(ledger, { type: 'nft_approve', from: ownerAddress, delegate: delegateAddress, mint, units: 1, memo });
  }
  const conn = await devnet();
  const transaction = new Transaction().add(
    new TransactionInstruction({
      programId: COUPON_PROGRAM,
      keys: [
        { pubkey: tokenAccount(ownerAddress, mint, COUPON_PROGRAM), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(mint), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(delegateAddress), isSigner: false, isWritable: false },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([Buffer.from([13]), u64(1), Buffer.from([0])]),
    }),
    memoIx(memo),
  );
  transaction.feePayer = owner.publicKey;
  return sendAndConfirmTransaction(conn, transaction, [owner], { commitment: 'confirmed' });
}

/** Burns a coupon NFT on its own (used on the card rail, where no transfer happens on chain). */
export async function burnCouponNft(authority, ownerAddress, mint, memo) {
  if (MOCK) {
    const ledger = readLedger();
    mockBurnCheck(ledger, authority.publicKey.toBase58(), { mint, owner: ownerAddress });
    ledger.nfts[mint].burned = true;
    return saveTx(ledger, { type: 'nft_burn', from: ownerAddress, authority: authority.publicKey.toBase58(), mint, burned: mint, units: 0, memo });
  }
  const conn = await devnet();
  const transaction = new Transaction().add(burnIx(ownerAddress, mint, authority.publicKey), memoIx(memo));
  transaction.feePayer = authority.publicKey;
  return sendAndConfirmTransaction(conn, transaction, [authority], { commitment: 'confirmed' });
}

/** What the chain says about a coupon NFT in a wallet: still there, who may burn it, burned or not. */
export async function readCouponNft(ownerAddress, mint) {
  if (MOCK) {
    const nft = readLedger().nfts?.[mint];
    if (!nft) return { exists: false, amount: 0, delegate: null, burned: false };
    return { exists: true, amount: nft.burned || nft.owner !== ownerAddress ? 0 : 1, delegate: nft.delegate, burned: nft.burned };
  }
  const conn = await devnet();
  const supply = await conn.getTokenSupply(new PublicKey(mint)).catch(() => null);
  if (!supply) return { exists: false, amount: 0, delegate: null, burned: false };
  const info = (await conn.getParsedAccountInfo(tokenAccount(ownerAddress, mint, COUPON_PROGRAM), 'confirmed')).value?.data?.parsed?.info;
  return {
    exists: true,
    amount: Number(info?.tokenAmount?.amount || 0),
    delegate: info?.delegate || null,
    burned: Number(supply.value.amount) === 0,
  };
}

/** Checks that a transaction burned exactly this coupon NFT (used for a burn sent on its own). */
export async function verifyBurn(signature, mint) {
  if (MOCK) {
    const tx = readLedger().txs[signature];
    return tx && tx.burned === mint ? { ok: true, slot: tx.slot } : { ok: false, reason: 'the coupon NFT was not burned in this transaction' };
  }
  const conn = await devnet();
  const parsed = await conn.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (!parsed || parsed.meta?.err) return { ok: false, reason: 'transaction not found on Devnet' };
  const ok = parsed.transaction.message.instructions.some((ix) => ix.program === 'spl-token' && ix.parsed?.type === 'burnChecked' && ix.parsed.info.mint === mint);
  return ok ? { ok: true, slot: parsed.slot } : { ok: false, reason: 'the coupon NFT was not burned in this transaction' };
}
