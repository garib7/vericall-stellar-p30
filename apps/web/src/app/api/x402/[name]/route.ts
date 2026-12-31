import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import {
  CONTRACT_ID,
  XLM_SAC,
  explainContractError,
  explorerTx,
  invoke,
  read,
  sc,
} from "@/lib/chain";
import { checkRateLimit } from "@/lib/http";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CORS_HEADERS = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-PAYMENT, Payment-Signature",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE",
};

type OnchainProvider = {
  price: bigint | number | string;
  max_latency_ms: number;
  bond: bigint | number | string;
  encumbered?: bigint | number | string;
  paused: boolean;
  self_paused?: boolean;
};

type OnchainPromo = {
  pool: bigint | number | string;
  per_wallet: number;
};

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  if (name !== "oracle" && name !== "weather") {
    return NextResponse.json(
      { error: "Unknown x402 resource. Use /api/x402/oracle or /api/x402/weather." },
      { status: 404, headers: CORS_HEADERS }
    );
  }

  const providerAddr =
    name === "oracle" ? process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "" : process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "";
  if (!providerAddr || !CONTRACT_ID) {
    return NextResponse.json({ error: "Server not configured" }, { status: 500, headers: CORS_HEADERS });
  }

  let p: OnchainProvider | null = null;
  let pr: OnchainPromo | null = null;
  try {
    const [pRaw, promoRaw] = await Promise.all([
      read("provider", [sc.addr(providerAddr)]),
      read("promo", [sc.addr(providerAddr)]),
    ]);
    p = pRaw as OnchainProvider | null;
    pr = promoRaw as OnchainPromo | null;
  } catch (e) {
    return NextResponse.json(
      { error: `Upstream Stellar RPC unavailable: ${(e as Error).message.slice(0, 180)}` },
      { status: 503, headers: CORS_HEADERS }
    );
  }

  if (!p) {
    return NextResponse.json({ error: "Provider is not registered on-chain." }, { status: 503, headers: CORS_HEADERS });
  }

  const priceStroops = BigInt(p.price).toString();
  const maxLatencyMs = Number(p.max_latency_ms);
  const origin = new URL(req.url).origin;
  const paymentHeader = (req.headers.get("x-payment") || req.headers.get("payment-signature") || "").trim();

  if (!paymentHeader) {
    const reqPayload = {
      x402Version: 1,
      error: "Payment Required",
      accepts: [
        {
          scheme: "orbit-escrow-p30",
          network: "stellar:testnet",
          asset: XLM_SAC,
          payTo: CONTRACT_ID,
          maxAmountRequired: priceStroops,
          resource: `/api/x402/${name}`,
          description:
            name === "oracle"
              ? "Live 5-exchange BTC/USD median oracle backed by 2x SLA bond & ML-DSA-44 verification"
              : "Live 3-agency Istanbul weather quorum backed by 2x SLA bond & ML-DSA-44 verification",
          mimeType: "application/json",
          maxTimeoutSeconds: 600,
          extra: {
            provider: name,
            providerAddress: providerAddr,
            maxLatencyMs,
            slashMultiplier: 2,
            verifierScheme: "ML-DSA-44",
            cap: "CAP-0087",
            bondXlm: Number(BigInt(p.bond)) / 1e7,
            encumberedXlm: Number(BigInt(p.encumbered ?? 0)) / 1e7,
            promoPoolXlm: pr ? Number(BigInt(pr.pool)) / 1e7 : 0,
          },
        },
      ],
      howToPay: {
        demoCurl: `curl -i -H "X-PAYMENT: demo" ${origin}/api/x402/${name}`,
        discovery: "/.well-known/x402",
        sdk: `new OrbitClient().fetchWith402('${name}')`,
      },
    };

    return NextResponse.json(reqPayload, {
      status: 402,
      headers: {
        ...CORS_HEADERS,
        "PAYMENT-REQUIRED": b64(reqPayload),
        "WWW-Authenticate": `x402 scheme="orbit-escrow-p30", network="stellar:testnet", resource="/api/x402/${name}"`,
      },
    });
  }

  // Pass CORS headers on 429 so browser SDK clients can read Retry-After cleanly
  const rlErr = checkRateLimit(req, "x402", 15, 60_000, CORS_HEADERS);
  if (rlErr) return rlErr;

  let isDemo = paymentHeader.toLowerCase() === "demo";
  if (!isDemo) {
    try {
      const decoded = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8"));
      if (decoded?.mode === "demo") isDemo = true;
    } catch {}
  }

  if (!isDemo) {
    return NextResponse.json(
      {
        error:
          "Unsupported X-PAYMENT header. Pass 'X-PAYMENT: demo' to execute a live Testnet escrow call, or use Freighter via /api/wallet/prepare-lock.",
      },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const secret = process.env.ORBIT_AGENT_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Demo agent not configured" }, { status: 500, headers: CORS_HEADERS });
  }

  let escrowIdStr: string | undefined;
  let lockHash: string | undefined;
  try {
    const agent = Keypair.fromSecret(secret);
    const nonce = crypto.randomBytes(16).toString("hex");
    const requestHash = sha256(JSON.stringify({ x402: true, name, ts: Date.now(), nonce }));

    const lock = await invoke(agent, "lock", [
      sc.addr(agent.publicKey()),
      sc.addr(providerAddr),
      sc.bytes(requestHash),
      sc.u32(120),
      sc.i128(BigInt(priceStroops)),
      sc.u32(maxLatencyMs),
    ]);
    const id = BigInt(lock.value as bigint);
    escrowIdStr = id.toString();
    lockHash = lock.hash;

    const t0 = performance.now();
    const data = name === "oracle" ? await oracleProvider(true) : await weatherProvider(0, true);
    const latencyMs = Math.round(performance.now() - t0);
    const ok = data.quality_ok;
    const responseHash = sha256(JSON.stringify(data));

    const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);

    const st = await invoke(agent, "settle", [
      sc.u64(id),
      sc.bytes(responseHash),
      sc.u32(latencyMs),
      sc.bool(ok),
      sc.bytes(sig),
    ]);
    const state = ["Open", "Released", "Refunded", "Reclaimed"][Number(st.value)] ?? String(st.value);
    let claimTx: string | undefined;
    if (state === "Refunded") {
      try {
        const cl = await invoke(agent, "claim", [sc.addr(agent.publicKey())]);
        claimTx = cl.hash;
      } catch {}
    }

    const paymentReceipt = {
      x402Version: 1,
      scheme: "orbit-escrow-p30",
      verifierScheme: "ML-DSA-44",
      escrowId: id.toString(),
      state,
      latencyMs,
      lockTx: lock.hash,
      settleTx: st.hash,
      ...(claimTx ? { claimTx } : {}),
      explorerUrl: explorerTx(st.hash),
      sigPrefix: hex(sig).slice(0, 32),
    };

    const encodedReceipt = b64(paymentReceipt);
    const status = state === "Released" ? 200 : 502;
    return NextResponse.json(
      { data, receipt: paymentReceipt },
      {
        status,
        headers: {
          ...CORS_HEADERS,
          "X-PAYMENT-RESPONSE": encodedReceipt,
          "PAYMENT-RESPONSE": encodedReceipt,
        },
      }
    );
  } catch (e) {
    return NextResponse.json(
      {
        error: explainContractError((e as Error).message.slice(0, 400)),
        ...(escrowIdStr ? { escrowId: escrowIdStr, lockTx: lockHash } : {}),
      },
      { status: 409, headers: CORS_HEADERS }
    );
  }
}
