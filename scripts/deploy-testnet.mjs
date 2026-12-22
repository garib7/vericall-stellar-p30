#!/usr/bin/env node
/**
 * One-command Stellar Testnet deployment for Orbit Escrow.
 *   node scripts/deploy-testnet.mjs
 * Builds the WASM, creates + funds accounts (Friendbot), generates an ML-DSA-44 verifier key,
 * deploys + initializes the contract, registers two providers with bonds,
 * then writes apps/web/.env.local and deployments.testnet.json (public data only).
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.join(root, "apps", "web");
const req = createRequire(path.join(webDir, "package.json"));
const { Asset, Contract, Keypair, Networks, TransactionBuilder, Address, nativeToScVal, rpc } = req("@stellar/stellar-sdk");
const { ml_dsa44 } = req("@noble/post-quantum/ml-dsa.js");

const PASS = Networks.TESTNET;
const RPC = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const server = new rpc.Server(RPC);
const sh = (cmd, args, cwd = root) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

async function fund(label) {
  const kp = Keypair.random();
  const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!r.ok) throw new Error(`friendbot ${label}: ${r.status}`);
  console.log(`  funded ${label}: ${kp.publicKey()}`);
  return kp;
}

async function invoke(kp, contractId, method, args) {
  const acct = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: PASS })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(90)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(JSON.stringify(sent.errorResult));
  for (let i = 0; i < 40; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === "SUCCESS") return sent.hash;
    if (r.status === "FAILED") throw new Error(`failed ${sent.hash}`);
    await new Promise((x) => setTimeout(x, 1000));
  }
  throw new Error("timeout");
}

const addr = (a) => new Address(a).toScVal();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const u32 = (n) => nativeToScVal(n, { type: "u32" });

console.log("1/6 build contract");
const contractDir = path.join(root, "contracts", "orbit-escrow");
sh("stellar", ["contract", "build"], contractDir);
const wasmCandidates = [
  path.join(process.env.CARGO_TARGET_DIR || path.join(contractDir, "target"), "wasm32v1-none", "release", "orbit_escrow.wasm"),
  path.join(contractDir, "target", "wasm32v1-none", "release", "orbit_escrow.wasm"),
];
const wasm = wasmCandidates.find((p) => fs.existsSync(p));
if (!wasm) throw new Error("wasm not found");
console.log(`  ${wasm} (${fs.statSync(wasm).size} bytes)`);

console.log("2/6 accounts");
const admin = await fund("admin");
const agent = await fund("agent");
const oracle = await fund("oracle-provider");
const weather = await fund("weather-provider");

console.log("3/6 post-quantum verifier key (ML-DSA-44)");
const seedHex = crypto.randomBytes(32).toString("hex");
const { publicKey } = ml_dsa44.keygen(new Uint8Array(Buffer.from(seedHex, "hex")));

console.log("4/6 deploy");
const contractId = sh("stellar", ["contract", "deploy", "--wasm", wasm, "--source-account", admin.secret(), "--network", "testnet"]).split(/\s+/).pop();
console.log(`  contract ${contractId}`);
const sac = Asset.native().contractId(PASS);

console.log("5/6 init + register providers + fund promo pools");
await invoke(admin, contractId, "init", [addr(admin.publicKey()), addr(sac), nativeToScVal(Buffer.from(publicKey), { type: "bytes" })]);
const bond = 500_000_000; // 50 XLM
const txO = await invoke(oracle, contractId, "register_provider", [addr(oracle.publicKey()), i128(5_000_000), u32(3500), i128(bond)]);
const txW = await invoke(weather, contractId, "register_provider", [addr(weather.publicKey()), i128(3_500_000), u32(5000), i128(bond)]);
const txPromoO = await invoke(oracle, contractId, "fund_promo", [addr(oracle.publicKey()), addr(oracle.publicKey()), i128(200_000_000), u32(2)]);
const txPromoW = await invoke(weather, contractId, "fund_promo", [addr(weather.publicKey()), addr(weather.publicKey()), i128(140_000_000), u32(2)]);

console.log("6/6 write config");
const env = [
  `NEXT_PUBLIC_ORBIT_CONTRACT_ID=${contractId}`,
  `NEXT_PUBLIC_XLM_SAC=${sac}`,
  `NEXT_PUBLIC_ORACLE_PROVIDER=${oracle.publicKey()}`,
  `NEXT_PUBLIC_WEATHER_PROVIDER=${weather.publicKey()}`,
  `ORBIT_ADMIN_SECRET=${admin.secret()}`,
  `ORBIT_AGENT_SECRET=${agent.secret()}`,
  `ORBIT_PQ_SEED_HEX=${seedHex}`,
  "",
].join("\n");
fs.writeFileSync(path.join(webDir, ".env.local"), env);
fs.writeFileSync(path.join(root, ".testnet_keys.json"), JSON.stringify({ admin: admin.secret(), agent: agent.secret(), oracle: oracle.secret(), weather: weather.secret() }, null, 2));
fs.writeFileSync(
  path.join(root, "deployments.testnet.json"),
  JSON.stringify(
    {
      network: "testnet",
      protocol: 30,
      version: "v2-hardened",
      contractId,
      nativeXlmSac: sac,
      admin: admin.publicKey(),
      agent: agent.publicKey(),
      providers: { oracle: oracle.publicKey(), weather: weather.publicKey() },
      registerTx: { oracle: txO, weather: txW, promoOracle: txPromoO, promoWeather: txPromoW },
      pqPublicKeySha256: crypto.createHash("sha256").update(publicKey).digest("hex"),
      deployedAt: new Date().toISOString(),
    },
    null,
    2
  ) + "\n"
);
console.log(`\nDONE. https://stellar.expert/explorer/testnet/contract/${contractId}`);
