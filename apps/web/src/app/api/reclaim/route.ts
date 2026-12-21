import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explorerTx, invoke, sc } from "@/lib/chain";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Payer takes back an unsettled escrow after it expired. */
export async function POST(req: Request) {
  const { id } = await req.json().catch(() => ({}));
  const secret = process.env.ORBIT_AGENT_SECRET;
  if (!secret || id === undefined) return NextResponse.json({ error: "bad request" }, { status: 400 });
  try {
    const r = await invoke(Keypair.fromSecret(secret), "reclaim", [sc.u64(BigInt(id))]);
    return NextResponse.json({ ok: true, tx: r.hash, url: explorerTx(r.hash) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message.slice(0, 300) }, { status: 409 });
  }
}
