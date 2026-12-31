# AGENTS.md - Orbit Escrow v2.2

Public live app: https://orbit-escrow-stellar.vercel.app (real Stellar Testnet transactions, nothing mocked).
HTTP 402 pay-per-call endpoint: https://orbit-escrow-stellar.vercel.app/api/x402/oracle
Discovery manifest: https://orbit-escrow-stellar.vercel.app/.well-known/x402
Contract (v2.2): CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK (testnet, Protocol 30, CAP-0087 ML-DSA-44).
Security audit: SECURITY.md (A-01..A-15).
CAP-0087 benchmark: docs/CAP0087_BENCHMARK.md.
CI workflow: .github/workflows/ci.yml (48 automated tests + wasm32v1-none release build, MIT LICENSE).

## Layout
- `contracts/orbit-escrow` : Soroban v2.2 contract (atomic `__constructor`, sponsor-isolated `Promo` with non-withdrawable `slashed_pool`, `encumbered`, dual `max_price` + `max_latency_ms` slippage guards, `12..=360` timeout bounds, versioned `rotate_pq_key`, 30-day core TTLs) + **34** unit & adversarial tests (`cargo test`)
- `apps/web` : Next.js 15 app, HTTP 402 & API routes, Freighter v17 XDR validator (`src/lib/xdr-guard.ts`), socket-pinned SSRF (`src/lib/ssrf.ts`), 6-language UI (`en`, `tr`, `zh`, `es`, `ru`, `ja`), SVG icon + OG image + **8** real-module security unit tests (`npm test`)
- `packages/orbit-sdk` : Zero-dependency client SDK (`@orbit-escrow/sdk@2.2.0`, includes `fetchWith402`, `testBudgetGuard`, `testKillSwitch`) + **5** unit tests
- `packages/orbit-mcp` : Zero-dependency stdio JSON-RPC 2.0 MCP server (`@orbit-escrow/mcp@2.2.0`, 6 tools, standalone fallback, strict arg validation & concurrency cap) + **1** smoke test
- `scripts/deploy-testnet.mjs` : atomic `__constructor` build + fund + deploy + register 3 providers (100 XLM bond, 20/wallet promo)
- `scripts/benchmark-cap0087.mjs` : Soroban RPC + XDR resource benchmark generator (sanitized subprocess env)

## How to run
1. Prerequisites: Node 22, Rust (`wasm32v1-none` target), stellar CLI 30+.
2. `cd apps/web && npm ci && cd ../..`
3. `node scripts/deploy-testnet.mjs` (writes `apps/web/.env.local` with `0o600`, never commit it)
4. `cd apps/web && npm run dev` -> `http://localhost:3000`

## Env vars (see `apps/web/.env.example`, no secrets in repo)
`NEXT_PUBLIC_ORBIT_CONTRACT_ID`, `NEXT_PUBLIC_XLM_SAC`, `NEXT_PUBLIC_ORACLE_PROVIDER`, `NEXT_PUBLIC_WEATHER_PROVIDER`, `NEXT_PUBLIC_CUSTOM_PROVIDER`, `ORBIT_ADMIN_SECRET` (testnet only), `ORBIT_AGENT_SECRET` (testnet only), `ORBIT_PQ_SEED_HEX`, optional `STELLAR_RPC_URL`, `NEXT_PUBLIC_STELLAR_RPC_URL`, `NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE`, `ORBIT_ADMIN_API_TOKEN`

## HTTP API
- `GET  /.well-known/x402`             machine-readable x402 discovery manifest (v2.2.0, `accepts[]`, 3 providers)
- `GET  /api/x402/oracle|weather`      real HTTP `402 Payment Required` (`PAYMENT-REQUIRED` header); with `X-PAYMENT: demo` settles on-chain & returns HTTP `200` + `X-PAYMENT-RESPONSE` / `PAYMENT-RESPONSE`
- `GET  /api/state?payer=G...`         contract, ledger, balance, `agentBudgetXlm`, SHA-256 PQ fingerprint, 3 providers & promo pool state
- `GET  /api/escrows?limit=10`         recent on-chain escrows audit trail (1-20) incl. `maxLatencyMs`
- `GET  /api/providers/oracle|weather` live multi-source data (single-flight 5s raw cache, clamped `drift`)
- `POST /api/run`                      `{provider, fault: none|slow|drift|forge}` full lock -> call -> ORBIT2 ML-DSA-44 sign -> settle flow
- `POST /api/custom`                   `{url, requiredFields}` socket-pinned SSRF-safe HTTPS JSON escrow gateway (`custom` sandbox provider)
- `POST /api/controls`                 safe atomic round-trip `{action: test_budget_guard|test_kill_switch|run_sponsored, ...}`; raw `{set_budget|set_paused}` requires `Authorization: Bearer <ORBIT_ADMIN_API_TOKEN>` (HTTP 403 otherwise)
- `POST /api/wallet/prepare-lock`      unsigned 6-arg Soroban lock/lock_sponsored TX for Freighter signing
- `POST /api/wallet/complete`          strictly validates signed XDR pre-broadcast (rejects FeeBump, verifies contract, method, provider, timeout & requestHash), reads `escrow(id)` from chain, relays ML-DSA-44 settlement
- `POST /api/reclaim`                  `{id}` strict uint64 validation + pre-checks expiry/open state & reclaims expired escrow

## MCP Tools (`packages/orbit-mcp/index.mjs`)
`orbit_discover`, `orbit_get_state`, `orbit_list_escrows`, `orbit_call_provider`, `orbit_call_custom_api`, `orbit_run_sponsored`
