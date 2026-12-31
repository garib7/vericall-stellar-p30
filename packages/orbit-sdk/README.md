# @orbit-escrow/sdk

Zero-dependency JavaScript/TypeScript client for **Orbit Escrow v2.3** on Stellar Protocol 30 (CAP-0087 `ML-DSA-44` post-quantum attestation + 2× SLA bond slashing + protocol treasury + real HTTP `402`).

> **Monorepo usage:** Import directly via `./packages/orbit-sdk/index.mjs` (local package in this repository).

## Quickstart

```js
import { OrbitClient } from "./packages/orbit-sdk/index.mjs";

const orbit = new OrbitClient(); // defaults to https://orbit-escrow-stellar.vercel.app

// 1. Discover pricing, SLA bounds, promo pools, and contract metadata
const manifest = await orbit.discover();
console.log(manifest.contractId, manifest.providers);

// 2. Real HTTP 402 Payment Required -> X-PAYMENT -> HTTP 200 handshake
const paid = await orbit.fetchWith402("oracle");
console.log(paid.challengeStatus, paid.responseStatus, paid.receipt.settleTx);

// 3. Call a live provider with on-chain escrow & ML-DSA-44 verification
const btc = await orbit.runScenario("oracle", "none");
console.log(btc.escrowId, btc.state, btc.data.median);

// 4. Call any public HTTPS JSON API through the socket-pinned SSRF-safe gateway
const fx = await orbit.callCustomApi("https://open.er-api.com/v6/latest/USD", ["result", "rates.TRY"]);
console.log(fx.state, fx.ok);

// 5. Run a sponsored free trial or safe round-trip security guards
const free = await orbit.runSponsored("weather");
const guard = await orbit.testBudgetGuard(0.1);
const ks = await orbit.testKillSwitch("weather");

// 6. Inspect recent on-chain audit trail
const audit = await orbit.getEscrows(10);
console.log(audit.escrows);
```

## Tests

```bash
cd packages/orbit-sdk && npm test
```
