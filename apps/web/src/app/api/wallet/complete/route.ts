import { NextResponse } from "next/server";
import { Keypair, scValToNative } from "@stellar/stellar-sdk";
import {
  CONTRACT_ID,
  explainContractError,
  explorerTx,
  invoke,
  ledgerNow,
  read,
  sc,
  server,
  xlmBalance,
} from "@/lib/chain";
import { checkRateLimit, requireJsonContentType } from "@/lib/http";
import { attestationMessage, hex, isValidHex32, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";
import { assertOrbitLockTx } from "@/lib/xdr-guard";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ORACLE_ADDR = process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "";
const WEATHER_ADDR = process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type OnchainEscrow = {
  payer: string;
  provider: string;
  amount: bigint | number | string;
  request_hash: Uint8Array | Buffer | number[];
  state: unknown;
  sponsored?: boolean;
};

export async function POST(req: Request) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const rlErr = checkRateLimit(req, "wallet-complete", 20, 60_000);
  if (rlErr) return rlErr;

  const body = await req.json().catch(() => ({}));
  const signedXdr = typeof body.signedXdr === "string" ? body.signedXdr.trim() : "";
  const requestHashHex = typeof body.requestHashHex === "string" ? body.requestHashHex.trim() : "";
  const relayerSecret = process.env.ORBIT_AGENT_SECRET;

  if (!signedXdr || !isValidHex32(requestHashHex)) {
    return NextResponse.json({ error: "Missing signedXdr or valid 64-hex requestHashHex." }, { status: 400 });
  }
  if (!relayerSecret || !CONTRACT_ID || !ORACLE_ADDR || !WEATHER_ADDR) {
    return NextResponse.json({ error: "Server relayer not configured." }, { status: 500 });
  }

  let validated;
  try {
    validated = assertOrbitLockTx(signedXdr, {
      expectedContractId: CONTRACT_ID,
      allowedProviders: [ORACLE_ADDR, WEATHER_ADDR],
      expectedRequestHashHex: requestHashHex,
      minTimeoutLedgers: 12,
      maxTimeoutLedgers: 360,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }

  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const s = server();
    const sent = await s.sendTransaction(validated.tx);
    if (sent.status !== "PENDING") {
      const detail = sent.status === "ERROR" ? JSON.stringify(sent.errorResult) : sent.status;
      return NextResponse.json({ error: `Transaction not accepted (${sent.status}): ${detail}` }, { status: 409 });
    }

    let id: bigint | null = null;
    for (let i = 0; i < 35; i++) {
      let r;
      try {
        r = await s.getTransaction(sent.hash);
      } catch {
        await sleep(1000);
        continue;
      }
      if (r.status === "SUCCESS") {
        if (!r.returnValue) throw new Error(`lock transaction succeeded without return value: ${sent.hash}`);
        id = BigInt(scValToNative(r.returnValue));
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

    // Derive ALL attestation inputs directly from on-chain Escrow state (never trust client fields)
    const escrow = (await read("escrow", [sc.u64(id)])) as OnchainEscrow | null;
    if (!escrow) throw new Error(`Escrow #${id} not found on-chain after confirmation.`);

    const isOpen =
      escrow.state === 0 ||
      escrow.state === "Open" ||
      (Array.isArray(escrow.state) && escrow.state[0] === "Open");
    if (!isOpen) {
      return NextResponse.json({ error: `Escrow #${id} is already settled.` }, { status: 409 });
    }

    const onchainReqHash = new Uint8Array(Buffer.from(escrow.request_hash as Uint8Array));
    const onchainProvider = escrow.provider;
    const onchainPayer = escrow.payer;
    const lockedAmount = BigInt(escrow.amount ?? 0);
    const sponsored = Boolean(escrow.sponsored);

    const providerName: "oracle" | "weather" | null =
      onchainProvider === ORACLE_ADDR ? "oracle" : onchainProvider === WEATHER_ADDR ? "weather" : null;
    if (!providerName) {
      return NextResponse.json(
        { error: `Unsupported provider ${onchainProvider} for automated verifier settlement.` },
        { status: 400 }
      );
    }

    const postLockBal = !sponsored ? await xlmBalance(onchainPayer).catch(() => 0n) : 0n;
    steps.push({
      step: sponsored
        ? `Escrow #${id} locked via Freighter (Sponsored Free-Trial)`
        : `Escrow #${id} locked via Freighter`,
      tx: sent.hash,
      url: explorerTx(sent.hash),
    });

    // Always run real provider with NO client-controlled fault injection
    const t0 = performance.now();
    const data = providerName === "oracle" ? await oracleProvider() : await weatherProvider(0);
    const latencyMs = Math.round(performance.now() - t0);
    const ok = data.quality_ok;
    const responseHash = sha256(JSON.stringify(data));
    steps.push({
      step: "Provider answered (live, verified)",
      detail: `${latencyMs} ms · ${data.sources_ok}/${data.readings.length} sources · ${data.quality_note}`,
    });

    const msg = attestationMessage({ id, requestHash: onchainReqHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    steps.push({ step: `ML-DSA-44 signature (${sig.length} B)`, detail: hex(sig).slice(0, 48) + "…" });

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
      settleError = explainContractError((e as Error).message.slice(0, 400));
      steps.push({ step: "Contract REJECTED the settlement", detail: settleError });
    }

    // Audit H-3 fix: include the pre-settlement `lockedAmount` so Wallet Δ accurately reflects
    // net change (-amount on Released, +2*amount on Refunded, -amount if still Open).
    const afterBal = !sponsored ? await xlmBalance(onchainPayer).catch(() => postLockBal) : 0n;
    const netDelta = sponsored ? 0n : afterBal - postLockBal - lockedAmount;
    const prov = await read("provider", [sc.addr(onchainProvider)]);

    return NextResponse.json({
      escrowId: id.toString(),
      fault: sponsored ? "sponsored" : "none",
      provider: providerName,
      ok,
      latencyMs,
      state,
      rejected: settleError !== null,
      lockTx: sent.hash,
      settleTx,
      steps,
      data,
      agentDeltaStroops: netDelta.toString(),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: explainContractError((e as Error).message.slice(0, 400)), steps }, { status: 500 });
  }
}
