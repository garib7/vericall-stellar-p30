import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Contract, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE, explainContractError, read, sc, server } from "@/lib/chain";
import { checkRateLimit, requireJsonContentType } from "@/lib/http";
import { hex, sha256 } from "@/lib/pq";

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

  const body = await req.json().catch(() => ({}));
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

    // Read live on-chain price & max_latency_ms so both max_price and max_latency_ms guards match reality
    const onchainProv = (await read("provider", [sc.addr(providerAddr)])) as OnchainProvider | null;
    if (!onchainProv) {
      return NextResponse.json({ error: "Provider not registered on-chain." }, { status: 500 });
    }
    const maxPrice = BigInt(onchainProv.price);
    const maxLatencyMs = Number(onchainProv.max_latency_ms);

    const nonce = crypto.randomBytes(16).toString("hex");
    const requestHash = sha256(JSON.stringify({ wallet: payer, provider: name, sponsored, ts: Date.now(), nonce }));

    const op = sponsored
      ? new Contract(CONTRACT_ID).call(
          "lock_sponsored",
          sc.addr(payer),
          sc.addr(providerAddr),
          sc.bytes(requestHash),
          sc.u32(120),
          sc.i128(maxPrice),
          sc.u32(maxLatencyMs)
        )
      : new Contract(CONTRACT_ID).call(
          "lock",
          sc.addr(payer),
          sc.addr(providerAddr),
          sc.bytes(requestHash),
          sc.u32(120),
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

    return NextResponse.json({
      xdr: prepared.toXDR(),
      networkPassphrase: NETWORK_PASSPHRASE,
      requestHashHex: hex(requestHash),
      provider: name,
      fault: "none",
      sponsored,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message.slice(0, 400) }, { status: 500 });
  }
}
