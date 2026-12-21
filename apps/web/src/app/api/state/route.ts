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
      pqPublicKeyFingerprint: hex(pqKeypair().publicKey).slice(0, 32),
    };
    const secret = process.env.ORBIT_AGENT_SECRET;
    if (secret) {
      const a = Keypair.fromSecret(secret).publicKey();
      out.agent = a;
      out.agentBalanceXlm = Number(await xlmBalance(a)) / 1e7;
    }
    out.providers = {};
    for (const [k, v] of [
      ["oracle", process.env.NEXT_PUBLIC_ORACLE_PROVIDER],
      ["weather", process.env.NEXT_PUBLIC_WEATHER_PROVIDER],
    ] as const) {
      if (v) (out.providers as Record<string, unknown>)[k] = { address: v, onchain: jsonSafe(await read("provider", [sc.addr(v)])) };
    }
    return NextResponse.json(out);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
