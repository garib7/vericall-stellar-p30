#!/usr/bin/env node
/**
 * Standalone-safe stdio JSON-RPC 2.0 MCP server for Orbit Escrow v2.2.
 * Uses @orbit-escrow/sdk when inside the monorepo, with a zero-dependency inline fallback
 * so it also runs cleanly outside the repo tree.
 */
import readline from "node:readline";

const DEFAULT_BASE_URL = "https://orbit-escrow-stellar.vercel.app";
const VALID_PROVIDERS = new Set(["oracle", "weather"]);
const VALID_FAULTS = new Set(["none", "slow", "drift", "forge"]);
const MAX_CONCURRENT = 4;

class InlineOrbitClient {
  constructor(baseUrl, timeoutMs = 60000) {
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }
  async _req(path, init = {}) {
    const signal =
      this.timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(this.timeoutMs)
        : undefined;
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, ...(signal ? { signal } : {}) });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${data?.error || res.statusText}`);
    return data;
  }
  discover() { return this._req("/.well-known/x402"); }
  getState() { return this._req("/api/state"); }
  getEscrows(limit = 10) {
    const n = Number(limit);
    const safeLimit = Number.isFinite(n) ? Math.max(1, Math.min(20, Math.trunc(n))) : 10;
    return this._req(`/api/escrows?limit=${safeLimit}`);
  }
  runScenario(provider, fault = "none") {
    return this._req("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, fault }),
    });
  }
  callCustomApi(url, requiredFields = []) {
    const fields = Array.isArray(requiredFields)
      ? requiredFields.map((x) => String(x).trim()).filter(Boolean)
      : String(requiredFields).split(",").map((x) => x.trim()).filter(Boolean);
    return this._req("/api/custom", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, requiredFields: fields }),
    });
  }
  runSponsored(provider) {
    return this._req("/api/controls", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "run_sponsored", provider }),
    });
  }
}

async function createClient() {
  const baseUrl = process.env.ORBIT_BASE_URL || DEFAULT_BASE_URL;
  try {
    const mod = await import("../orbit-sdk/index.mjs");
    return new mod.OrbitClient({ baseUrl });
  } catch {
    return new InlineOrbitClient(baseUrl);
  }
}

const clientPromise = createClient();

const TOOLS = [
  {
    name: "orbit_discover",
    description:
      "Fetch the machine-readable x402 discovery manifest (contract ID, Protocol 30 ML-DSA-44 scheme, accepts[], provider pricing, SLA bounds, promo pools, and endpoints).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "orbit_get_state",
    description:
      "Read live Orbit Escrow protocol state from Stellar Testnet (latest ledger, next escrow ID, agent balance/budget, provider bond/encumbered/served/breached/paused stats).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "orbit_list_escrows",
    description:
      "List recent on-chain escrows from the Soroban contract audit trail (payer, provider, amount, slashed bond, state, sponsored flag, request hash).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "orbit_call_provider",
    description:
      "Execute a real Stellar Testnet escrow call (lock -> live provider -> ML-DSA-44 attestation -> settle/slash) against oracle or weather.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: ["oracle", "weather"] },
        fault: { type: "string", enum: ["none", "slow", "drift", "forge"], default: "none" },
      },
      required: ["provider"],
      additionalProperties: false,
    },
  },
  {
    name: "orbit_call_custom_api",
    description:
      "Call any public HTTPS JSON API through the SSRF-safe Orbit Escrow sandbox gateway, verify dot-path fields, sign with ML-DSA-44, and settle or slash on-chain.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        requiredFields: { type: "array", items: { type: "string" } },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "orbit_run_sponsored",
    description:
      "Execute a free-trial escrow call funded by the provider's sponsor-isolated anti-Sybil promo pool (0 XLM call fee from the caller).",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: ["oracle", "weather"] },
      },
      required: ["provider"],
      additionalProperties: false,
    },
  },
];

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

async function callTool(name, args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  const client = await clientPromise;
  switch (name) {
    case "orbit_discover":
      return await client.discover();
    case "orbit_get_state":
      return await client.getState();
    case "orbit_list_escrows": {
      const limit = args.limit === undefined ? 10 : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
        throw new Error("limit must be an integer between 1 and 20");
      }
      return await client.getEscrows(limit);
    }
    case "orbit_call_provider": {
      if (!VALID_PROVIDERS.has(args.provider)) {
        throw new Error("provider must be 'oracle' or 'weather'");
      }
      const fault = args.fault ?? "none";
      if (!VALID_FAULTS.has(fault)) {
        throw new Error("fault must be one of none, slow, drift, forge");
      }
      return await client.runScenario(args.provider, fault);
    }
    case "orbit_call_custom_api": {
      if (typeof args.url !== "string" || !args.url.trim()) {
        throw new Error("url is required");
      }
      if (args.requiredFields !== undefined && !Array.isArray(args.requiredFields)) {
        throw new Error("requiredFields must be an array of strings");
      }
      const fields = (args.requiredFields ?? []).map((x) => {
        if (typeof x !== "string") throw new Error("each requiredField must be a string");
        return x.trim();
      }).filter(Boolean);
      return await client.callCustomApi(args.url, fields);
    }
    case "orbit_run_sponsored":
      if (!VALID_PROVIDERS.has(args.provider)) {
        throw new Error("provider must be 'oracle' or 'weather'");
      }
      return await client.runSponsored(args.provider);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
    sendError(null, -32600, "Invalid Request");
    return;
  }
  const { id, method, params } = msg;

  if (method === "notifications/initialized" || method === "notifications/cancelled") return;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "orbit-escrow-mcp", version: "2.2.0" },
      },
    });
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    try {
      const data = await callTool(params?.name, params?.arguments ?? {});
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: false },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: err?.message || String(err) }], isError: true },
      });
    }
    return;
  }
  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

let activeJobs = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  if (activeJobs >= MAX_CONCURRENT) {
    sendError(msg?.id ?? null, -32000, "Too many concurrent requests");
    return;
  }
  activeJobs += 1;
  handleMessage(msg)
    .catch((err) => {
      sendError(msg?.id ?? null, -32603, err?.message || "Internal error");
    })
    .finally(() => {
      activeJobs -= 1;
    });
});
