import { NextResponse } from "next/server";
import { checkRateLimit } from "@/lib/http";
import { clampDrift, oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const rlErr = checkRateLimit(req, "providers-preview", 30, 60_000);
  if (rlErr) return rlErr;

  const { name } = await params;
  const rawDrift = Number(new URL(req.url).searchParams.get("drift") || 0);
  const drift = clampDrift(rawDrift);
  if (name === "oracle") return NextResponse.json(await oracleProvider());
  if (name === "weather") return NextResponse.json(await weatherProvider(drift));
  return NextResponse.json({ error: "unknown provider" }, { status: 404 });
}
