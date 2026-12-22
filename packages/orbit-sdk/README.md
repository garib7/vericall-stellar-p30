# @orbit-escrow/sdk

Zero-dependency JavaScript/TypeScript client for **Orbit Escrow v2** on Stellar Protocol 30 (ML-DSA-44 post-quantum attestation + SLA bond slashing).

## Quickstart

```js
import { OrbitClient } from "@orbit-escrow/sdk";

const orbit = new OrbitClient(); // defaults to https://orbit-escrow-stellar.vercel.app

// 1. Discover pricing, SLA bounds, promo pools, and contract metadata
const manifest = await orbit.discover();
console.log(manifest.contractId, manifest.providers);

// 2. Call a live provider with on-chain escrow & ML-DSA-44 verification
const btc = await orbit.runScenario("oracle", "none");
console.log(btc.escrowId, btc.state, btc.data.median);

// 3. Call any public HTTPS JSON API through the SSRF-safe gateway
const fx = await orbit.callCustomApi("https://open.er-api.com/v6/latest/USD", ["result", "rates.TRY"]);
console.log(fx.state, fx.ok);

// 4. Inspect recent on-chain audit trail
const audit = await orbit.getEscrows(10);
console.log(audit.escrows);
```

## Tests

```bash
npm test
```
