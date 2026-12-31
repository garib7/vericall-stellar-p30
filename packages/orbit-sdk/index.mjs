/**
 * Zero-dependency client SDK for Orbit Escrow v2.2 (Stellar Protocol 30 / ML-DSA-44 / HTTP 402).
 */

export const DEFAULT_BASE_URL = "https://orbit-escrow-stellar.vercel.app";
const VALID_PROVIDERS = new Set(["oracle", "weather"]);

export class OrbitClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.baseUrl]
   * @param {typeof globalThis.fetch} [options.fetchImpl]
   * @param {number} [options.timeoutMs]
   */
  constructor({ baseUrl = DEFAULT_BASE_URL, fetchImpl = globalThis.fetch, timeoutMs = 60000 } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new TypeError("fetchImpl must be a function");
    }
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  _signal() {
    return this.timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(this.timeoutMs)
      : undefined;
  }

  async _request(path, { method = "GET", body, headers: extraHeaders } = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = { Accept: "application/json", ...extraHeaders };
    const init = { method, headers };

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const sig = this._signal();
    if (sig) init.signal = sig;

    const res = await this.fetchImpl(url, init);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!res.ok) {
      const msg =
        data && typeof data === "object" && "error" in data && data.error
          ? String(data.error)
          : `Request failed with status ${res.status}`;
      const err = new Error(`OrbitClient HTTP ${res.status}: ${msg}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    return data;
  }

  /** Fetch the machine-readable x402 discovery manifest. */
  discover() {
    return this._request("/.well-known/x402");
  }

  /** Fetch live protocol, ledger, agent balance, budget, and provider state. */
  getState(payer = "") {
    const q = payer ? `?payer=${encodeURIComponent(payer)}` : "";
    return this._request(`/api/state${q}`);
  }

  /** Fetch recent on-chain escrow audit trail entries. */
  getEscrows(limit = 10) {
    const n = Number(limit);
    const safeLimit = Number.isFinite(n) ? Math.max(1, Math.min(20, Math.trunc(n))) : 10;
    return this._request(`/api/escrows?limit=${safeLimit}`);
  }

  /**
   * Perform a genuine HTTP 402 Payment Required handshake against `/api/x402/{provider}`.
   * Step 1: sends unauthenticated GET -> expects HTTP 402 + PAYMENT-REQUIRED challenge.
   * Step 2: retries with `X-PAYMENT: demo` -> settles on-chain with ML-DSA-44 and returns data + receipt.
   */
  async fetchWith402(provider = "oracle", paymentHeader = "demo") {
    if (!VALID_PROVIDERS.has(provider)) {
      throw new Error(`Invalid x402 provider '${provider}'. Must be 'oracle' or 'weather'.`);
    }
    const path = `/api/x402/${encodeURIComponent(provider)}`;
    const sig1 = this._signal();
    const init1 = { method: "GET", headers: { Accept: "application/json" }, ...(sig1 ? { signal: sig1 } : {}) };
    const r1 = await this.fetchImpl(`${this.baseUrl}${path}`, init1);
    let challenge = null;
    try {
      challenge = JSON.parse(await r1.text());
    } catch {}

    if (r1.status !== 402) {
      throw new Error(`Expected HTTP 402 challenge from ${path}, got ${r1.status}`);
    }

    const sig2 = this._signal();
    const init2 = {
      method: "GET",
      headers: { Accept: "application/json", "X-PAYMENT": String(paymentHeader) },
      ...(sig2 ? { signal: sig2 } : {}),
    };
    const r2 = await this.fetchImpl(`${this.baseUrl}${path}`, init2);
    const text2 = await r2.text();
    let payload = null;
    if (text2) {
      try {
        payload = JSON.parse(text2);
      } catch {
        payload = { raw: text2 };
      }
    }
    if (!r2.ok) {
      const msg = payload?.error || `HTTP ${r2.status}`;
      const err = new Error(`OrbitClient x402 settlement failed (${r2.status}): ${msg}`);
      err.status = r2.status;
      err.data = payload;
      throw err;
    }

    return {
      challengeStatus: r1.status,
      challenge,
      responseStatus: r2.status,
      ...payload,
    };
  }

  /** Execute a full on-chain lock -> provider -> ML-DSA-44 sign -> settle scenario. */
  runScenario(provider, fault = "none") {
    return this._request("/api/run", {
      method: "POST",
      body: { provider, fault },
    });
  }

  /** Call any public HTTPS JSON API through the SSRF-safe sandbox gateway. */
  callCustomApi(url, requiredFields = []) {
    const fields = Array.isArray(requiredFields)
      ? requiredFields
      : String(requiredFields)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
    return this._request("/api/custom", {
      method: "POST",
      body: { url, requiredFields: fields },
    });
  }

  /** Execute a sponsored free-trial call backed by the anti-Sybil promo pool. */
  runSponsored(provider) {
    return this._request("/api/controls", {
      method: "POST",
      body: { action: "run_sponsored", provider },
    });
  }

  /** Safe round-trip SpendGuard test: sets cap, proves Error #9 on-chain, auto-resets to 0. */
  testBudgetGuard(perCallMaxXlm = 0.1) {
    return this._request("/api/controls", {
      method: "POST",
      body: { action: "test_budget_guard", perCallMaxXlm },
    });
  }

  /** Safe round-trip Kill-Switch test: pauses provider, proves Error #10, auto-resumes. */
  testKillSwitch(provider = "weather") {
    return this._request("/api/controls", {
      method: "POST",
      body: { action: "test_kill_switch", provider },
    });
  }

  /** Admin-only persistent SpendGuard cap (requires ORBIT_ADMIN_API_TOKEN bearer header). */
  setBudget(perCallMaxXlm, adminToken = "") {
    return this._request("/api/controls", {
      method: "POST",
      headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : undefined,
      body: { action: "set_budget", perCallMaxXlm },
    });
  }

  /** Admin-only persistent Kill-Switch toggle (requires ORBIT_ADMIN_API_TOKEN bearer header). */
  setPaused(provider, paused, adminToken = "") {
    return this._request("/api/controls", {
      method: "POST",
      headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : undefined,
      body: { action: "set_paused", provider, paused: Boolean(paused) },
    });
  }

  /** Reclaim an expired Open escrow back to the payer or promo pool. */
  reclaim(id) {
    return this._request("/api/reclaim", {
      method: "POST",
      body: { id: String(id) },
    });
  }
}

export function createOrbitClient(options) {
  return new OrbitClient(options);
}
