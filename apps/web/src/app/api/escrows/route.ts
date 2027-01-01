import { NextResponse } from "next/server";
import { CONTRACT_ID, ledgerNow, read, sc } from "@/lib/chain";

export const dynamic = "force-dynamic";

type RawEscrow = {
  payer: string;
  provider: string;
  amount: bigint | number | string;
  max_latency_ms?: number;
  pq_key_version?: number;
  request_hash: Uint8Array | Buffer | number[] | string;
  expires_ledger: number;
  state: unknown;
  slashed: bigint | number | string;
  sponsored?: boolean;
};

const STATE_MAP = ["Open", "Released", "Refunded", "Reclaimed"] as const;

function stateName(v: unknown): (typeof STATE_MAP)[number] {
  if (typeof v === "number") return STATE_MAP[v] ?? "Open";
  if (typeof v === "string") {
    if ((STATE_MAP as readonly string[]).includes(v)) return v as (typeof STATE_MAP)[number];
    const n = Number(v);
    if (!Number.isNaN(n) && STATE_MAP[n]) return STATE_MAP[n];
  }
  if (Array.isArray(v) && v.length > 0) return stateName(v[0]);
  return "Open";
}

function toHex(v: unknown): string {
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) return Buffer.from(v).toString("hex");
  if (Array.isArray(v)) return Buffer.from(v).toString("hex");
  return "";
}

function shortAddr(addr: string): string {
  if (!addr || addr.length < 10) return addr;
  return `${addr.slice(0, 5)}…${addr.slice(-4)}`;
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawLimit = Number(searchParams.get("limit") ?? 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, Math.trunc(rawLimit))) : 10;

    const [nextIdRaw, ledger] = await Promise.all([read("next_id", []), ledgerNow()]);
    const nextEscrowId = Number(nextIdRaw ?? 1);
    const last = nextEscrowId - 1;

    const ids: number[] = [];
    for (let id = last; id >= 1 && ids.length < limit; id--) {
      ids.push(id);
    }

    const oracleAddr = process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "";
    const weatherAddr = process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "";
    const customAddr = process.env.NEXT_PUBLIC_CUSTOM_PROVIDER || "";
    const providerLabel = (addr: string) =>
      addr === oracleAddr
        ? "oracle"
        : addr === weatherAddr
          ? "weather"
          : addr === customAddr
            ? "custom"
            : shortAddr(addr);

    const rows = await Promise.all(
      ids.map(async (id) => {
        const raw = (await read("escrow", [sc.u64(id)])) as RawEscrow | null;
        if (!raw) return null;
        const amountStroops = BigInt(raw.amount).toString();
        const slashedStroops = BigInt(raw.slashed ?? 0).toString();
        const sponsored = Boolean(raw.sponsored);
        const pqKeyVersion = Number(raw.pq_key_version ?? 1);
        return {
          id: String(id),
          payer: raw.payer,
          provider: raw.provider,
          providerName: providerLabel(raw.provider),
          amountStroops,
          amountXlm: Number(amountStroops) / 1e7,
          slashedStroops,
          slashedXlm: Number(slashedStroops) / 1e7,
          maxLatencyMs: Number(raw.max_latency_ms ?? 0),
          pqKeyVersion,
          state: stateName(raw.state),
          sponsored,
          expiresLedger: Number(raw.expires_ledger ?? 0),
          requestHash: toHex(raw.request_hash),
          attribution: {
            verifierKeyVersion: pqKeyVersion,
            liabilityModel: sponsored
              ? "provider-bond-slashed-to-treasury-admin-principal-restored"
              : "provider-bond-2x-slashed-to-payer-claimable",
            settledBy: "CAP-0087 ML-DSA-44",
          },
        };
      })
    );

    return NextResponse.json(
      {
        contract: CONTRACT_ID,
        nextEscrowId,
        ledger,
        escrows: rows.filter(Boolean),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
