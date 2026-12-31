#!/usr/bin/env node
/**
 * Measures real Stellar Protocol 30 CAP-0087 (ml_dsa_44_verify) Soroban resource metrics
 * directly in-process via @stellar/stellar-sdk (zero external CLI subprocesses).
 * Writes `docs/CAP0087_BENCHMARK.md`.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.join(root, "apps", "web");
const req = createRequire(path.join(webDir, "package.json"));
const {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
} = req("@stellar/stellar-sdk");
const { ml_dsa44 } = req("@noble/post-quantum/ml-dsa.js");

const cfg = {};
const envPath = path.join(webDir, ".env.local");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) cfg[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
}

const RPC = process.env.STELLAR_RPC_URL || cfg.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const PASS = Networks.TESTNET;
const CONTRACT_ID = process.env.NEXT_PUBLIC_ORBIT_CONTRACT_ID || cfg.NEXT_PUBLIC_ORBIT_CONTRACT_ID || "";
const ORACLE = process.env.NEXT_PUBLIC_ORACLE_PROVIDER || cfg.NEXT_PUBLIC_ORACLE_PROVIDER || "";
const AGENT_SECRET = process.env.ORBIT_AGENT_SECRET || cfg.ORBIT_AGENT_SECRET || "";
const PQ_SEED_HEX = process.env.ORBIT_PQ_SEED_HEX || cfg.ORBIT_PQ_SEED_HEX || "";

if (!CONTRACT_ID || !ORACLE || !AGENT_SECRET) {
  throw new Error("Missing NEXT_PUBLIC_ORBIT_CONTRACT_ID, NEXT_PUBLIC_ORACLE_PROVIDER, or ORBIT_AGENT_SECRET");
}
if (!/^[0-9a-fA-F]{64}$/.test(PQ_SEED_HEX) || /^0{64}$/.test(PQ_SEED_HEX)) {
  throw new Error("ORBIT_PQ_SEED_HEX must be a valid non-zero 64-character hex string");
}

const AGENT = Keypair.fromSecret(AGENT_SECRET);
const PQ_SEED = Buffer.from(PQ_SEED_HEX, "hex");
const server = new rpc.Server(RPC);

const sc = {
  addr: (a) => new Address(a).toScVal(),
  u32: (n) => nativeToScVal(n, { type: "u32" }),
  u64: (n) => nativeToScVal(BigInt(n), { type: "u64" }),
  i128: (n) => nativeToScVal(BigInt(n), { type: "i128" }),
  bool: (b) => nativeToScVal(b, { type: "bool" }),
  bytes: (b) => nativeToScVal(Buffer.from(b), { type: "bytes" }),
};

const sha256 = (d) => new Uint8Array(hash(typeof d === "string" ? Buffer.from(d) : Buffer.from(d)));

function attestationMessage(id, requestHash, responseHash, latencyMs, ok) {
  const scAddr = new Address(CONTRACT_ID).toScVal();
  const addrXdr = new Uint8Array(typeof scAddr.toXdr === "function" ? scAddr.toXdr() : scAddr.toXDR());
  const out = new Uint8Array(6 + 32 + addrXdr.length + 8 + 32 + 32 + 4 + 1);
  const v = new DataView(out.buffer);
  let off = 0;
  out.set(new TextEncoder().encode("ORBIT2"), off); off += 6;
  out.set(sha256(PASS), off); off += 32;
  out.set(addrXdr, off); off += addrXdr.length;
  v.setBigUint64(off, id, false); off += 8;
  out.set(requestHash, off); off += 32;
  out.set(responseHash, off); off += 32;
  v.setUint32(off, latencyMs >>> 0, false); off += 4;
  out[off] = ok ? 1 : 0;
  return out;
}

/** Decode Soroban resources directly from envelope XDR in-process (@stellar/stellar-sdk v17 / js-xdr v5). */
function decodeTxResources(envelopeXdr) {
  const get = (obj, k) => (typeof obj?.[k] === "function" ? obj[k]() : obj?.[k]);
  const v1 = get(envelopeXdr, "v1");
  const tx = get(v1, "tx");
  const ext = get(tx, "ext");
  const sorobanData = get(ext, "sorobanData");
  const res = get(sorobanData, "resources");
  const instructions = Number(get(res, "instructions") ?? 0);
  const diskReadBytes = Number(get(res, "diskReadBytes") ?? get(res, "readBytes") ?? 0);
  const writeBytes = Number(get(res, "writeBytes") ?? 0);
  const resourceFeeRaw = get(sorobanData, "resourceFee");
  return {
    instructions,
    diskReadBytes,
    writeBytes,
    minResourceFeeStroops: Number(resourceFeeRaw?.toString?.() ?? resourceFeeRaw ?? 0),
  };
}

async function readLiveProvider() {
  const dummy = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
  const tx = new TransactionBuilder(dummy, { fee: "100000", networkPassphrase: PASS })
    .addOperation(new Contract(CONTRACT_ID).call("provider", sc.addr(ORACLE)))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  const rv = sim.result?.retval;
  return rv ? scValToNative(rv) : { price: 5_000_000n, max_latency_ms: 3500 };
}

async function simCall(method, args) {
  const acct = await server.getAccount(AGENT.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: PASS })
    .addOperation(new Contract(CONTRACT_ID).call(method, ...args))
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  return { method, source: "RPC simulation", ...decodeTxResources(prepared.toEnvelope()) };
}

