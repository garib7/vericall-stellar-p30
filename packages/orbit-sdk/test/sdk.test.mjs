import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_BASE_URL, OrbitClient, createOrbitClient } from "../index.mjs";

function makeMockFetch(responder) {
  const calls = [];
  const fetchImpl = async function (url, init) {
    // Verify browser-like `this` binding safety (must never bind to OrbitClient instance)
    if (this instanceof OrbitClient) {
      throw new TypeError("Illegal invocation");
    }
    calls.push({ url: String(url), init });
    const res = responder(String(url), init, calls.length);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: new Headers(res.headers || {}),
      text: async () => (typeof res.body === "string" ? res.body : JSON.stringify(res.body)),
    };
  };
  return { calls, fetchImpl };
}

test("defaults to public production URL and validates constructor options", () => {
  const c1 = new OrbitClient();
  assert.equal(c1.baseUrl, DEFAULT_BASE_URL);
  const c2 = createOrbitClient({ baseUrl: "https://example.com///" });
  assert.equal(c2.baseUrl, "https://example.com");
  assert.throws(() => new OrbitClient({ timeoutMs: Infinity }), RangeError);
  assert.throws(() => new OrbitClient({ baseUrl: "not-a-url" }), TypeError);
});

test("discover, getState, and getEscrows hit expected GET endpoints without Illegal invocation", async () => {
  const { calls, fetchImpl } = makeMockFetch((url) => ({ status: 200, body: { ok: true, url } }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });

  await client.discover();
  await client.getState("GTEST123");
  await client.getEscrows(5);
  await client.getEscrows(99);

  assert.equal(calls[0].url, "https://orbit.test/.well-known/x402");
  assert.equal(calls[1].url, "https://orbit.test/api/state?payer=GTEST123");
  assert.equal(calls[2].url, "https://orbit.test/api/escrows?limit=5");
  assert.equal(calls[3].url, "https://orbit.test/api/escrows?limit=20");
});

test("fetchWith402 exposes x402 headers and handles HTTP 502 SLA-breach refunded receipts cleanly", async () => {
  let mode = "ok";
  const { calls, fetchImpl } = makeMockFetch((_url, init) => {
    if (!init?.headers?.["X-PAYMENT"]) {
      return {
        status: 402,
        headers: { "PAYMENT-REQUIRED": "b64-req", "WWW-Authenticate": "x402 scheme=orbit" },
        body: { x402Version: 1, error: "Payment Required" },
      };
    }
    if (mode === "refund") {
      return {
        status: 502,
        headers: { "X-PAYMENT-RESPONSE": "b64-refund-receipt" },
        body: { data: { quality_ok: false }, receipt: { state: "Refunded", escrowId: "8" } },
      };
    }
    return {
      status: 200,
      headers: { "X-PAYMENT-RESPONSE": "b64-ok-receipt" },
      body: { data: { median: 100000 }, receipt: { state: "Released", escrowId: "7" } },
    };
  });
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });

  const out = await client.fetchWith402("oracle");
  assert.equal(out.challengeStatus, 402);
  assert.equal(out.paymentRequiredHeader, "b64-req");
  assert.equal(out.wwwAuthenticate, "x402 scheme=orbit");
  assert.equal(out.responseStatus, 200);
  assert.equal(out.paymentResponseHeader, "b64-ok-receipt");
  assert.equal(out.receipt.state, "Released");

  mode = "refund";
  const ref = await client.fetchWith402("oracle");
  assert.equal(ref.responseStatus, 502);
  assert.equal(ref.paymentResponseHeader, "b64-refund-receipt");
  assert.equal(ref.receipt.state, "Refunded");
  assert.equal(calls.length, 4);
  await assert.rejects(() => client.fetchWith402("bad"), /Invalid x402 provider/);
});

test("POST methods normalize null requiredFields, validate reclaim IDs, and support wallet endpoints", async () => {
  const { calls, fetchImpl } = makeMockFetch(() => ({ status: 200, body: { ok: true } }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });

  await client.callCustomApi("https://open.er-api.com/v6/latest/USD", null);
  await client.callCustomApi("https://open.er-api.com/v6/latest/USD", [" result ", "", "rates.TRY"], {
    maxPriceXlm: 0.5,
    maxLatencyMs: 5000,
  });
  await client.reclaim(42n);
  await client.prepareWalletLock({ payer: "GPAYER", provider: "oracle", sponsored: true });
  await client.completeWalletLock({ signedXdr: "AAAA", requestHashHex: "a".repeat(64), prepareToken: "tok" });

  assert.deepEqual(JSON.parse(calls[0].init.body).requiredFields, []);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    url: "https://open.er-api.com/v6/latest/USD",
    requiredFields: ["result", "rates.TRY"],
    maxPriceXlm: 0.5,
    maxLatencyMs: 5000,
  });
  assert.deepEqual(JSON.parse(calls[2].init.body), { id: "42" });
  assert.equal(calls[3].url, "https://orbit.test/api/wallet/prepare-lock");
  assert.equal(calls[4].url, "https://orbit.test/api/wallet/complete");
  assert.throws(() => client.reclaim(true), TypeError);
  assert.throws(() => client.reclaim(0), TypeError);
});

test("non-2xx responses throw Error with status and server message", async () => {
  const { fetchImpl } = makeMockFetch(() => ({
    status: 409,
    body: { error: "Error(Contract, #9): BudgetExceeded" },
  }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });
  await assert.rejects(
    () => client.runScenario("oracle", "none"),
    (err) => err.status === 409 && /BudgetExceeded/.test(err.message)
  );
});

test("runScenario, testBudgetGuard, testKillSwitch, setBudget, setPaused send expected payloads", async () => {
  const { calls, fetchImpl } = makeMockFetch(() => ({ status: 200, body: { ok: true } }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });
  await client.runScenario("oracle", "slow");
  await client.runSponsored("weather");
  await client.testBudgetGuard(0.1);
  await client.testKillSwitch("oracle");
  await client.setBudget(0.25, "tok123");
  await client.setPaused("oracle", true, "tok123");

  assert.deepEqual(JSON.parse(calls[0].init.body), { provider: "oracle", fault: "slow" });
  assert.deepEqual(JSON.parse(calls[1].init.body), { action: "run_sponsored", provider: "weather" });
  assert.equal(calls[4].init.headers.Authorization, "Bearer tok123");
  assert.equal(calls[5].init.headers.Authorization, "Bearer tok123");
});
