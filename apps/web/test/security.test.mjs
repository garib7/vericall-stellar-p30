import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import https from "node:https";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Memo,
  Networks,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";

// REAL production module imports (Node 22.6+ --experimental-strip-types)
import {
  assertSafeHttpsUrl,
  getDotField,
  isPrivateIp,
  pinnedHttpsGet,
} from "../src/lib/ssrf.ts";
import { asFiniteNumber, clampDrift, finish } from "../src/lib/providers.ts";
import { attestationMessage, isValidHex32, pqKeypair, unhex32 } from "../src/lib/pq.ts";
import { extractClientIp, parseStrictPositiveU64 } from "../src/lib/http.ts";
import { assertOrbitLockTx } from "../src/lib/xdr-guard.ts";

test("SSRF isPrivateIp blocks IPv4 private/metadata/6to4, IPv6-hex mapped, RFC2765, NAT64, Teredo & site-local", () => {
  const blocked = [
    "127.0.0.1", "10.0.0.1", "172.16.5.1", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "192.88.99.1", "0.0.0.0", "224.0.0.1", "::1", "::",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:0:127.0.0.1",
    "::ffff:0:7f00:1", "64:ff9b::127.0.0.1", "64:ff9b:1::1", "2001::1",
    "2001:db8::1", "2001:2::1", "2001:10::1", "2001:20::1", "2002:7f00:1::1",
    "100::1", "fe80::1", "fec0::1", "fc00::1", "ff02::1", "not-an-ip",
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateIp(ip), true, `expected ${ip} to be blocked`);
  }

  const allowed = ["1.1.1.1", "8.8.8.8", "104.18.32.7", "2606:4700:4700::1111", "::ffff:0101:0101"];
  for (const ip of allowed) {
    assert.equal(isPrivateIp(ip), false, `expected ${ip} to be allowed`);
  }
});

test("assertSafeHttpsUrl blocks http, non-443 ports, credentials, trailing-dot localhost/internal & private DNS", async () => {
  await assert.rejects(() => assertSafeHttpsUrl("http://open.er-api.com/v6/latest/USD"), /Only https/);
  await assert.rejects(() => assertSafeHttpsUrl("https://user:pass@open.er-api.com/"), /Credentials/);
  await assert.rejects(() => assertSafeHttpsUrl("https://open.er-api.com:8443/"), /port 443/);
  await assert.rejects(() => assertSafeHttpsUrl("https://localhost./"), /Local\/internal/);
  await assert.rejects(() => assertSafeHttpsUrl("https://metadata.google.internal./"), /Local\/internal/);
  await assert.rejects(() => assertSafeHttpsUrl("https://169.254.169.254/latest/meta-data"), /Private IP/);
  await assert.rejects(
    () => assertSafeHttpsUrl("https://rebind.example.com/", async () => [{ address: "127.0.0.1" }]),
    /is private/
  );
  const ok = await assertSafeHttpsUrl("https://api.example.com/v1", async () => [{ address: "93.184.216.34" }]);
  assert.deepEqual(ok.resolvedIps, ["93.184.216.34"]);
});

test("pinnedHttpsGet enforces redirect refusal, byte cap, and strict wall-clock Slowloris timeout", async (t) => {
  let key, cert;
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-tls-"));
    const keyPath = path.join(tmp, "k.pem");
    const certPath = path.join(tmp, "c.pem");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost"],
      { stdio: "ignore" }
    );
    key = fs.readFileSync(keyPath);
    cert = fs.readFileSync(certPath);
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    t.skip("openssl not available to generate ephemeral test cert");
    return;
  }

  const srv = https.createServer({ key, cert }, (req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    } else if (req.url === "/redir") {
      res.writeHead(302, { location: "https://127.0.0.1/secret" });
      res.end();
    } else if (req.url === "/big") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("A".repeat(512));
    } else if (req.url === "/slow") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
      const iv = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write(" ");
      }, 60);
      res.on("close", () => clearInterval(iv));
      req.on("close", () => clearInterval(iv));
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });

  const opts = { port, rejectUnauthorized: false, maxBytes: 128, timeoutMs: 250 };
  const ok = await pinnedHttpsGet(new URL("https://example.test/ok"), "127.0.0.1", opts);
  assert.equal(ok.status, 200);
  assert.equal(ok.text, '{"ok":true}');

  await assert.rejects(
    () => pinnedHttpsGet(new URL("https://example.test/redir"), "127.0.0.1", opts),
    /Redirects are not allowed/
  );
  await assert.rejects(
    () => pinnedHttpsGet(new URL("https://example.test/big"), "127.0.0.1", opts),
    /exceeded 128 bytes/
  );
  await assert.rejects(
    () => pinnedHttpsGet(new URL("https://example.test/slow"), "127.0.0.1", opts),
    /wall-clock timeout|timed out/
  );
  srv.closeAllConnections?.();
});