async function execute(method, args) {
  const acct = await server.getAccount(AGENT.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: PASS })
    .addOperation(new Contract(CONTRACT_ID).call(method, ...args))
    .setTimeout(90)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(AGENT);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== "PENDING") throw new Error(JSON.stringify(sent));
  for (let i = 0; i < 40; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === "SUCCESS") return { hash: sent.hash, envelopeXdr: r.envelopeXdr, value: r.returnValue ? scValToNative(r.returnValue) : undefined };
    if (r.status === "FAILED") throw new Error(`failed ${sent.hash}`);
    await new Promise((x) => setTimeout(x, 1000));
  }
  throw new Error("timeout");
}

console.log(`Benchmarking v2.3 contract ${CONTRACT_ID} on Testnet...`);
const liveProv = await readLiveProvider();
const price = BigInt(liveProv.price);
const sla = Number(liveProv.max_latency_ms);
const reqHash = sha256(`bench-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`);
const respHash = sha256("bench-response-payload");

const lockArgs = [sc.addr(AGENT.publicKey()), sc.addr(ORACLE), sc.bytes(reqHash), sc.u32(120), sc.i128(price), sc.u32(sla)];
const sponsoredArgs = [sc.addr(AGENT.publicKey()), sc.addr(ORACLE), sc.bytes(reqHash), sc.u32(30), sc.i128(price), sc.u32(sla)];
const lockSim = await simCall("lock", lockArgs);
const sponsoredSim = await simCall("lock_sponsored", sponsoredArgs);
const lockRes = await execute("lock", lockArgs);
const escrowId = BigInt(lockRes.value);
const { secretKey } = ml_dsa44.keygen(new Uint8Array(PQ_SEED));
const msg = attestationMessage(escrowId, reqHash, respHash, 240, true);
const sig = ml_dsa44.sign(msg, secretKey, { context: new TextEncoder().encode("orbit-v2") });
const settleRes = await execute("settle", [sc.u64(escrowId), sc.bytes(respHash), sc.u32(240), sc.bool(true), sc.bytes(sig)]);
const settleMetrics = { method: "settle", source: "Confirmed on-chain TX", ...decodeTxResources(settleRes.envelopeXdr) };

const rows = [lockSim, sponsoredSim, settleMetrics];
const budgetPct = (n) => `${((n / 100_000_000) * 100).toFixed(2)}%`;
const fmtXlm = (s) => `${(s / 1e7).toFixed(5)} XLM`;

fs.mkdirSync(path.join(root, "docs"), { recursive: true });
const md = `# Stellar Protocol 30 — CAP-0087 \`ML-DSA-44\` Benchmark

Measured in-process via Soroban RPC envelope XDR against live Testnet v2.3 contract \`${CONTRACT_ID}\` on **${new Date().toISOString().slice(0, 10)}**.

- **Contract:** [${CONTRACT_ID}](https://stellar.expert/explorer/testnet/contract/${CONTRACT_ID})
- **Benchmark Lock TX:** [\`${lockRes.hash.slice(0, 16)}…\`](https://stellar.expert/explorer/testnet/tx/${lockRes.hash})
- **Benchmark Settle TX (Escrow #${escrowId}):** [\`${settleRes.hash.slice(0, 16)}…\`](https://stellar.expert/explorer/testnet/tx/${settleRes.hash})
- **Cryptographic Primitive:** NIST FIPS 204 \`ML-DSA-44\` (1,312 B public key, 2,420 B signature, \`orbit-v2\` context)
- **Soroban Tx CPU Budget Reference:** \`100,000,000\` instructions

| Entrypoint | Measurement | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---|---:|---:|---:|---:|---:|
${rows
  .map(
    (r) =>
      `| \`${r.method}()\` | ${r.source} | \`${r.instructions.toLocaleString("en-US")}\` | ${budgetPct(r.instructions)} | \`${r.diskReadBytes.toLocaleString("en-US")}\` | \`${r.writeBytes.toLocaleString("en-US")}\` | \`${r.minResourceFeeStroops.toLocaleString("en-US")}\` stroops (${fmtXlm(r.minResourceFeeStroops)}) |`
  )
  .join("\n")}

## Key Takeaway & Methodology
- \`lock()\` and \`lock_sponsored()\` figures come from \`prepareTransaction()\` RPC simulation; \`settle()\` comes from the confirmed on-chain TX envelope.
- \`lock_sponsored()\` carries a higher one-time resource fee because it initializes new persistent ledger entries (\`Escrow\`, \`PromoSplit\`, \`PromoUsed\`), whereas \`settle()\` updates existing entries.
- Native host-function verification (\`env.crypto().ml_dsa_44_verify\`) via **CAP-0087** executes a full post-quantum escrow settlement (persistent key lookup + ML-DSA-44 verification + snapshotted SLA check + encumbrance release + SAC transfer + 30-day core TTL bumps) in only **${budgetPct(settleMetrics.instructions)}** of a single transaction's CPU budget for **${fmtXlm(settleMetrics.minResourceFeeStroops)}** in resource fee.

Reproduce: \`node scripts/benchmark-cap0087.mjs\` (after \`node scripts/deploy-testnet.mjs\`).
`;

fs.writeFileSync(path.join(root, "docs", "CAP0087_BENCHMARK.md"), md);
console.log(md);
