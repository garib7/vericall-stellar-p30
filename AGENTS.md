# AGENTS.md - Orbit Escrow

Public live app: https://orbit-escrow-stellar.vercel.app (real Stellar Testnet transactions, nothing mocked).
Contract: CDOPBIBXW4A5RK2MQKY5KWHD2UIQGUUMEJUVPBNME5HZI3HJOT3J2R2L (testnet, Protocol 30).

## Layout
- contracts/orbit-escrow : Soroban contract + 13 tests (cargo test)
- apps/web : Next.js app and API
- scripts/deploy-testnet.mjs : build + fund + deploy + register providers

## How to run
1. Prerequisites: Node 22, Rust (wasm32v1-none target), stellar CLI.
2. node scripts/deploy-testnet.mjs   (writes apps/web/.env.local, never commit it)
3. cd apps/web && npm install && npm run dev  -> http://localhost:3000

## Env vars (see apps/web/.env.example, no secrets in repo)
NEXT_PUBLIC_ORBIT_CONTRACT_ID, NEXT_PUBLIC_XLM_SAC, NEXT_PUBLIC_ORACLE_PROVIDER, NEXT_PUBLIC_WEATHER_PROVIDER, ORBIT_AGENT_SECRET (testnet only), ORBIT_PQ_SEED_HEX

## HTTP API
- GET  /api/state            contract + provider on-chain stats
- GET  /api/providers/oracle | weather   live multi-source data
- POST /api/run  {provider: oracle|weather, fault: none|slow|drift|forge}   full lock -> call -> PQ-sign -> settle flow
- POST /api/reclaim {id}     payer reclaims an expired escrow
