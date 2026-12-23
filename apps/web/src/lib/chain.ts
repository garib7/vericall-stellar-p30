import {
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

export const NETWORK_PASSPHRASE = Networks.TESTNET;
export const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
export const CONTRACT_ID = process.env.NEXT_PUBLIC_ORBIT_CONTRACT_ID || "";
export const XLM_SAC = process.env.NEXT_PUBLIC_XLM_SAC || "";
export const server = () => new rpc.Server(RPC_URL);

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
  next.finally(() => {
    if (signerQueues.get(pubKey) === next) signerQueues.delete(pubKey);
  }).catch(() => {});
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
  if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
  for (let i = 0; i < 40; i++) {
    const r = await s.getTransaction(sent.hash);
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

/** Build -> simulate -> sign -> submit -> wait, serialized per signer with automatic 1x tx_bad_seq retry. */
export async function invoke(
  signer: Keypair,
  method: string,
  args: xdr.ScVal[],
  contractId = CONTRACT_ID
): Promise<TxResult> {
  return enqueueBySigner(signer.publicKey(), async () => {
    try {
      return await invokeOnce(signer, method, args, contractId);
    } catch (e) {
      const msg = (e as Error).message || "";
      if (msg.includes("txBadSeq") || msg.includes("tx_bad_seq")) {
        await new Promise((r) => setTimeout(r, 800));
        return await invokeOnce(signer, method, args, contractId);
      }
      throw e;
    }
  });
}

/** Read-only call through simulation. */
export async function read(method: string, args: xdr.ScVal[], contractId = CONTRACT_ID): Promise<unknown> {
  const s = server();
  const kp = Keypair.random();
  const secret = process.env.ORBIT_AGENT_SECRET;
  const pub = secret ? Keypair.fromSecret(secret).publicKey() : kp.publicKey();
  const account = await s.getAccount(pub);
  const tx = new TransactionBuilder(account, { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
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

/** Map Soroban contract error codes to clear human descriptions. */
export function explainContractError(raw: string): string {
  if (raw.includes("Error(Contract, #9)")) return "BudgetExceeded (#9): call price exceeds payer SpendGuard cap.";
  if (raw.includes("Error(Contract, #10)")) return "Paused (#10): provider is halted by the admin kill-switch.";
  if (raw.includes("Error(Contract, #11)")) return "BondTooLow (#11): provider unencumbered bond cannot cover 2x SLA slash.";
  if (raw.includes("Error(Contract, #12)")) return "PriceSlippage (#12): provider price exceeds caller max_price guard.";
  if (raw.includes("Error(Contract, #13)")) return "PromoExhausted (#13): sponsored free-trial pool is empty.";
  if (raw.includes("Error(Contract, #14)")) return "PromoLimitReached (#14): this wallet has used its free-trial quota.";
  if (raw.includes("Error(Crypto, InvalidInput)")) return "ML-DSA-44 verification failed on-chain (Error(Crypto, InvalidInput)).";
  return raw;
}
