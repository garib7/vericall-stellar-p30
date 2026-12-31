import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explainContractError, explorerTx, invoke, ledgerNow, read, sc } from "@/lib/chain";
import { checkRateLimit, parseStrictPositiveU64, requireJsonContentType } from "@/lib/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type RawEscrow = {
  state: unknown;
  expires_ledger: number;
};

/** Payer takes back an unsettled escrow after it expired (pre-checked to avoid wasting relayer gas). */
export async function POST(req: Request) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const rlErr = checkRateLimit(req, "reclaim", 20, 60_000);
  if (rlErr) return rlErr;

  const { id } = await req.json().catch(() => ({}));
  const secret = process.env.ORBIT_AGENT_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "server not configured" }, { status: 500 });

  // Audit L-3 fix: reject booleans (`true -> 1n`), objects, floats, negatives, and > u64::MAX
  const escrowId = parseStrictPositiveU64(id);
  if (escrowId === null) {
    return NextResponse.json({ ok: false, error: "invalid escrow id (expected positive uint64)" }, { status: 400 });
  }

  try {
    const [e, ledger] = await Promise.all([
      read("escrow", [sc.u64(escrowId)]) as Promise<RawEscrow | null>,
      ledgerNow(),
    ]);
    if (!e) return NextResponse.json({ ok: false, error: `Escrow #${escrowId} not found.` }, { status: 404 });

    const isOpen = e.state === 0 || e.state === "Open" || (Array.isArray(e.state) && e.state[0] === "Open");
    if (!isOpen) {
      return NextResponse.json({ ok: false, error: `Escrow #${escrowId} is no longer Open.` }, { status: 409 });
    }
    if (ledger <= Number(e.expires_ledger)) {
      const waitLedgers = Number(e.expires_ledger) - ledger + 1;
      return NextResponse.json(
        { ok: false, error: `Escrow #${escrowId} not expired yet (${waitLedgers} ledger(s) remaining).` },
        { status: 409 }
      );
    }

    const r = await invoke(Keypair.fromSecret(secret), "reclaim", [sc.u64(escrowId)]);
    return NextResponse.json({ ok: true, tx: r.hash, url: explorerTx(r.hash) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: explainContractError((e as Error).message.slice(0, 300)) }, { status: 409 });
  }
}
