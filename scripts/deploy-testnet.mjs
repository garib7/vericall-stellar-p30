#!/usr/bin/env node
/**
 * One-command Stellar Testnet deployment for Orbit Escrow v2.3.
 *   cd apps/web && npm ci && cd ../..
 *   node scripts/deploy-testnet.mjs
 * Builds WASM (with sanitized Cargo env), creates + funds 5 accounts (Friendbot), generates
 * ML-DSA-44 verifier key, deploys atomically via __constructor, registers 3 providers with
 * 100 XLM bonds and sponsor-isolated promo pools, then writes apps/web/.env.local +
 * .testnet_keys.json (atomic temp-rename, POSIX 0o600 + Windows icacls ACL restriction) and
 * deployments.testnet.json (public metadata only).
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
const { Asset, Contract, Keypair, Networks, StrKey, TransactionBuilder, Address, nativeToScVal, rpc } = req("@stellar/stellar-sdk");
const { ml_dsa44 } = req("@noble/post-quantum/ml-dsa.js");

const PASS = Networks.TESTNET;
const RPC = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const server = new rpc.Server(RPC);

function buildEnvAllowlist(extra = {}) {
  const keys = [
    "PATH", "PATHEXT", "HOME", "USERPROFILE", "USERNAME", "SystemRoot", "TEMP", "TMP",
    "CARGO_HOME", "RUSTUP_HOME", "CARGO_TARGET_DIR", "RUSTFLAGS",
    "STELLAR_CLI_VERSION", "SSL_CERT_FILE", "SSL_CERT_DIR",
  ];
  const out = {};
  for (const k of keys) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return { ...out, ...extra };
}

const sh = (cmd, args, cwd = root, extraEnv = {}) =>
  execFileSync(cmd, args, {
    cwd,
    env: buildEnvAllowlist(extraEnv),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();

function writeSecretFile(filePath, content) {
  // Back up previous file if present so prior Testnet bonds/keys are never silently lost
  if (fs.existsSync(filePath)) {
    const bak = `${filePath}.bak-${Date.now()}`;
    fs.copyFileSync(filePath, bak);
    applyAcl(bak);
  }
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  applyAcl(filePath);
}

function applyAcl(filePath) {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
  if (process.platform === "win32") {
    try {
      const principal = execFileSync("whoami", [], { encoding: "utf8" }).trim() || process.env.USERNAME;
      if (principal) {
        execFileSync(
          "icacls",
          [filePath, "/inheritance:r", "/grant:r", `${principal}:(R,W)`],
          { stdio: "ignore" }
        );
      }
    } catch {
      console.warn(`  warning: could not tighten Windows ACL on ${path.basename(filePath)}`);
    }
  }
}

async function fund(label) {
  const kp = Keypair.random();
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`friendbot ${label}: HTTP ${r.status}`);
      console.log(`  funded ${label}: ${kp.publicKey()}`);
      return kp;
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

async function invoke(kp, contractId, method, args) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const acct = await server.getAccount(kp.publicKey());
      const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: PASS })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(90)
        .build();
      const prepared = await server.prepareTransaction(tx);
      prepared.sign(kp);
      const sent = await server.sendTransaction(prepared);
      if (sent.status !== "PENDING") throw new Error(JSON.stringify(sent));
      for (let i = 0; i < 40; i++) {
        try {
          const r = await server.getTransaction(sent.hash);
          if (r.status === "SUCCESS") return sent.hash;
          if (r.status === "FAILED") throw new Error(`failed ${sent.hash}`);
        } catch (pollErr) {
          if (String(pollErr?.message || "").startsWith("failed ")) throw pollErr;
        }
        await new Promise((x) => setTimeout(x, 1000));
      }
      throw new Error(`timeout waiting for ${sent.hash}`);
    } catch (e) {
      lastErr = e;
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr;
}

const addr = (a) => new Address(a).toScVal();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const u32 = (n) => nativeToScVal(n, { type: "u32" });

console.log("1/6 build contract (v2.3)");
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
const custom = await fund("custom-provider");

console.log("3/6 post-quantum verifier key (ML-DSA-44)");
const seedHex = crypto.randomBytes(32).toString("hex");
const { publicKey } = ml_dsa44.keygen(new Uint8Array(Buffer.from(seedHex, "hex")));
const pkHex = Buffer.from(publicKey).toString("hex");
const sac = Asset.native().contractId(PASS);

console.log("4/6 atomic deploy with __constructor");
const rawDeployOut = sh(
  "stellar",
  [
    "contract",
    "deploy",
    "--wasm",
    wasm,
    "--source-account",
    admin.publicKey(),
    "--rpc-url",
    RPC,
    "--network-passphrase",
    PASS,
    "--",
    "--admin",
    admin.publicKey(),
    "--token",
    sac,
    "--pq_key",
    pkHex,
  ],
  root,
  { STELLAR_SIGN_WITH_KEY: admin.secret() }
);
const contractId = rawDeployOut.split(/\s+/).find((tok) => StrKey.isValidContract(tok));
if (!contractId) {
  throw new Error(`Could not extract valid contract ID from deploy output: ${rawDeployOut.slice(0, 200)}`);
}
console.log(`  contract ${contractId}`);

console.log("5/6 register 3 providers (oracle, weather, custom sandbox) + fund sponsor-isolated promo pools");
const bond = 1_000_000_000; // 100 XLM bond per provider (resilient for live judging)
const txO = await invoke(oracle, contractId, "register_provider", [addr(oracle.publicKey()), i128(5_000_000), u32(3500), i128(bond)]);
const txW = await invoke(weather, contractId, "register_provider", [addr(weather.publicKey()), i128(3_500_000), u32(5000), i128(bond)]);
const txC = await invoke(custom, contractId, "register_provider", [addr(custom.publicKey()), i128(2_500_000), u32(5000), i128(bond)]);
const txPromoO = await invoke(oracle, contractId, "fund_promo", [addr(oracle.publicKey()), addr(oracle.publicKey()), i128(400_000_000), u32(20)]);
const txPromoW = await invoke(weather, contractId, "fund_promo", [addr(weather.publicKey()), addr(weather.publicKey()), i128(350_000_000), u32(20)]);
const txPromoC = await invoke(custom, contractId, "fund_promo", [addr(custom.publicKey()), addr(custom.publicKey()), i128(250_000_000), u32(20)]);

console.log("6/6 write config (atomic temp-rename + POSIX 0600 / Windows icacls ACL)");
const env = [
  `NEXT_PUBLIC_ORBIT_CONTRACT_ID=${contractId}`,
  `NEXT_PUBLIC_XLM_SAC=${sac}`,
  `NEXT_PUBLIC_ORACLE_PROVIDER=${oracle.publicKey()}`,
  `NEXT_PUBLIC_WEATHER_PROVIDER=${weather.publicKey()}`,
  `NEXT_PUBLIC_CUSTOM_PROVIDER=${custom.publicKey()}`,
  `ORBIT_ADMIN_SECRET=${admin.secret()}`,
  `ORBIT_AGENT_SECRET=${agent.secret()}`,
  `ORBIT_PQ_SEED_HEX=${seedHex}`,
  "",
].join("\n");
writeSecretFile(path.join(webDir, ".env.local"), env);
writeSecretFile(
  path.join(root, ".testnet_keys.json"),
  JSON.stringify(
    { admin: admin.secret(), agent: agent.secret(), oracle: oracle.secret(), weather: weather.secret(), custom: custom.secret() },
    null,
    2
  )
);
fs.writeFileSync(
  path.join(root, "deployments.testnet.json"),
  JSON.stringify(
    {
      network: "testnet",
      protocol: 30,
      version: "v2.3-hardened",
      contractId,
      nativeXlmSac: sac,
      admin: admin.publicKey(),
      agent: agent.publicKey(),
      providers: {
        oracle: oracle.publicKey(),
        weather: weather.publicKey(),
        custom: custom.publicKey(),
      },
      registerTx: {
        oracle: txO,
        weather: txW,
        custom: txC,
        promoOracle: txPromoO,
        promoWeather: txPromoW,
        promoCustom: txPromoC,
      },
      pqPublicKeySha256: crypto.createHash("sha256").update(publicKey).digest("hex"),
      deployedAt: new Date().toISOString(),
    },
    null,
    2
  ) + "\n"
);
console.log(`\nDONE. https://stellar.expert/explorer/testnet/contract/${contractId}`);
