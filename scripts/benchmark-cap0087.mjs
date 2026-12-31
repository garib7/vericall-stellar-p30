#!/usr/bin/env node
/**
 * Measures real Stellar Protocol 30 CAP-0087 (ml_dsa_44_verify) Soroban resource metrics
 * via Soroban RPC + `stellar xdr decode` against the deployed v2.2 Testnet contract.
 * Writes `docs/CAP0087_BENCHMARK.md`.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.join(root, "apps", "web");
const req = createRequire(path.join(webDir, "package.json"));
const {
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

// Parse only the keys needed into a local config object (never pollute process.env for child processes)
const cfg = {};
for (const line of fs.readFileSync(path.join(webDir, ".env.local"), "utf8").split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) cfg[m[1]] = m[2].trim();
}

const RPC = process.env.STELLAR_RPC_URL || cfg.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const PASS = Networks.TESTNET;
const CONTRACT_ID = process.env.NEXT_PUBLIC_ORBIT_CONTRACT_ID || cfg.NEXT_PUBLIC_ORBIT_CONTRACT_ID;
const ORACLE = process.env.NEXT_PUBLIC_ORACLE_PROVIDER || cfg.NEXT_PUBLIC_ORACLE_PROVIDER;
const AGENT_SECRET = process.env.ORBIT_AGENT_SECRET || cfg.ORBIT_AGENT_SECRET;
const PQ_SEED_HEX = process.env.ORBIT_PQ_SEED_HEX || cfg.ORBIT_PQ_SEED_HEX || "";
if (!/^[0-9a-fA-F]{64}$/.test(PQ_SEED_HEX)) {
  throw new Error("ORBIT_PQ_SEED_HEX must be a valid 64-character hex string");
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
  const addrXdr = new Uint8Array(new Address(CONTRACT_ID).toScVal().toXDR());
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

function decodeTxResources(envelopeXdr) {
  const b64 = envelopeXdr.toXDR("base64");
  // Sanitized child environment: pass only PATH / SystemRoot, never secrets
  const dec = execFileSync(
    "stellar",
    ["xdr", "decode", "--type", "TransactionEnvelope", "--input", "single-base64", "--output", "json"],
    {
      input: b64,
      encoding: "utf8",
      env: { PATH: process.env.PATH || "", SystemRoot: process.env.SystemRoot || "" },
    }
  );
  const j = JSON.parse(dec);
  const res = j.tx.tx.ext.v1.resources;
  const resourceFee = Number(j.tx.tx.ext.v1.resource_fee || 0);
  return {
    instructions: Number(res.instructions),
    diskReadBytes: Number(res.disk_read_bytes),
    writeBytes: Number(res.write_bytes),
    minResourceFeeStroops: resourceFee,
  };
}

async function simCall(method, args) {
  const acct = await server.getAccount(AGENT.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: PASS })
    .addOperation(new Contract(CONTRACT_ID).call(method, ...args))
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  const metrics = decodeTxResources(prepared.toEnvelope());
  return { method, ...metrics };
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

console.log(`Benchmarking v2.2 contract ${CONTRACT_ID} on Testnet...`);
const reqHash = sha256(`bench-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`);
const respHash = sha256("bench-response-payload");

// v2.2: lock and lock_sponsored take 6 args (added max_latency_ms slippage guard)
const lockArgs = [sc.addr(AGENT.publicKey()), sc.addr(ORACLE), sc.bytes(reqHash), sc.u32(120), sc.i128(5_000_000), sc.u32(3500)];
const lockSim = await simCall("lock", lockArgs);
const sponsoredSim = await simCall("lock_sponsored", lockArgs);
const lockRes = await execute("lock", lockArgs);
const escrowId = BigInt(lockRes.value);
const { secretKey } = ml_dsa44.keygen(new Uint8Array(PQ_SEED));
const msg = attestationMessage(escrowId, reqHash, respHash, 240, true);
const sig = ml_dsa44.sign(msg, secretKey, { context: new TextEncoder().encode("orbit-v2") });
const settleRes = await execute("settle", [sc.u64(escrowId), sc.bytes(respHash), sc.u32(240), sc.bool(true), sc.bytes(sig)]);
const settleMetrics = { method: "settle", ...decodeTxResources(settleRes.envelopeXdr) };

const rows = [lockSim, sponsoredSim, settleMetrics];
const budgetPct = (n) => `${((n / 100_000_000) * 100).toFixed(2)}%`;
const fmtXlm = (s) => `${(s / 1e7).toFixed(5)} XLM`;

const md = `# Stellar Protocol 30 — CAP-0087 \`ML-DSA-44\` Benchmark

Measured directly via Soroban RPC + \`stellar xdr decode\` against live Testnet v2.2 contract \`${CONTRACT_ID}\` on **${new Date().toISOString().slice(0, 10)}**.

- **Contract:** [${CONTRACT_ID}](https://stellar.expert/explorer/testnet/contract/${CONTRACT_ID})
- **Benchmark Lock TX:** [\`${lockRes.hash.slice(0, 16)}…\`](https://stellar.expert/explorer/testnet/tx/${lockRes.hash})
- **Benchmark Settle TX (Escrow #${escrowId}):** [\`${settleRes.hash.slice(0, 16)}…\`](https://stellar.expert/explorer/testnet/tx/${settleRes.hash})
- **Cryptographic Primitive:** NIST FIPS 204 \`ML-DSA-44\` (1,312 B public key, 2,420 B signature, \`orbit-v2\` context)
- **Soroban Tx CPU Budget Reference:** \`100,000,000\` instructions

| Entrypoint | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---:|---:|---:|---:|---:|
${rows
  .map(
    (r) =>
      `| \`${r.method}()\` | \`${r.instructions.toLocaleString("en-US")}\` | ${budgetPct(r.instructions)} | \`${r.diskReadBytes.toLocaleString("en-US")}\` | \`${r.writeBytes.toLocaleString("en-US")}\` | \`${r.minResourceFeeStroops.toLocaleString("en-US")}\` stroops (${fmtXlm(r.minResourceFeeStroops)}) |`
  )
  .join("\n")}

## Key Takeaway
Native host-function verification (\`env.crypto().ml_dsa_44_verify\`) via Stellar Protocol 30 **CAP-0087** executes a full post-quantum escrow settlement (versioned key lookup + ML-DSA-44 signature verification + snapshotted SLA check + bond encumbrance release + SAC token transfer + 30-day core TTL bumps) using only **${budgetPct(settleMetrics.instructions)}** of a single transaction's CPU budget for **${fmtXlm(settleMetrics.minResourceFeeStroops)}** in resource fee. Pure-WASM lattice verification inside a smart contract would typically exceed Soroban's instruction limit.
`;

fs.writeFileSync(path.join(root, "docs", "CAP0087_BENCHMARK.md"), md);
console.log(md);
