import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explainContractError, explorerTx, invoke, ledgerNow, read, sc } from "@/lib/chain";
import { checkRateLimit, parseJsonBody, parseStrictPositiveU64, requireJsonContentType } from "@/lib/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type RawEscrow = {
  payer: string;
  amount: bigint | number | string;
  state: unknown;
  expires_ledger: number;
  sponsored?: boolean;
};

/** Reclaim an expired unsettled escrow and auto-crank pull-over-push claim() for non-sponsored payers. */
export async function POST(req: Request) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const rlErr = checkRateLimit(req, "reclaim", 30, 60_000);
  if (rlErr) return rlErr;

  const { id } = await parseJsonBody(req);
  const secret = process.env.ORBIT_AGENT_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "server not configured" }, { status: 500 });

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
      const remainingLedgers = Number(e.expires_ledger) - ledger + 1;
      return NextResponse.json(
        {
          ok: false,
          remainingLedgers,
          error: `Escrow #${escrowId} not expired yet (${remainingLedgers} ledger(s) remaining).`,
        },
        { status: 409 }
      );
    }

    const relayer = Keypair.fromSecret(secret);
    const r = await invoke(relayer, "reclaim", [sc.u64(escrowId)]);
    let claimTx: string | undefined;
    if (!e.sponsored && e.payer) {
      try {
        const cl = await invoke(relayer, "claim", [sc.addr(e.payer)]);
        claimTx = cl.hash;
      } catch {
        // Non-fatal: credit remains safely stored in Key::Claimable(e.payer)
      }
    }
    return NextResponse.json({
      ok: true,
      tx: r.hash,
      url: explorerTx(r.hash),
      claimTx,
      claimUrl: claimTx ? explorerTx(claimTx) : undefined,
      amountStroops: BigInt(e.amount ?? 0).toString(),
      sponsored: Boolean(e.sponsored),
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: explainContractError((e as Error).message.slice(0, 300)) }, { status: 409 });
  }
}
