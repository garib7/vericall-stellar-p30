#!/usr/bin/env node
/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server for Orbit Escrow v2.
 * Exposes x402 discovery, on-chain state, audit trail, provider calls,
 * SSRF-safe custom API escrow calls, and anti-Sybil sponsored free trials.
 */
import readline from "node:readline";
import { OrbitClient, DEFAULT_BASE_URL } from "../orbit-sdk/index.mjs";

const client = new OrbitClient({
  baseUrl: process.env.ORBIT_BASE_URL || DEFAULT_BASE_URL,
});

const TOOLS = [
  {
    name: "orbit_discover",
    description:
      "Fetch the machine-readable x402 discovery manifest (contract ID, Protocol 30 ML-DSA-44 scheme, provider pricing, SLA bounds, promo pools, and endpoints).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "orbit_get_state",
    description:
      "Read live Orbit Escrow protocol state from Stellar Testnet (latest ledger, next escrow ID, agent balance, provider bond/served/breached/paused stats, and promo pool).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "orbit_list_escrows",
    description:
      "List recent on-chain escrows from the Soroban contract audit trail (payer, provider, amount, slashed bond, state, sponsored flag, request hash).",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 10,
          description: "Maximum number of recent escrows to return (1-20).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "orbit_call_provider",
    description:
      "Execute a real Stellar Testnet escrow call (lock -> live provider -> ML-DSA-44 attestation -> settle/slash) against the BTC oracle or Istanbul weather quorum provider.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["oracle", "weather"],
          description: "Provider to invoke.",
        },
        fault: {
          type: "string",
          enum: ["none", "slow", "drift", "forge"],
          default: "none",
          description: "Optional fault injection scenario for SLA/security verification.",
        },
      },
      required: ["provider"],
      additionalProperties: false,
    },
  },
  {
    name: "orbit_call_custom_api",
    description:
      "Call any public HTTPS JSON API through the SSRF-safe Orbit Escrow gateway, verify required JSON dot-path fields, sign with ML-DSA-44, and settle or slash on-chain.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public https:// JSON endpoint URL.",
        },
        requiredFields: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of required JSON dot-path fields (e.g. ['result', 'rates.TRY']).",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "orbit_run_sponsored",
    description:
      "Execute a free-trial escrow call funded by the provider's hard-capped anti-Sybil promo pool (0 XLM call fee from the caller).",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["oracle", "weather"],
          description: "Provider whose promo pool to use.",
        },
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
  switch (name) {
    case "orbit_discover":
      return await client.discover();
    case "orbit_get_state":
      return await client.getState();
    case "orbit_list_escrows":
      return await client.getEscrows(args.limit ?? 10);
    case "orbit_call_provider":
      if (args.provider !== "oracle" && args.provider !== "weather") {
        throw new Error("provider must be 'oracle' or 'weather'");
      }
      return await client.runScenario(args.provider, args.fault ?? "none");
    case "orbit_call_custom_api":
      if (typeof args.url !== "string" || !args.url.trim()) {
        throw new Error("url is required");
      }
      return await client.callCustomApi(args.url, args.requiredFields ?? []);
    case "orbit_run_sponsored":
      if (args.provider !== "oracle" && args.provider !== "weather") {
        throw new Error("provider must be 'oracle' or 'weather'");
      }
      return await client.runSponsored(args.provider);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications have no id and expect no reply.
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "orbit-escrow-mcp",
          version: "2.0.0",
        },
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
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    try {
      const data = await callTool(toolName, toolArgs);
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: (err && err.message) || String(err) }],
          isError: true,
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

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
  handleMessage(msg).catch((err) => {
    sendError(msg?.id ?? null, -32603, err?.message || "Internal error");
  });
});
