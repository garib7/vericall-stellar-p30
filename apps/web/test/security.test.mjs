import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";

// REAL production module imports (Node 22 --experimental-strip-types) — zero copy-pasted shadow tests!
import {
  assertSafeHttpsUrl,
  getDotField,
  isPrivateIp,
  readTextWithLimit,
} from "../src/lib/ssrf.ts";
import { asFiniteNumber, clampDrift, finish } from "../src/lib/providers.ts";
import { attestationMessage, isValidHex32, unhex32 } from "../src/lib/pq.ts";
import { parseStrictPositiveU64 } from "../src/lib/http.ts";
import { assertOrbitLockTx } from "../src/lib/xdr-guard.ts";

test("SSRF isPrivateIp blocks IPv4 private/metadata/6to4, IPv6-hex mapped, RFC2765, NAT64, Teredo & site-local", () => {
  const blocked = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.5.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.88.99.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::ffff:0:127.0.0.1",
    "::ffff:0:7f00:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::1",
    "2001::1",
    "2001:db8::1",
    "2001:2::1",
    "2001:10::1",
    "2001:20::1",
    "2002:7f00:1::1",
    "100::1",
    "fe80::1",
    "fec0::1",
    "fc00::1",
    "ff02::1",
    "not-an-ip",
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

test("readTextWithLimit aborts streaming responses exceeding maxBytes", async () => {
  const bigChunk = new Uint8Array(64).fill(65);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bigChunk);
      controller.enqueue(bigChunk);
      controller.close();
    },
  });
  const res = new Response(stream);
  await assert.rejects(() => readTextWithLimit(res, 100), /exceeded 100 bytes/);

  const small = new Response('{"ok":true}');
  assert.equal(await readTextWithLimit(small, 100), '{"ok":true}');
});

test("getDotField rejects prototype traversal keys", () => {
  const obj = { rates: { TRY: 38.5 } };
  assert.equal(getDotField(obj, "rates.TRY"), 38.5);
  assert.equal(getDotField(obj, "constructor.prototype"), undefined);
  assert.equal(getDotField(obj, "__proto__.toString"), undefined);
  assert.equal(getDotField(obj, "rates.toString"), undefined);
});

test("asFiniteNumber rejects null, empty string, booleans, arrays & NaN; finish() rejects NaN quorum bypass", () => {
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
  assert.equal(clampDrift(999), 50);
  assert.equal(clampDrift(-999), -50);
  assert.equal(clampDrift(Number.NaN), 0);
});

test("pq validation enforces 64-hex, u64 id, uint32 latencyMs, and C... contract address", () => {
  assert.equal(isValidHex32("a".repeat(64)), true);
  assert.equal(isValidHex32("z".repeat(64)), false);
  assert.throws(() => unhex32("deadbeef"), /64-character/);

  const cId = "CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2";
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

test("parseStrictPositiveU64 rejects booleans, floats, zero, negatives, and > u64::MAX", () => {
  assert.equal(parseStrictPositiveU64("42"), 42n);
  assert.equal(parseStrictPositiveU64(7), 7n);
  assert.equal(parseStrictPositiveU64(true), null);
  assert.equal(parseStrictPositiveU64(false), null);
  assert.equal(parseStrictPositiveU64(0), null);
  assert.equal(parseStrictPositiveU64(-5), null);
  assert.equal(parseStrictPositiveU64("1.5"), null);
  assert.equal(parseStrictPositiveU64("18446744073709551616"), null);
});

test("assertOrbitLockTx validates real @stellar/stellar-sdk v17 lock & lock_sponsored XDRs and rejects FeeBump/tampering", () => {
  const contractId = "CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2";
  const otherContract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const payer = Keypair.random();
  const oracle = Keypair.random().publicKey();
  const rogue = Keypair.random().publicKey();
  const reqHash = crypto.randomBytes(32);
  const reqHashHex = reqHash.toString("hex");

  const buildXdr = (cid, fn, prov, timeout = 120) => {
    const acct = new Account(payer.publicKey(), "1");
    const tx = new TransactionBuilder(acct, { fee: "100000", networkPassphrase: Networks.TESTNET })
      .addOperation(
        new Contract(cid).call(
          fn,
          new Address(payer.publicKey()).toScVal(),
          new Address(prov).toScVal(),
          nativeToScVal(reqHash, { type: "bytes" }),
          nativeToScVal(timeout, { type: "u32" }),
          nativeToScVal(5_000_000n, { type: "i128" }),
          nativeToScVal(3500, { type: "u32" })
        )
      )
      .setTimeout(60)
      .build();
    tx.sign(payer);
    return tx;
  };

  // 1. Valid lock & lock_sponsored succeed
  const validLock = buildXdr(contractId, "lock", oracle);
  const parsed1 = assertOrbitLockTx(validLock.toXDR(), {
    expectedContractId: contractId,
    allowedProviders: [oracle],
    expectedRequestHashHex: reqHashHex,
  });
  assert.equal(parsed1.fnName, "lock");
  assert.equal(parsed1.provider, oracle);
  assert.equal(parsed1.timeoutLedgers, 120);

  const validSponsored = buildXdr(contractId, "lock_sponsored", oracle);
  const parsed2 = assertOrbitLockTx(validSponsored.toXDR(), {
    expectedContractId: contractId,
    allowedProviders: [oracle],
    expectedRequestHashHex: reqHashHex,
  });
  assert.equal(parsed2.fnName, "lock_sponsored");

  // 2. FeeBumpTransaction rejected
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(payer, "200000", validLock, Networks.TESTNET);
  feeBump.sign(payer);
  assert.throws(
    () => assertOrbitLockTx(feeBump.toXDR(), { expectedContractId: contractId }),
    /FeeBumpTransaction/
  );

  // 3. Wrong contract, wrong method, rogue provider, short timeout, mismatched hash all rejected
  assert.throws(
    () => assertOrbitLockTx(buildXdr(otherContract, "lock", oracle).toXDR(), { expectedContractId: contractId }),
    /Unexpected target contract/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr(contractId, "withdraw_bond", oracle).toXDR(), { expectedContractId: contractId }),
    /Unexpected contract function/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr(contractId, "lock", rogue).toXDR(), { expectedContractId: contractId, allowedProviders: [oracle] }),
    /Unsupported provider/
  );
  assert.throws(
    () => assertOrbitLockTx(buildXdr(contractId, "lock", oracle, 1).toXDR(), { expectedContractId: contractId, allowedProviders: [oracle] }),
    /timeout_ledgers/
  );
  assert.throws(
    () =>
      assertOrbitLockTx(validLock.toXDR(), {
        expectedContractId: contractId,
        allowedProviders: [oracle],
        expectedRequestHashHex: "0".repeat(64),
      }),
    /request_hash/
  );
});
