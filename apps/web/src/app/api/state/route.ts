import { NextResponse } from "next/server";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { CONTRACT_ID, explorerContract, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { pqPublicKeyFingerprint } from "@/lib/pq";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const payerParam = (searchParams.get("payer") || "").trim();
    const validParamPayer = payerParam && StrKey.isValidEd25519PublicKey(payerParam) ? payerParam : "";

    const [ledger, nextIdRaw, treasuryRaw, pqVerRaw] = await Promise.all([
      ledgerNow(),
      read("next_id", []),
      read("treasury", []).catch(() => 0n),
      read("pq_version", []).catch(() => 1),
    ]);
    const treasuryStroops = BigInt((treasuryRaw as bigint | number | string) ?? 0).toString();
    const out: Record<string, unknown> = {
      network: "stellar-testnet",
      protocol: 30,
      version: "2.3.0",
      contract: CONTRACT_ID,
      explorer: explorerContract(CONTRACT_ID),
      ledger,
      nextEscrowId: Number(nextIdRaw ?? 1),
      pqVersion: Number(pqVerRaw ?? 1),
      pqPublicKeyFingerprint: pqPublicKeyFingerprint(),
      treasuryStroops,
      treasuryXlm: Number(treasuryStroops) / 1e7,
    };

    const secret = process.env.ORBIT_AGENT_SECRET;
    let agentAddr = "";
    if (secret) {
      agentAddr = Keypair.fromSecret(secret).publicKey();
      const [bal, budgetRaw] = await Promise.all([
        xlmBalance(agentAddr),
        read("budget", [sc.addr(agentAddr)]).catch(() => 0n),
      ]);
      out.agent = agentAddr;
      out.agentBalanceXlm = Number(bal) / 1e7;
      out.agentBudgetStroops = BigInt((budgetRaw as bigint | number | string) ?? 0).toString();
      out.agentBudgetXlm = Number(out.agentBudgetStroops) / 1e7;
    }

    const promoSubject = validParamPayer || agentAddr;
    out.promoSubject = promoSubject;
    if (promoSubject) {
      const clRaw = await read("claimable", [sc.addr(promoSubject)]).catch(() => 0n);
      out.claimableStroops = BigInt((clRaw as bigint | number | string) ?? 0).toString();
      out.claimableXlm = Number(out.claimableStroops) / 1e7;
    }

    const providers: Record<string, unknown> = {};
    for (const [k, v] of [
      ["oracle", process.env.NEXT_PUBLIC_ORACLE_PROVIDER],
      ["weather", process.env.NEXT_PUBLIC_WEATHER_PROVIDER],
      ["custom", process.env.NEXT_PUBLIC_CUSTOM_PROVIDER],
    ] as const) {
      if (v) {
        const [onchain, promo, promoUsed] = await Promise.all([
          read("provider", [sc.addr(v)]),
          read("promo", [sc.addr(v)]),
          promoSubject ? read("promo_used", [sc.addr(promoSubject), sc.addr(v)]) : Promise.resolve(0),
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
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
