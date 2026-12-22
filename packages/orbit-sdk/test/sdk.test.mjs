import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_BASE_URL, OrbitClient, createOrbitClient } from "../index.mjs";

function makeMockFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const res = responder(String(url), init);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: async () => JSON.stringify(res.body),
    };
  };
  return { calls, fetchImpl };
}

test("defaults to public production URL and trims trailing slashes", () => {
  const c1 = new OrbitClient();
  assert.equal(c1.baseUrl, DEFAULT_BASE_URL);
  const c2 = createOrbitClient({ baseUrl: "https://example.com///" });
  assert.equal(c2.baseUrl, "https://example.com");
});

test("discover, getState, and getEscrows hit expected GET endpoints", async () => {
  const { calls, fetchImpl } = makeMockFetch((url) => ({
    status: 200,
    body: { ok: true, url },
  }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });

  await client.discover();
  await client.getState();
  await client.getEscrows(5);
  await client.getEscrows(99); // clamped to 20

  assert.equal(calls[0].url, "https://orbit.test/.well-known/x402");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].url, "https://orbit.test/api/state");
  assert.equal(calls[2].url, "https://orbit.test/api/escrows?limit=5");
  assert.equal(calls[3].url, "https://orbit.test/api/escrows?limit=20");
});

test("POST methods send exact JSON payloads", async () => {
  const { calls, fetchImpl } = makeMockFetch(() => ({ status: 200, body: { ok: true } }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });

  await client.runScenario("oracle", "slow");
  await client.callCustomApi("https://open.er-api.com/v6/latest/USD", "result, rates.TRY");
  await client.runSponsored("weather");
  await client.setBudget(0.25);
  await client.setPaused("oracle", true);
  await client.reclaim(42n);

  assert.deepEqual(JSON.parse(calls[0].init.body), { provider: "oracle", fault: "slow" });
  assert.equal(calls[0].url, "https://orbit.test/api/run");

  assert.deepEqual(JSON.parse(calls[1].init.body), {
    url: "https://open.er-api.com/v6/latest/USD",
    requiredFields: ["result", "rates.TRY"],
  });
  assert.equal(calls[1].url, "https://orbit.test/api/custom");

  assert.deepEqual(JSON.parse(calls[2].init.body), { action: "run_sponsored", provider: "weather" });
  assert.deepEqual(JSON.parse(calls[3].init.body), { action: "set_budget", perCallMaxXlm: 0.25 });
  assert.deepEqual(JSON.parse(calls[4].init.body), { action: "set_paused", provider: "oracle", paused: true });
  assert.deepEqual(JSON.parse(calls[5].init.body), { id: "42" });
  assert.equal(calls[5].url, "https://orbit.test/api/reclaim");
});

test("non-2xx responses throw Error with status and server message", async () => {
  const { fetchImpl } = makeMockFetch(() => ({
    status: 409,
    body: { error: "Error(Contract, #9): BudgetExceeded" },
  }));
  const client = new OrbitClient({ baseUrl: "https://orbit.test", fetchImpl });

  await assert.rejects(
    () => client.runScenario("oracle", "none"),
    (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /HTTP 409/);
      assert.match(err.message, /BudgetExceeded/);
      return true;
    }
  );
});