test("getDotField rejects prototype traversal keys", () => {
  const obj = { rates: { TRY: 38.5 } };
  assert.equal(getDotField(obj, "rates.TRY"), 38.5);
  assert.equal(getDotField(obj, "constructor.prototype"), undefined);
  assert.equal(getDotField(obj, "__proto__.toString"), undefined);
  assert.equal(getDotField(obj, "rates.toString"), undefined);
});

test("asFiniteNumber rejects coercions; finish() supports relative maxSpreadPct for volatile BTC", () => {
  assert.equal(asFiniteNumber(42.5, "ok"), 42.5);
  assert.equal(asFiniteNumber(" 91234.5 ", "ok"), 91234.5);
  for (const bad of [null, undefined, "", "   ", false, true, [], {}, NaN, Infinity, -Infinity]) {
    assert.throws(() => asFiniteNumber(bad, "test"), /invalid|non-finite/);
  }

  const out = finish("weather", "°C", 3, 3, [
    { source: "A", value: 12 },
    { source: "B", value: 12.2 },
    { source: "C", value: Number.NaN },
  ]);
  assert.equal(out.sources_ok, 2);
  assert.equal(out.quality_ok, false);

  // $250 spread on $95,000 BTC (0.26%) passes 0.5% relative spread guard
  const btc = finish(
    "oracle",
    "USD/BTC",
    3,
    150,
    [
      { source: "A", value: 94900 },
      { source: "B", value: 95000 },
      { source: "C", value: 95150 },
    ],
    { maxSpreadPct: 0.005 }
  );
  assert.equal(btc.quality_ok, true);

  assert.equal(clampDrift(999), 50);
  assert.equal(clampDrift(-999), -50);
  assert.equal(clampDrift(Number.NaN), 0);
});

test("pq validation enforces non-zero 64-hex seed, u64 id, uint32 latencyMs, and C... contract address", () => {
  assert.equal(isValidHex32("a".repeat(64)), true);
  assert.equal(isValidHex32("z".repeat(64)), false);
  assert.throws(() => unhex32("deadbeef"), /64-character/);

  const prev = process.env.ORBIT_PQ_SEED_HEX;
  process.env.ORBIT_PQ_SEED_HEX = "0".repeat(64);
  assert.throws(() => pqKeypair(), /non-zero/);
  if (prev === undefined) delete process.env.ORBIT_PQ_SEED_HEX;
  else process.env.ORBIT_PQ_SEED_HEX = prev;

  const cId = "CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK";
  const h = new Uint8Array(32).fill(7);
  const msg = attestationMessage({ id: 1n, requestHash: h, responseHash: h, latencyMs: 120, ok: true, contractId: cId });
  assert.equal(msg.length, 155);

  assert.throws(
    () => attestationMessage({ id: 1n, requestHash: h, responseHash: h, latencyMs: Number.NaN, ok: true, contractId: cId }),
    /uint32/
  );
  assert.throws(
    () => attestationMessage({ id: -1n, requestHash: h, responseHash: h, latencyMs: 100, ok: true, contractId: cId }),
    /u64/
  );
  assert.throws(
    () => attestationMessage({ id: 1n, requestHash: h, responseHash: h, latencyMs: 100, ok: true, contractId: Keypair.random().publicKey() }),
    /C\.\.\./
  );
});

test("http helpers: parseStrictPositiveU64 and spoof-resistant extractClientIp", () => {
  assert.equal(parseStrictPositiveU64("42"), 42n);
  assert.equal(parseStrictPositiveU64(7), 7n);
  assert.equal(parseStrictPositiveU64(true), null);
  assert.equal(parseStrictPositiveU64(false), null);
  assert.equal(parseStrictPositiveU64(0), null);
  assert.equal(parseStrictPositiveU64(-5), null);
  assert.equal(parseStrictPositiveU64("1.5"), null);
  assert.equal(parseStrictPositiveU64("18446744073709551616"), null);

  const reqSpoof = new Request("https://example.test", {
    headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.9" },
  });
  assert.equal(extractClientIp(reqSpoof), "203.0.113.9");

  const reqVercel = new Request("https://example.test", {
    headers: { "x-vercel-forwarded-for": "198.51.100.7", "x-forwarded-for": "1.2.3.4" },
  });
  assert.equal(extractClientIp(reqVercel), "198.51.100.7");
});

