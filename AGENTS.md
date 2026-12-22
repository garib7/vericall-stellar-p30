# AGENTS.md - Orbit Escrow v2

Public live app: https://orbit-escrow-stellar.vercel.app (real Stellar Testnet transactions, nothing mocked).
Discovery manifest: https://orbit-escrow-stellar.vercel.app/.well-known/x402
Contract (v2): CABYTSCY4X6FALBLOY2SHSCTAHG662V5GI7OUAKJKEJHRXCY2U6CQVQ2 (testnet, Protocol 30, CAP-0087 ML-DSA-44).
Security audit: SECURITY.md (fixes A-01..A-06).

## Layout
- `contracts/orbit-escrow` : Soroban v2 contract + 20 unit & adversarial tests (`cargo test`)
- `apps/web` : Next.js 15 app, API routes, Freighter wallet connect, 6-language UI (`en`, `tr`, `zh`, `es`, `ru`, `ja`)
- `packages/orbit-sdk` : Zero-dependency client SDK (`@orbit-escrow/sdk`, 4/4 tests)
- `packages/orbit-mcp` : Zero-dependency stdio JSON-RPC 2.0 MCP server (`@orbit-escrow/mcp`, 6 tools, 1/1 smoke test)
- `scripts/deploy-testnet.mjs` : build + fund + deploy + register providers

## How to run
1. Prerequisites: Node 22, Rust (`wasm32v1-none` target), stellar CLI.
2. `node scripts/deploy-testnet.mjs` (writes `apps/web/.env.local`, never commit it)
3. `cd apps/web && npm install && npm run dev` -> `http://localhost:3000`

## Env vars (see `apps/web/.env.example`, no secrets in repo)
`NEXT_PUBLIC_ORBIT_CONTRACT_ID`, `NEXT_PUBLIC_XLM_SAC`, `NEXT_PUBLIC_ORACLE_PROVIDER`, `NEXT_PUBLIC_WEATHER_PROVIDER`, `ORBIT_ADMIN_SECRET` (testnet only), `ORBIT_AGENT_SECRET` (testnet only), `ORBIT_PQ_SEED_HEX`

## HTTP API
- `GET  /.well-known/x402`             machine-readable x402 discovery manifest
- `GET  /api/state`                    contract, ledger, balance, provider & promo pool state
- `GET  /api/escrows?limit=10`         recent on-chain escrows audit trail (1-20)
- `GET  /api/providers/oracle|weather` live multi-source data
- `POST /api/run`                      `{provider, fault: none|slow|drift|forge}` full lock -> call -> ORBIT2 ML-DSA-44 sign -> settle flow
- `POST /api/custom`                   `{url, requiredFields}` SSRF-safe HTTPS JSON escrow gateway
- `POST /api/controls`                 `{action: set_budget|set_paused|run_sponsored, ...}` live on-chain controls
- `POST /api/wallet/prepare-lock`      unsigned Soroban lock/lock_sponsored TX for Freighter signing
- `POST /api/wallet/complete`          submits user-signed lock TX & relays ML-DSA-44 settlement
- `POST /api/reclaim`                  `{id}` reclaims an expired escrow back to payer or promo pool

## MCP Tools (`packages/orbit-mcp/index.mjs`)
`orbit_discover`, `orbit_get_state`, `orbit_list_escrows`, `orbit_call_provider`, `orbit_call_custom_api`, `orbit_run_sponsored`
