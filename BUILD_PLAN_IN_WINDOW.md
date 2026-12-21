# Clean in-window rebuild (started 2026-12-22, deadline 2026-12-29 23:00 TR)

Rule §5: only work done during the submission period is scored.
Policy: new repo, new code written from scratch in this window, real commit timestamps (no date rewriting).
The old private prototype (Dec 11-12) is NOT copied; only design ideas are reused.

## Phases (each = real commits)
1. Contract `contracts/orbit-escrow` (Soroban, Protocol 30): ML-DSA-44 verify, SLA escrow, refund on breach, tests.
2. Deploy script (Testnet) + real TX proofs.
3. Web app (Next.js): provider endpoints, escrow flow UI, audit trail.
4. SDK / CLI / docs, i18n.
5. Public Vercel deploy (SSO off), live E2E.
6. Demo video (user records), DoraHacks submit by Dec 28.
