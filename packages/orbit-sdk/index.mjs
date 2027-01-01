/**
 * Zero-dependency client SDK for Orbit Escrow v2.3 (Stellar Protocol 30 / ML-DSA-44 / HTTP 402).
 */

export const DEFAULT_BASE_URL = "https://orbit-escrow-stellar.vercel.app";
const VALID_PROVIDERS = new Set(["oracle", "weather"]);
const MAX_TIMEOUT_MS = 2_147_483_647;

function normalizeFields(requiredFields) {
  if (requiredFields == null) return [];
  if (Array.isArray(requiredFields)) {
    return requiredFields.map((s) => String(s).trim()).filter(Boolean);
  }
  return String(requiredFields)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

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
    if (typeof baseUrl !== "string" || !baseUrl.trim()) {
      throw new TypeError("baseUrl must be a non-empty URL string");
    }
    // Verify URL syntax
    new URL(baseUrl);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`timeoutMs must be between 0 and ${MAX_TIMEOUT_MS}`);
    }
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    // Bind default globalThis.fetch so browser/Edge runtimes never throw Illegal invocation
    this.fetchImpl = fetchImpl === globalThis.fetch ? globalThis.fetch.bind(globalThis) : fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  _signal() {
    return this.timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(this.timeoutMs)
      : undefined;
  }

  async _fetchRaw(url, init) {
    const f = this.fetchImpl;
    return f(url, init);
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

    const res = await this._fetchRaw(url, init);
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

  /** Fetch live protocol, ledger, treasury, claimable, agent balance, budget, and provider state. */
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
   * Returns x402 headers and cleanly exposes HTTP 502 SLA-breach refunded receipts.
   */
  async fetchWith402(provider = "oracle", paymentHeader = "demo") {
    if (!VALID_PROVIDERS.has(provider)) {
      throw new Error(`Invalid x402 provider '${provider}'. Must be 'oracle' or 'weather'.`);
    }
    const path = `/api/x402/${encodeURIComponent(provider)}`;
    const sig1 = this._signal();
    const r1 = await this._fetchRaw(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      ...(sig1 ? { signal: sig1 } : {}),
    });
    const text1 = await r1.text();
    let challenge = null;
    if (text1) {
      try {
        challenge = JSON.parse(text1);
      } catch {
        challenge = { raw: text1 };
      }
    }

    if (r1.status !== 402) {
      const err = new Error(`Expected HTTP 402 challenge from ${path}, got ${r1.status}`);
      err.status = r1.status;
      err.data = challenge;
      throw err;
    }

    const sig2 = this._signal();
    const r2 = await this._fetchRaw(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: { Accept: "application/json", "X-PAYMENT": String(paymentHeader) },
      ...(sig2 ? { signal: sig2 } : {}),
    });
    const text2 = await r2.text();
    let payload = null;
    if (text2) {
      try {
        payload = JSON.parse(text2);
      } catch {
        payload = { raw: text2 };
      }
    }

    const paymentRequiredHeader = r1.headers?.get?.("payment-required") ?? null;
    const wwwAuthenticate = r1.headers?.get?.("www-authenticate") ?? null;
    const paymentResponseHeader =
      r2.headers?.get?.("x-payment-response") ?? r2.headers?.get?.("payment-response") ?? null;

    // HTTP 502 with a signed receipt means the on-chain SLA breach refund executed cleanly
    const isValidRefundReceipt = r2.status === 502 && payload && typeof payload === "object" && payload.receipt;
    if (!r2.ok && !isValidRefundReceipt) {
      const msg = payload?.error || `HTTP ${r2.status}`;
      const err = new Error(`OrbitClient x402 settlement failed (${r2.status}): ${msg}`);
      err.status = r2.status;
      err.data = payload;
      err.paymentResponseHeader = paymentResponseHeader;
      throw err;
    }

    return {
      challengeStatus: r1.status,
      challenge,
      paymentRequiredHeader,
      wwwAuthenticate,
      responseStatus: r2.status,
      paymentResponseHeader,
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

  /** Call any public HTTPS JSON API through the SSRF-safe sandbox gateway with optional spend/SLA ceilings. */
  callCustomApi(url, requiredFields = [], opts = {}) {
    const body = { url, requiredFields: normalizeFields(requiredFields) };
    if (opts && typeof opts === "object") {
      if (opts.maxPriceXlm !== undefined) body.maxPriceXlm = opts.maxPriceXlm;
      if (opts.maxLatencyMs !== undefined) body.maxLatencyMs = opts.maxLatencyMs;
    }
    return this._request("/api/custom", {
      method: "POST",
      body,
    });
  }

  /** Execute a sponsored free-trial call backed by the anti-Sybil promo pool. */
  runSponsored(provider) {
    return this._request("/api/controls", {
      method: "POST",
      body: { action: "run_sponsored", provider },
    });
  }

  /** Safe auto-resetting SpendGuard test (perCallMaxXlm in [0.01, 0.49]). */
  testBudgetGuard(perCallMaxXlm = 0.1) {
    return this._request("/api/controls", {
      method: "POST",
      body: { action: "test_budget_guard", perCallMaxXlm },
    });
  }

  /** Safe auto-resuming Kill-Switch test. */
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

  /** Reclaim an expired Open escrow back to the payer's Claimable balance (and auto-claim) or promo pool. */
  reclaim(id) {
    if (typeof id === "boolean" || id == null || !/^[1-9]\d{0,19}$/.test(String(id).trim())) {
      throw new TypeError("reclaim id must be a positive uint64 integer");
    }
    return this._request("/api/reclaim", {
      method: "POST",
      body: { id: String(id).trim() },
    });
  }

  /** Prepare an unsigned v2.3 Soroban lock / lock_sponsored TX for non-custodial wallet signing. */
  prepareWalletLock({ payer, provider, sponsored = false, maxPriceStroops, maxLatencyMs }) {
    return this._request("/api/wallet/prepare-lock", {
      method: "POST",
      body: { payer, provider, sponsored: Boolean(sponsored), maxPriceStroops, maxLatencyMs },
    });
  }

  /** Broadcast a user-signed lock TX and trigger verified ML-DSA-44 settlement. */
  completeWalletLock({ signedXdr, requestHashHex, prepareToken }) {
    return this._request("/api/wallet/complete", {
      method: "POST",
      body: { signedXdr, requestHashHex, ...(prepareToken ? { prepareToken } : {}) },
    });
  }
}

export function createOrbitClient(options) {
  return new OrbitClient(options);
}
