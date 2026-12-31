# Stellar Protocol 30 — CAP-0087 `ML-DSA-44` Benchmark

Measured directly via Soroban RPC + `stellar xdr decode` against live Testnet v2.2 contract `CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK` on **2026-12-31**.

- **Contract:** [CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK](https://stellar.expert/explorer/testnet/contract/CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK)
- **Benchmark Lock TX:** [`378d2b494a8c5786…`](https://stellar.expert/explorer/testnet/tx/378d2b494a8c57865f5cefbc0dd68e5650c6909841bc385dc5b2bf6d27d72afa)
- **Benchmark Settle TX (Escrow #1):** [`f5f22220a2bc3be9…`](https://stellar.expert/explorer/testnet/tx/f5f22220a2bc3be9fe80e1e5fb41789d943b1be4c75e974f6348653c42dbd929)
- **Cryptographic Primitive:** NIST FIPS 204 `ML-DSA-44` (1,312 B public key, 2,420 B signature, `orbit-v2` context)
- **Soroban Tx CPU Budget Reference:** `100,000,000` instructions

| Entrypoint | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---:|---:|---:|---:|---:|
| `lock()` | `1,359,720` | 1.36% | `144` | `4,256` | `153,575` stroops (0.01536 XLM) |
| `lock_sponsored()` | `1,460,453` | 1.46% | `0` | `4,632` | `424,689` stroops (0.04247 XLM) |
| `settle()` | `3,044,640` | 3.04% | `144` | `1,228` | `20,691` stroops (0.00207 XLM) |

## Key Takeaway
Native host-function verification (`env.crypto().ml_dsa_44_verify`) via Stellar Protocol 30 **CAP-0087** executes a full post-quantum escrow settlement (versioned key lookup + ML-DSA-44 signature verification + snapshotted SLA check + bond encumbrance release + SAC token transfer + 30-day core TTL bumps) using only **3.04%** of a single transaction's CPU budget for **0.00207 XLM** in resource fee. Pure-WASM lattice verification inside a smart contract would typically exceed Soroban's instruction limit.
