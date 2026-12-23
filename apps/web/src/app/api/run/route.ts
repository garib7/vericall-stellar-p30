import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explainContractError, explorerTx, invoke, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Fault = "none" | "slow" | "drift" | "forge";
const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER!,
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER!,
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const name = (body.provider === "weather" ? "weather" : "oracle") as keyof typeof PROVIDERS;
  const fault: Fault = ["slow", "drift", "forge"].includes(body.fault) ? body.fault : "none";
  const secret = process.env.ORBIT_AGENT_SECRET;
  if (!secret) return NextResponse.json({ error: "server not configured" }, { status: 500 });
  const agent = Keypair.fromSecret(secret);
  const provider = PROVIDERS[name];
  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const before = await xlmBalance(agent.publicKey());
    const nonce = crypto.randomBytes(16).toString("hex");
    const requestHash = sha256(JSON.stringify({ name, fault, ts: Date.now(), nonce }));

    // 1. lock funds (with v2.1 max_price slippage guard + bond encumbrance + SLA snapshot)
    const timeout = fault === "forge" ? 4 : 120;
    const maxPrice = name === "oracle" ? 5_000_000 : 3_500_000;
    const lock = await invoke(agent, "lock", [
      sc.addr(agent.publicKey()),
      sc.addr(provider),
      sc.bytes(requestHash),
      sc.u32(timeout),
      sc.i128(maxPrice),
    ]);
    const id = BigInt(lock.value as bigint);
    steps.push({ step: `Escrow #${id} locked`, tx: lock.hash, url: explorerTx(lock.hash) });

    // 2. call the provider and measure latency
    const t0 = performance.now();
    if (fault === "slow") await sleep(4300); // provider stalls past its 3500 ms SLA
    const data = name === "oracle" ? await oracleProvider() : await weatherProvider(fault === "drift" ? 18 : 0);
    const latencyMs = Math.round(performance.now() - t0);
    const ok = data.quality_ok;
    const responseHash = sha256(JSON.stringify(data));
    steps.push({
      step: "Provider answered",
      detail: `${latencyMs} ms · ${data.sources_ok}/${data.readings.length} sources · ${data.quality_note}`,
    });

    // 3. verifier signs the outcome with ML-DSA-44
    const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    if (fault === "forge") sig[14] ^= 1; // flip ONE bit
    steps.push({
      step: `ML-DSA-44 signature (${sig.length} B)${fault === "forge" ? " — 1 bit flipped" : ""}`,
      detail: hex(sig).slice(0, 48) + "…",
    });

    // 4. settle on-chain
    let settleError: string | null = null;
    let settleTx: string | null = null;
    let state = "Open";
    try {
      const st = await invoke(agent, "settle", [
        sc.u64(id),
        sc.bytes(responseHash),
        sc.u32(latencyMs),
        sc.bool(ok),
        sc.bytes(sig),
      ]);
      settleTx = st.hash;
      state = ["Open", "Released", "Refunded", "Reclaimed"][Number(st.value)] ?? String(st.value);
      steps.push({ step: `Settled on-chain → ${state}`, tx: st.hash, url: explorerTx(st.hash) });
    } catch (e) {
      settleError = explainContractError((e as Error).message.slice(0, 400));
      steps.push({ step: "Contract REJECTED the settlement", detail: settleError });
    }

    const after = await xlmBalance(agent.publicKey());
    const prov = await read("provider", [sc.addr(provider)]);
    return NextResponse.json({
      escrowId: id.toString(),
      fault,
      provider: name,
      ok,
      latencyMs,
      state,
      rejected: settleError !== null,
      lockTx: lock.hash,
      settleTx,
      steps,
      data,
      agentDeltaStroops: (after - before).toString(),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: explainContractError((e as Error).message), steps }, { status: 500 });
  }
}
