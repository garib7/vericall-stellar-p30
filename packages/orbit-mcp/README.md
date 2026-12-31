# @orbit-escrow/mcp

Zero-dependency standalone-safe stdio **Model Context Protocol (MCP)** server for **Orbit Escrow v2.3** on Stellar Protocol 30.

Gives AI agents (Claude Desktop, Cursor, Antigravity, or any MCP client) 6 tools:
- `orbit_discover` — Read `/.well-known/x402` manifest
- `orbit_get_state` — Read live on-chain ledger, balances, budget, provider bonds, encumbrance & promo pools
- `orbit_list_escrows` — Inspect recent on-chain escrows audit trail
- `orbit_call_provider` — Run live `oracle` / `weather` escrow calls (incl. fault tests)
- `orbit_call_custom_api` — Call any public HTTPS JSON API via the SSRF-safe sandbox gateway
- `orbit_run_sponsored` — Run a free-trial call backed by the anti-Sybil promo pool

## Client Configuration (`mcpServers`)

```json
{
  "mcpServers": {
    "orbit-escrow": {
      "command": "node",
      "args": ["<path-to-repo>/packages/orbit-mcp/index.mjs"],
      "env": {
        "ORBIT_BASE_URL": "https://orbit-escrow-stellar.vercel.app"
      }
    }
  }
}
```

## Tests

```bash
cd packages/orbit-mcp && npm test
```
