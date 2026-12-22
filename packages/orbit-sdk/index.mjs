/**
 * Zero-dependency client SDK for Orbit Escrow v2 (Stellar Protocol 30 / ML-DSA-44).
 */

export const DEFAULT_BASE_URL = "https://orbit-escrow-stellar.vercel.app";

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

  async _request(path, { method = "GET", body } = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = { Accept: "application/json" };
    const init = { method, headers };

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    if (this.timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(this.timeoutMs);
    }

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

  /** Fetch live protocol, ledger, agent balance, and provider state. */
  getState() {
    return this._request("/api/state");
  }

  /** Fetch recent on-chain escrow audit trail entries. */
  getEscrows(limit = 10) {
    const n = Number(limit);
    const safeLimit = Number.isFinite(n) ? Math.max(1, Math.min(20, Math.trunc(n))) : 10;
    return this._request(`/api/escrows?limit=${safeLimit}`);
  }

  /** Execute a full on-chain lock -> provider -> ML-DSA-44 sign -> settle scenario. */
  runScenario(provider, fault = "none") {
    return this._request("/api/run", {
      method: "POST",
      body: { provider, fault },
    });
  }

  /** Call any public HTTPS JSON API through the SSRF-safe Orbit Escrow gateway. */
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

  /** Set the payer's on-chain per-call SpendGuard cap in XLM (0 = unlimited). */
  setBudget(perCallMaxXlm) {
    return this._request("/api/controls", {
      method: "POST",
      body: { action: "set_budget", perCallMaxXlm },
    });
  }

  /** Toggle the admin kill-switch for a provider on-chain. */
  setPaused(provider, paused) {
    return this._request("/api/controls", {
      method: "POST",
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
