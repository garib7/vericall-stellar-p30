import { NextResponse } from "next/server";
import { CONTRACT_ID, NETWORK_PASSPHRASE, RPC_URL, XLM_SAC, ledgerNow, read, sc } from "@/lib/chain";
import { hex, pqKeypair } from "@/lib/pq";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

type OnchainProvider = {
  price: bigint | number | string;
  max_latency_ms: number;
  bond: bigint | number | string;
  paused: boolean;
  served: number;
  breached: number;
};

type OnchainPromo = {
  pool: bigint | number | string;
  per_wallet: number;
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  try {
    const [ledger, nextIdRaw] = await Promise.all([ledgerNow(), read("next_id", [])]);
    const providers: Record<string, unknown> = {};

    for (const [k, addr] of [
      ["oracle", process.env.NEXT_PUBLIC_ORACLE_PROVIDER],
      ["weather", process.env.NEXT_PUBLIC_WEATHER_PROVIDER],
    ] as const) {
      if (!addr) continue;
      const [onchainRaw, promoRaw] = await Promise.all([
        read("provider", [sc.addr(addr)]),
        read("promo", [sc.addr(addr)]),
      ]);
      const p = onchainRaw as OnchainProvider | null;
      const pr = promoRaw as OnchainPromo | null;
      const priceStroops = p ? BigInt(p.price).toString() : "0";
      providers[k] = {
        address: addr,
        priceStroops,
        priceXlm: Number(priceStroops) / 1e7,
        maxLatencyMs: p?.max_latency_ms ?? 0,
        bondXlm: p ? Number(BigInt(p.bond)) / 1e7 : 0,
        paused: Boolean(p?.paused),
        served: Number(p?.served ?? 0),
        breached: Number(p?.breached ?? 0),
        promoPoolXlm: pr ? Number(BigInt(pr.pool)) / 1e7 : 0,
        promoPerWallet: Number(pr?.per_wallet ?? 0),
      };
    }

    const manifest = {
      x402Version: 1,
      protocol: "orbit-escrow",
      version: "2.0.0",
      network: "stellar-testnet",
      networkPassphrase: NETWORK_PASSPHRASE,
      protocolVersion: 30,
      rpcUrl: RPC_URL,
      contractId: CONTRACT_ID,
      asset: {
        code: "XLM",
        sac: XLM_SAC,
        decimals: 7,
      },
      verification: {
        scheme: "ML-DSA-44",
        cap: "CAP-0087",
        standard: "NIST FIPS 204",
        domainPrefix: "ORBIT2",
        context: "orbit-v2",
        signatureBytes: 2420,
        publicKeyBytes: 1312,
        publicKeyFingerprint: hex(pqKeypair().publicKey).slice(0, 32),
      },
      security: {
        slashMultiplier: 2,
        minBondRule: "bond >= 2 * price",
        slippageGuard: "max_price",
        spendGuard: "set_budget",
        killSwitch: "set_paused",
        antiSybilPromo: true,
        auditDoc: "https://github.com/garib7/vericall-stellar-p30/blob/main/SECURITY.md",
      },
      endpoints: {
        discovery: "/.well-known/x402",
        state: "/api/state",
        escrows: "/api/escrows",
        run: "/api/run",
        custom: "/api/custom",
        controls: "/api/controls",
        reclaim: "/api/reclaim",
        walletPrepareLock: "/api/wallet/prepare-lock",
        walletComplete: "/api/wallet/complete",
        oracleProvider: "/api/providers/oracle",
        weatherProvider: "/api/providers/weather",
      },
      providers,
      ledger,
      nextEscrowId: Number(nextIdRaw ?? 1),
    };

    return NextResponse.json(manifest, { status: 200, headers: CORS_HEADERS });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500, headers: CORS_HEADERS });
  }
}