test("assertOrbitLockTx validates ALL 6 args, ScVal types, payer==source, fee ceiling, memo, signatures & sponsored timeout", () => {
  const contractId = "CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK";
  const otherContract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const payer = Keypair.random();
  const otherSigner = Keypair.random();
  const oracle = Keypair.random().publicKey();
  const rogue = Keypair.random().publicKey();
  const reqHash = crypto.randomBytes(32);
  const reqHashHex = reqHash.toString("hex");

  const buildXdr = (opts = {}) => {
    const {
      cid = contractId,
      fn = "lock",
      source = payer,
      payerAddr = payer.publicKey(),
      prov = oracle,
      timeout = fn === "lock_sponsored" ? 30 : 120,
      maxPrice = 5_000_000n,
      maxLatencyMs = 3500,
      fee = "100000",
      memo = null,
      sign = true,
      reqHashArg = nativeToScVal(reqHash, { type: "bytes" }),
    } = opts;
    const acct = new Account(source.publicKey(), "1");
    let b = new TransactionBuilder(acct, { fee, networkPassphrase: Networks.TESTNET })
      .addOperation(
        new Contract(cid).call(
          fn,
          new Address(payerAddr).toScVal(),
          new Address(prov).toScVal(),
          reqHashArg,
          nativeToScVal(timeout, { type: "u32" }),
          nativeToScVal(maxPrice, { type: "i128" }),
          nativeToScVal(maxLatencyMs, { type: "u32" })
        )
      )
      .setTimeout(60);
    if (memo) b = b.addMemo(memo);
    const tx = b.build();
    if (sign) tx.sign(source);
    return tx;
  };

  // Valid paid & sponsored
  const validLock = buildXdr();
  const p1 = assertOrbitLockTx(validLock.toXDR(), {
    expectedContractId: contractId,
    allowedProviders: [oracle],
    expectedRequestHashHex: reqHashHex,
    maxAllowedPrice: 5_000_000n,
    maxAllowedLatencyMs: 3500,
  });
  assert.equal(p1.fnName, "lock");
  assert.equal(p1.maxPrice, 5_000_000n);
  assert.equal(p1.maxLatencyMs, 3500);

  const validSponsored = buildXdr({ fn: "lock_sponsored", timeout: 30 });
  const p2 = assertOrbitLockTx(validSponsored.toXDR(), {
    expectedContractId: contractId,
    allowedProviders: [oracle],
    expectedRequestHashHex: reqHashHex,
  });
  assert.equal(p2.fnName, "lock_sponsored");

  // FeeBump rejected
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(payer, "200000", validLock, Networks.TESTNET);
  feeBump.sign(payer);
  assert.throws(() => assertOrbitLockTx(feeBump.toXDR(), { expectedContractId: contractId }), /FeeBumpTransaction/);

  // Unsigned, memo, high fee, payer != source, wrong ScVal type, inflated maxPrice/maxLatency, sponsored timeout > 36
  assert.throws(() => assertOrbitLockTx(buildXdr({ sign: false }).toXDR(), { expectedContractId: contractId }), /signature/);
  assert.throws(() => assertOrbitLockTx(buildXdr({ memo: Memo.text("bad") }).toXDR(), { expectedContractId: contractId }), /memo/);
  assert.throws(() => assertOrbitLockTx(buildXdr({ fee: "90000000" }).toXDR(), { expectedContractId: contractId }), /fee/);
  assert.throws(
    () => assertOrbitLockTx(buildXdr({ source: otherSigner, payerAddr: payer.publicKey() }).toXDR(), { expectedContractId: contractId }),
    /match transaction source/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr({ reqHashArg: nativeToScVal("a".repeat(32), { type: "string" }) }).toXDR(), { expectedContractId: contractId }),
    /scvBytes/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr({ maxPrice: 9_000_000n }).toXDR(), { expectedContractId: contractId, maxAllowedPrice: 5_000_000n }),
    /max_price/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr({ maxLatencyMs: 5000 }).toXDR(), { expectedContractId: contractId, maxAllowedLatencyMs: 3500 }),
    /max_latency_ms/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr({ fn: "lock_sponsored", timeout: 120 }).toXDR(), { expectedContractId: contractId }),
    /timeout_ledgers/
  );
  assert.throws(() => assertOrbitLockTx(buildXdr({ cid: otherContract }).toXDR(), { expectedContractId: contractId }), /Unexpected target contract/);
  assert.throws(() => assertOrbitLockTx(buildXdr({ fn: "withdraw_bond" }).toXDR(), { expectedContractId: contractId }), /Unexpected contract function/);
  assert.throws(() => assertOrbitLockTx(buildXdr({ prov: rogue }).toXDR(), { expectedContractId: contractId, allowedProviders: [oracle] }), /Unsupported provider/);
  assert.throws(() => assertOrbitLockTx(buildXdr({ timeout: 1 }).toXDR(), { expectedContractId: contractId }), /timeout_ledgers/);
});
