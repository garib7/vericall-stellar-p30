import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Contract, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE, explainContractError, read, sc, server } from "@/lib/chain";
import { checkRateLimit, parseJsonBody, requireJsonContentType } from "@/lib/http";
import { hex, sha256 } from "@/lib/pq";
import { signPrepareToken } from "@/lib/prepare-token";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "",
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "",
} as const;

type OnchainProvider = {
  price: bigint | number | string;
  max_latency_ms: number;
};

export async function POST(req: Request) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const rlErr = checkRateLimit(req, "wallet-prepare", 30, 60_000);
  if (rlErr) return rlErr;

  const body = await parseJsonBody(req);
  const payer = typeof body.payer === "string" ? body.payer.trim() : "";
  if (body.provider !== "oracle" && body.provider !== "weather") {
    return NextResponse.json({ error: "provider must be 'oracle' or 'weather'." }, { status: 400 });
  }
  const name = body.provider as keyof typeof PROVIDERS;
  const sponsored = Boolean(body.sponsored);
  const providerAddr = PROVIDERS[name];

  if (!StrKey.isValidEd25519PublicKey(payer)) {
    return NextResponse.json({ error: "Invalid Stellar public key (G...)." }, { status: 400 });
  }
  if (!CONTRACT_ID || !providerAddr) {
    return NextResponse.json({ error: "Server contract/provider configuration missing." }, { status: 500 });
  }

  try {
    const s = server();
    let account;
    try {
      account = await s.getAccount(payer);
    } catch {
      return NextResponse.json(
        {
          error:
            "Account not found on Stellar Testnet. Switch Freighter to TESTNET and fund this wallet with Friendbot (https://friendbot.stellar.org/?addr=" +
            payer +
            ").",
        },
        { status: 409 }
      );
    }

    const onchainProv = (await read("provider", [sc.addr(providerAddr)])) as OnchainProvider | null;
    if (!onchainProv) {
      return NextResponse.json({ error: "Provider not registered on-chain." }, { status: 500 });
    }
    const livePrice = BigInt(onchainProv.price);
    const liveLatencyMs = Number(onchainProv.max_latency_ms);

    // Optional UI-observed slippage ceilings (prevents rubber-stamping pre-lock price/SLA hikes)
    let maxPrice = livePrice;
    if (body.maxPriceStroops !== undefined && body.maxPriceStroops !== null && String(body.maxPriceStroops).trim() !== "") {
      const obs = String(body.maxPriceStroops).trim();
      if (!/^[1-9]\d{0,20}$/.test(obs)) {
        return NextResponse.json({ error: "Invalid maxPriceStroops." }, { status: 400 });
      }
      const uiMaxPrice = BigInt(obs);
      if (livePrice > uiMaxPrice) {
        return NextResponse.json(
          { error: `PriceSlippage (#12): live provider price (${livePrice}) exceeds your observed max (${uiMaxPrice}). Refresh state.` },
          { status: 409 }
        );
      }
      maxPrice = uiMaxPrice;
    }

    let maxLatencyMs = liveLatencyMs;
    if (body.maxLatencyMs !== undefined && body.maxLatencyMs !== null) {
      const uiMaxLatency = Number(body.maxLatencyMs);
      if (!Number.isInteger(uiMaxLatency) || uiMaxLatency <= 0 || uiMaxLatency > 60_000) {
        return NextResponse.json({ error: "Invalid maxLatencyMs." }, { status: 400 });
      }
      if (liveLatencyMs > uiMaxLatency) {
        return NextResponse.json(
          { error: `SlaSlippage (#16): live provider SLA (${liveLatencyMs} ms) exceeds your observed max (${uiMaxLatency} ms). Refresh state.` },
          { status: 409 }
        );
      }
      maxLatencyMs = uiMaxLatency;
    }

    // v2.3: sponsored timeout capped at <= 36 ledgers (use 30); paid uses 120
    const timeoutLedgers = sponsored ? 30 : 120;
    const nonce = crypto.randomBytes(16).toString("hex");
    const requestHash = sha256(JSON.stringify({ wallet: payer, provider: name, sponsored, ts: Date.now(), nonce }));
    const requestHashHex = hex(requestHash);

    const op = new Contract(CONTRACT_ID).call(
      sponsored ? "lock_sponsored" : "lock",
      sc.addr(payer),
      sc.addr(providerAddr),
      sc.bytes(requestHash),
      sc.u32(timeoutLedgers),
      sc.i128(maxPrice),
      sc.u32(maxLatencyMs)
    );

    const tx = new TransactionBuilder(account, {
      fee: "2000000",
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(op)
      .setTimeout(90)
      .build();

    let prepared;
    try {
      prepared = await s.prepareTransaction(tx);
    } catch (e) {
      const msg = explainContractError((e as Error).message || String(e));
      return NextResponse.json({ error: msg.slice(0, 400) }, { status: 409 });
    }

    const prepareToken = signPrepareToken({
      requestHashHex,
      payer,
      provider: providerAddr,
      sponsored,
      maxPrice: maxPrice.toString(),
      maxLatencyMs,
    });

    return NextResponse.json({
      xdr: prepared.toXDR(),
      networkPassphrase: NETWORK_PASSPHRASE,
      requestHashHex,
      prepareToken,
      provider: name,
      maxPriceStroops: maxPrice.toString(),
      maxLatencyMs,
      timeoutLedgers,
      fault: "none",
      sponsored,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message.slice(0, 400) }, { status: 500 });
  }
}
