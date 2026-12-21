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

/** Build -> simulate -> sign -> submit -> wait. Throws with the simulator/host error text on rejection. */
export async function invoke(
  signer: Keypair,
  method: string,
  args: xdr.ScVal[],
  contractId = CONTRACT_ID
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

/** Read-only call through simulation. */
export async function read(method: string, args: xdr.ScVal[], contractId = CONTRACT_ID): Promise<unknown> {
  const s = server();
  const kp = Keypair.random();
  // simulation needs an existing account; use the agent key if configured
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
