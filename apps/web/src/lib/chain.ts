import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export const NETWORK_PASSPHRASE =
  process.env.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
export const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
/** Public RPC URL safe to expose in /.well-known/x402 (never leaks private API-keyed STELLAR_RPC_URL). */
export const PUBLIC_RPC_URL =
  process.env.NEXT_PUBLIC_STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
export const CONTRACT_ID = process.env.NEXT_PUBLIC_ORBIT_CONTRACT_ID || "";
export const XLM_SAC = process.env.NEXT_PUBLIC_XLM_SAC || "";

/** Static valid Ed25519 zero account used strictly for read-only Soroban simulations (cuts RPC calls in half). */
const DUMMY_SIM_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

let cachedServer: rpc.Server | null = null;
export const server = () => {
  if (!cachedServer) cachedServer = new rpc.Server(RPC_URL);
  return cachedServer;
};

export const explorerTx = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerContract = (c: string) => `https://stellar.expert/explorer/testnet/contract/${c}`;

export const sc = {
  addr: (a: string) => new Address(a).toScVal(),
  u32: (n: number) => nativeToScVal(n, { type: "u32" }),
  u64: (n: bigint | number) => nativeToScVal(BigInt(n), { type: "u64" }),
  i128: (n: bigint | number) => nativeToScVal(BigInt(n), { type: "i128" }),
  bool: (b: boolean) => nativeToScVal(b, { type: "bool" }),
  bytes: (b: Uint8Array) => nativeToScVal(Buffer.from(b), { type: "bytes" }),
};

export interface TxResult {
  hash: string;
  value: unknown;
  ledger?: number;
}

/** Per-signer sequential queue prevents concurrent `tx_bad_seq` collisions on shared server wallets. */
const signerQueues = new Map<string, Promise<unknown>>();

function enqueueBySigner<T>(pubKey: string, task: () => Promise<T>): Promise<T> {
  const prev = signerQueues.get(pubKey) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  signerQueues.set(pubKey, next);
  next
    .finally(() => {
      if (signerQueues.get(pubKey) === next) signerQueues.delete(pubKey);
    })
    .catch(() => {});
  return next;
}

async function invokeOnce(
  signer: Keypair,
  method: string,
  args: xdr.ScVal[],
  contractId: string
): Promise<TxResult> {
  const s = server();
  const account = await s.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, { fee: "2000000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(90)
    .build();
  const prepared = await s.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await s.sendTransaction(prepared);
  if (sent.status !== "PENDING") {
    const detail = sent.status === "ERROR" ? JSON.stringify(sent.errorResult) : sent.status;
    throw new Error(`send failed (${sent.status}): ${detail}`);
  }
  for (let i = 0; i < 35; i++) {
    let r;
    try {
      r = await s.getTransaction(sent.hash);
    } catch {
      // Transient RPC network hiccup while polling — retry next tick rather than orphaning confirmed TX
      await new Promise((res) => setTimeout(res, 1000));
      continue;
    }
    if (r.status === "SUCCESS") {
      return {
        hash: sent.hash,
        value: r.returnValue ? scValToNative(r.returnValue) : undefined,
        ledger: r.ledger,
      };
    }
    if (r.status === "FAILED") throw new Error(`tx failed on-chain: ${sent.hash}`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`timeout waiting for ${sent.hash}`);
}

/** Build -> simulate -> sign -> submit -> wait, serialized per signer with backoff retries on tx_bad_seq / TRY_AGAIN_LATER. */
export async function invoke(
  signer: Keypair,
  method: string,
  args: xdr.ScVal[],
  contractId = CONTRACT_ID
): Promise<TxResult> {
  return enqueueBySigner(signer.publicKey(), async () => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await invokeOnce(signer, method, args, contractId);
      } catch (e) {
        lastErr = e;
        const msg = (e as Error).message || "";
        const retryable =
          msg.includes("txBadSeq") ||
          msg.includes("tx_bad_seq") ||
          msg.includes("TRY_AGAIN_LATER");
        if (!retryable || attempt === 2) throw e;
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1) + Math.floor(Math.random() * 250)));
      }
    }
    throw lastErr;
  });
}

/** Read-only Soroban call through simulation using a static dummy account (1 RPC call, zero secret dependency). */
export async function read(method: string, args: xdr.ScVal[], contractId = CONTRACT_ID): Promise<unknown> {
  const s = server();
  const dummyAccount = new Account(DUMMY_SIM_SOURCE, "0");
  const tx = new TransactionBuilder(dummyAccount, { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await s.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const rv = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  return rv ? scValToNative(rv) : undefined;
}

export async function ledgerNow(): Promise<number> {
  return (await server().getLatestLedger()).sequence;
}

export async function xlmBalance(account: string): Promise<bigint> {
  const v = await read("balance", [sc.addr(account)], XLM_SAC);
  return BigInt(v as bigint);
}

/** Map all Soroban Orbit Escrow contract error codes (#2..#18) & crypto traps to clear human descriptions. */
export function explainContractError(raw: string): string {
  if (raw.includes("Error(Contract, #2)")) return "NotInit (#2): contract is not initialized.";
  if (raw.includes("Error(Contract, #3)")) return "UnknownProvider (#3): provider is not registered.";
  if (raw.includes("Error(Contract, #4)")) return "UnknownEscrow (#4): escrow ID does not exist.";
  if (raw.includes("Error(Contract, #5)")) return "NotOpen (#5): escrow is already settled or reclaimed.";
  if (raw.includes("Error(Contract, #6)")) return "NotExpired (#6): escrow has not expired yet.";
  if (raw.includes("Error(Contract, #7)")) return "Expired (#7): escrow expired before settlement.";
  if (raw.includes("Error(Contract, #8)")) return "BadParams (#8): invalid call parameters or timeout bounds.";
  if (raw.includes("Error(Contract, #9)")) return "BudgetExceeded (#9): call price exceeds payer SpendGuard cap.";
  if (raw.includes("Error(Contract, #10)")) return "Paused (#10): provider is halted by kill-switch or self-pause.";
  if (raw.includes("Error(Contract, #11)")) return "BondTooLow (#11): provider unencumbered bond cannot cover 2x SLA slash (or 50% sponsored cap).";
  if (raw.includes("Error(Contract, #12)")) return "PriceSlippage (#12): provider price exceeds caller or admin max_price guard.";
  if (raw.includes("Error(Contract, #13)")) return "PromoExhausted (#13): sponsored free-trial pool is empty.";
  if (raw.includes("Error(Contract, #14)")) return "PromoLimitReached (#14): this wallet has used its free-trial quota.";
  if (raw.includes("Error(Contract, #15)")) return "Unauthorized (#15): caller is not authorized for this operation.";
  if (raw.includes("Error(Contract, #16)")) return "SlaSlippage (#16): provider max_latency_ms exceeds caller or admin SLA guard.";
  if (raw.includes("Error(Contract, #17)")) return "PqKeyRevoked (#17): post-quantum verifier key version was revoked.";
  if (raw.includes("Error(Contract, #18)")) return "SponsoredDisabled (#18): provider has disabled sponsored free trials.";
  if (raw.includes("Error(Crypto, InvalidInput)")) return "ML-DSA-44 verification failed on-chain (Error(Crypto, InvalidInput)).";
  return raw;
}
