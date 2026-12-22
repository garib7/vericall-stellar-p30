import { NextResponse } from "next/server";
import { Keypair, StrKey, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, explorerTx, invoke, ledgerNow, read, sc, server, xlmBalance } from "@/lib/chain";
import { attestationMessage, hex, sha256, signAttestation, unhex } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Fault = "none" | "slow" | "drift" | "forge";

const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "",
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "",
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const signedXdr = typeof body.signedXdr === "string" ? body.signedXdr.trim() : "";
  const requestHashHex = typeof body.requestHashHex === "string" ? body.requestHashHex.trim() : "";
  const name = (body.provider === "weather" ? "weather" : "oracle") as keyof typeof PROVIDERS;
  const fault: Fault = ["slow", "drift", "forge"].includes(body.fault) ? body.fault : "none";
  const sponsored = Boolean(body.sponsored);
  const payer = typeof body.payer === "string" ? body.payer.trim() : "";
  const relayerSecret = process.env.ORBIT_AGENT_SECRET;
  const provider = PROVIDERS[name];

  if (!signedXdr || requestHashHex.length !== 64) {
    return NextResponse.json({ error: "Missing signedXdr or valid requestHashHex." }, { status: 400 });
  }
  if (!relayerSecret || !provider) {
    return NextResponse.json({ error: "Server relayer not configured." }, { status: 500 });
  }

  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const validPayer = StrKey.isValidEd25519PublicKey(payer);
    const before = validPayer && !sponsored ? await xlmBalance(payer).catch(() => 0n) : 0n;

    // 1. Submit user-signed lock/lock_sponsored TX
    const s = server();
    const tx = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
    const sent = await s.sendTransaction(tx);
    if (sent.status === "ERROR") {
      throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
    }

    let id: bigint | null = null;
    for (let i = 0; i < 40; i++) {
      const r = await s.getTransaction(sent.hash);
      if (r.status === "SUCCESS") {
        id = BigInt(scValToNative(r.returnValue!));
        break;
      }
      if (r.status === "FAILED") {
        throw new Error(`lock transaction failed on-chain: ${sent.hash}`);
      }
      await sleep(1000);
    }
    if (id === null) {
      throw new Error(`timeout waiting for ${sent.hash}`);
    }

    steps.push({
      step: sponsored
        ? `Escrow #${id} locked via Freighter (Sponsored Free-Trial)`
        : `Escrow #${id} locked via Freighter`,
      tx: sent.hash,
      url: explorerTx(sent.hash),
    });

    // 2. Call real provider & measure latency
    const t0 = performance.now();
    if (fault === "slow") await sleep(4300);
    const data = name === "oracle" ? await oracleProvider() : await weatherProvider(fault === "drift" ? 18 : 0);
    const latencyMs = Math.round(performance.now() - t0);
    const ok = data.quality_ok;
    const responseHash = sha256(JSON.stringify(data));
    steps.push({
      step: "Provider answered",
      detail: `${latencyMs} ms · ${data.sources_ok}/${data.readings.length} sources · ${data.quality_note}`,
    });

    // 3. Sign ORBIT2 ML-DSA-44 attestation
    const requestHash = unhex(requestHashHex);
    const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    if (fault === "forge") sig[14] ^= 1;
    steps.push({
      step: `ML-DSA-44 signature (${sig.length} B)${fault === "forge" ? " — 1 bit flipped" : ""}`,
      detail: hex(sig).slice(0, 48) + "…",
    });

    // 4. Permissionless settle relayed by server gas payer (payout/refund+slash go straight to user wallet or promo pool)
    const relayer = Keypair.fromSecret(relayerSecret);
    let settleError: string | null = null;
    let settleTx: string | null = null;
    let state = "Open";
    try {
      const st = await invoke(relayer, "settle", [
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
      settleError = (e as Error).message.slice(0, 400);
      steps.push({ step: "Contract REJECTED the settlement", detail: settleError });
    }

    const after = validPayer && !sponsored ? await xlmBalance(payer).catch(() => before) : 0n;
    const prov = await read("provider", [sc.addr(provider)]);
    return NextResponse.json({
      escrowId: id.toString(),
      fault: sponsored ? "sponsored" : fault,
      provider: name,
      ok,
      latencyMs,
      state,
      rejected: settleError !== null,
      lockTx: sent.hash,
      settleTx,
      steps,
      data,
      agentDeltaStroops: sponsored ? "0" : (after - before).toString(),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message.slice(0, 400), steps }, { status: 500 });
  }
}
