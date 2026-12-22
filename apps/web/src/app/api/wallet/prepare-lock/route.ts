import { NextResponse } from "next/server";
import { Contract, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE, sc, server } from "@/lib/chain";
import { hex, sha256 } from "@/lib/pq";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Fault = "none" | "slow" | "drift" | "forge";

const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "",
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "",
} as const;

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const payer = typeof body.payer === "string" ? body.payer.trim() : "";
  const name = (body.provider === "weather" ? "weather" : "oracle") as keyof typeof PROVIDERS;
  const fault: Fault = ["slow", "drift", "forge"].includes(body.fault) ? body.fault : "none";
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

    const requestHash = sha256(
      JSON.stringify({ wallet: payer, provider: name, fault, sponsored, ts: Date.now(), n: Math.random() })
    );
    const timeout = fault === "forge" ? 4 : 120;
    const maxPrice = name === "oracle" ? 5_000_000 : 3_500_000;

    const op = sponsored
      ? new Contract(CONTRACT_ID).call(
          "lock_sponsored",
          sc.addr(payer),
          sc.addr(providerAddr),
          sc.bytes(requestHash),
          sc.u32(120)
        )
      : new Contract(CONTRACT_ID).call(
          "lock",
          sc.addr(payer),
          sc.addr(providerAddr),
          sc.bytes(requestHash),
          sc.u32(timeout),
          sc.i128(maxPrice)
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
      const msg = (e as Error).message || String(e);
      return NextResponse.json({ error: msg.slice(0, 400) }, { status: 409 });
    }

    return NextResponse.json({
      xdr: prepared.toXDR(),
      networkPassphrase: NETWORK_PASSPHRASE,
      requestHashHex: hex(requestHash),
      provider: name,
      fault,
      sponsored,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message.slice(0, 400) }, { status: 500 });
  }
}
