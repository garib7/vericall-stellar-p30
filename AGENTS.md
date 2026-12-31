# AGENTS.md - Orbit Escrow v2.3

Public live app: https://orbit-escrow-stellar.vercel.app (real Stellar Testnet transactions, nothing mocked).
HTTP 402 pay-per-call endpoint: https://orbit-escrow-stellar.vercel.app/api/x402/oracle
Discovery manifest: https://orbit-escrow-stellar.vercel.app/.well-known/x402
Contract (v2.3): CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT (testnet, Protocol 30, CAP-0087 ML-DSA-44).
Security audit: SECURITY.md (A-01..A-21).
CAP-0087 benchmark: docs/CAP0087_BENCHMARK.md.
CI workflow: .github/workflows/ci.yml (59 automated tests + wasm32v1-none release build + strict SDK .d.ts check, MIT LICENSE).

## Layout
- `contracts/orbit-escrow` : Soroban v2.3 contract (`2.3.0`: atomic `__constructor`, two-step admin, global `Treasury`, pinned `admin_max_price`/`admin_max_latency_ms`, `sponsored_encumbered <= bond/2`, `MAX_SPONSORED_TIMEOUT_LEDGERS = 36`, pull-over-push `Claimable` + `claim()`, `persistent()` PQ keys + `revoke_pq_key()`, dynamic `min_timeout`, `self_paused`, explicit `env.auths()`) + **43** tests (`cargo test`)
- `apps/web` : Next.js 15 app (`2.3.0`), HTTP 402 & API routes, complete 6/6 Freighter XDR validator (`src/lib/xdr-guard.ts`), HMAC `prepareToken` (`src/lib/prepare-token.ts`), socket-pinned + wall-clock Slowloris SSRF (`src/lib/ssrf.ts`), 6-language UI (`en`, `tr`, `zh`, `es`, `ru`, `ja`), fixed OG image + SVG icon + **8** real-module security unit tests (`npm test`)
- `packages/orbit-sdk` : Zero-dependency browser/Node client SDK (`@orbit-escrow/sdk@2.3.0`, bound `fetch`, `fetchWith402` headers + 502 refund receipts, `prepareWalletLock`/`completeWalletLock`, full v2.3 types) + **6** unit tests
- `packages/orbit-mcp` : Zero-dependency stdio JSON-RPC 2.0 MCP server (`@orbit-escrow/mcp@2.3.0`, 6 tools, 1 MiB frame cap, `EPIPE`, standalone fallback tested in CI) + **2** tests
- `scripts/deploy-testnet.mjs` : atomic `__constructor` build (sanitized Cargo env) + fund + deploy (`--source-account <publicKey>`) + register 3 providers (100 XLM bond, 20/wallet promo) + writes `apps/web/.env.local`, `.testnet_keys.json` (POSIX `0o600` + Windows `whoami` `icacls` ACLs), and `deployments.testnet.json`
- `scripts/benchmark-cap0087.mjs` : in-process Soroban RPC envelope XDR benchmark generator (zero external CLI subprocess)

## How to run
1. Prerequisites: Node.js 22.6+ (for `--experimental-strip-types`), Rust (`wasm32v1-none` target), Stellar CLI 30+.
2. `cd apps/web && npm ci && cd ../..`
3. `node scripts/deploy-testnet.mjs` (writes gitignored `apps/web/.env.local`, `.testnet_keys.json`, and updates `deployments.testnet.json`)
4. `cd apps/web && npm run dev` -> `http://localhost:3000`

## Env vars (see `apps/web/.env.example`, no secrets in repo)
`NEXT_PUBLIC_ORBIT_CONTRACT_ID`, `NEXT_PUBLIC_XLM_SAC`, `NEXT_PUBLIC_ORACLE_PROVIDER`, `NEXT_PUBLIC_WEATHER_PROVIDER`, `NEXT_PUBLIC_CUSTOM_PROVIDER`, `ORBIT_ADMIN_SECRET` (testnet only), `ORBIT_AGENT_SECRET` (testnet only), `ORBIT_PQ_SEED_HEX`, optional `NEXT_PUBLIC_ORBIT_PQ_PUBKEY_HEX`, `ORBIT_PREPARE_SECRET`, `STELLAR_RPC_URL`, `NEXT_PUBLIC_STELLAR_RPC_URL` (public URL advertised in `/.well-known/x402`), `NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE`, `ORBIT_ADMIN_API_TOKEN`

## HTTP API
- `GET  /.well-known/x402`             machine-readable x402 discovery manifest (v2.3.0, `treasuryXlm`, `accepts[]`, 3 providers)
- `GET  /api/x402/oracle|weather`      real HTTP `402 Payment Required` (`PAYMENT-REQUIRED`); with `X-PAYMENT: demo` settles on-chain & returns HTTP `200` (or `502` on SLA breach refund) + `X-PAYMENT-RESPONSE` / `PAYMENT-RESPONSE`
- `GET  /api/state?payer=G...`         contract, ledger, `treasuryXlm`, `claimableXlm`, `pqVersion`, SHA-256 PQ fingerprint, 3 providers & promo state
- `GET  /api/escrows?limit=10`         recent on-chain escrows audit trail (1-20) incl. `maxLatencyMs`
- `GET  /api/providers/oracle|weather` rate-limited live multi-source preview (5s raw cache, clamped `drift`)
- `POST /api/run`                      `{provider, fault: none|slow|drift|forge}` full lock -> live call -> ORBIT2 ML-DSA-44 sign -> settle (+ auto-`claim`)
- `POST /api/custom`                   `{url, requiredFields}` socket-pinned Slowloris-safe HTTPS JSON escrow gateway (`custom` sandbox)
- `POST /api/controls`                 safe auto-resetting round-trip (`try/finally` + mutex) `{action: test_budget_guard|test_kill_switch|run_sponsored, ...}`; raw `{set_budget|set_paused}` requires `Authorization: Bearer <ORBIT_ADMIN_API_TOKEN>` (HTTP 403 otherwise)
- `POST /api/wallet/prepare-lock`      unsigned 6-arg Soroban TX + UI slippage ceilings + HMAC `prepareToken`
- `POST /api/wallet/complete`          6/6 XDR + `op.auth` + `prepareToken` validation, cross-checks on-chain `Escrow`, relays ML-DSA-44 settle (+ auto-`claim`), deterministic `Wallet Δ`
- `POST /api/reclaim`                  `{id}` strict uint64 validation, returns `remainingLedgers`, reclaims expired escrow (+ auto-`claim`)

## MCP Tools (`packages/orbit-mcp/index.mjs`)
`orbit_discover`, `orbit_get_state`, `orbit_list_escrows`, `orbit_call_provider`, `orbit_call_custom_api`, `orbit_run_sponsored`
