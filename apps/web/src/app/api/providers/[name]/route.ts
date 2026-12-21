import { NextResponse } from "next/server";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const drift = Number(new URL(req.url).searchParams.get("drift") || 0);
  if (name === "oracle") return NextResponse.json(await oracleProvider());
  if (name === "weather") return NextResponse.json(await weatherProvider(drift));
  return NextResponse.json({ error: "unknown provider" }, { status: 404 });
}
