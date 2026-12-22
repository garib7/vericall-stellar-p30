import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { CONTRACT_ID, explorerContract, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { hex, pqKeypair } from "@/lib/pq";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const out: Record<string, unknown> = {
      network: "stellar-testnet",
      protocol: 30,
      contract: CONTRACT_ID,
      explorer: explorerContract(CONTRACT_ID),
      ledger: await ledgerNow(),
      nextEscrowId: Number(await read("next_id", [])),
      pqPublicKeyFingerprint: hex(pqKeypair().publicKey).slice(0, 32),
    };
    const secret = process.env.ORBIT_AGENT_SECRET;
    let agentAddr = "";
    if (secret) {
      agentAddr = Keypair.fromSecret(secret).publicKey();
      out.agent = agentAddr;
      out.agentBalanceXlm = Number(await xlmBalance(agentAddr)) / 1e7;
    }
    const providers: Record<string, unknown> = {};
    for (const [k, v] of [
      ["oracle", process.env.NEXT_PUBLIC_ORACLE_PROVIDER],
      ["weather", process.env.NEXT_PUBLIC_WEATHER_PROVIDER],
    ] as const) {
      if (v) {
        const [onchain, promo, promoUsed] = await Promise.all([
          read("provider", [sc.addr(v)]),
          read("promo", [sc.addr(v)]),
          agentAddr ? read("promo_used", [sc.addr(agentAddr), sc.addr(v)]) : Promise.resolve(0),
        ]);
        providers[k] = {
          address: v,
          onchain: jsonSafe(onchain),
          promo: jsonSafe(promo),
          promoUsed: Number(promoUsed ?? 0),
        };
      }
    }
    out.providers = providers;
    return NextResponse.json(out);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
