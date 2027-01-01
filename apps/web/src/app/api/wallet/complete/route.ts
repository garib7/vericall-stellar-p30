import { NextResponse } from "next/server";
import { Keypair, scValToNative } from "@stellar/stellar-sdk";
import {
  CONTRACT_ID,
  XLM_SAC,
  explainContractError,
  explorerTx,
  invoke,
  ledgerNow,
  read,
  sc,
  server,
} from "@/lib/chain";
import { checkRateLimit, parseJsonBody, requireJsonContentType } from "@/lib/http";
import { attestationMessage, hex, isValidHex32, sha256, signAttestation } from "@/lib/pq";
import { verifyPrepareToken } from "@/lib/prepare-token";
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
  max_latency_ms?: number;
  request_hash: Uint8Array | Buffer | number[];
  state: unknown;
  slashed?: bigint | number | string;
  sponsored?: boolean;
};

export async function POST(req: Request) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const rlErr = checkRateLimit(req, "wallet-complete", 20, 60_000);
  if (rlErr) return rlErr;

  const body = await parseJsonBody(req, 32 * 1024);
  const signedXdr = typeof body.signedXdr === "string" ? body.signedXdr.trim() : "";
  const requestHashHex = typeof body.requestHashHex === "string" ? body.requestHashHex.trim() : "";
  const prepareToken = typeof body.prepareToken === "string" ? body.prepareToken.trim() : "";
  const relayerSecret = process.env.ORBIT_AGENT_SECRET;

  if (!signedXdr || !isValidHex32(requestHashHex)) {
    return NextResponse.json({ error: "Missing signedXdr or valid 64-hex requestHashHex." }, { status: 400 });
  }
  if (!relayerSecret || !CONTRACT_ID || !ORACLE_ADDR || !WEATHER_ADDR) {
    return NextResponse.json({ error: "Server relayer not configured." }, { status: 500 });
  }

  let tokenClaims: ReturnType<typeof verifyPrepareToken> | null = null;
  if (prepareToken) {
    try {
      tokenClaims = verifyPrepareToken(prepareToken);
      if (tokenClaims.requestHashHex.toLowerCase() !== requestHashHex.toLowerCase()) {
        return NextResponse.json({ error: "prepareToken requestHashHex mismatch." }, { status: 400 });
      }
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 400 });
    }
  }

  let validated;
  try {
    validated = assertOrbitLockTx(signedXdr, {
      expectedContractId: CONTRACT_ID,
      expectedAssetSac: XLM_SAC,
      allowedProviders: tokenClaims ? [tokenClaims.provider] : [ORACLE_ADDR, WEATHER_ADDR],
      expectedRequestHashHex: requestHashHex,
      maxAllowedPrice: tokenClaims ? BigInt(tokenClaims.maxPrice) : undefined,
      maxAllowedLatencyMs: tokenClaims ? tokenClaims.maxLatencyMs : undefined,
    });
    if (tokenClaims) {
      if (validated.payer !== tokenClaims.payer) {
        throw new Error("Signed payer does not match prepareToken.");
      }
      if ((validated.fnName === "lock_sponsored") !== tokenClaims.sponsored) {
        throw new Error("Signed function does not match prepareToken sponsored flag.");
      }
    }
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
        if (!r.returnValue || (r.returnValue as { type?: string }).type !== "scvU64") {
          throw new Error(`lock transaction succeeded with invalid return value type: ${sent.hash}`);
        }
        id = BigInt(scValToNative(r.returnValue));
        if (id <= 0n) throw new Error(`Invalid escrow ID returned: ${id}`);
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
    const maxLatencyMs = Number(escrow.max_latency_ms ?? 0);
    const sponsored = Boolean(escrow.sponsored);

    // Cross-check confirmed on-chain Escrow matches validated XDR
    if (
      onchainPayer !== validated.payer ||
      onchainProvider !== validated.provider ||
      hex(onchainReqHash).toLowerCase() !== validated.requestHashHex.toLowerCase()
    ) {
      throw new Error(`On-chain Escrow #${id} does not match validated transaction parameters.`);
    }

    const providerName: "oracle" | "weather" | null =
      onchainProvider === ORACLE_ADDR ? "oracle" : onchainProvider === WEATHER_ADDR ? "weather" : null;
    if (!providerName) {
      return NextResponse.json(
        { error: `Unsupported provider ${onchainProvider} for automated verifier settlement.` },
        { status: 400 }
      );
    }

    steps.push({
      step: sponsored
        ? `Escrow #${id} locked via Freighter (Sponsored Free-Trial)`
        : `Escrow #${id} locked via Freighter`,
      tx: sent.hash,
      url: explorerTx(sent.hash),
    });

    // Always run real live provider (bypass cache) with ZERO fault injection
    const t0 = performance.now();
    const data = providerName === "oracle" ? await oracleProvider(true) : await weatherProvider(0, true);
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
    let slashedAmount = 0n;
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

      if (state === "Refunded" && !sponsored) {
        slashedAmount = lockedAmount * 2n;
        try {
          const cl = await invoke(relayer, "claim", [sc.addr(onchainPayer)]);
          steps.push({ step: "Refund + 2x slash claimed to Freighter wallet", tx: cl.hash, url: explorerTx(cl.hash) });
        } catch (ce) {
          steps.push({ step: "Refund credited to on-chain Claimable", detail: (ce as Error).message.slice(0, 140) });
        }
      }
    } catch (e) {
      settleError = explainContractError((e as Error).message.slice(0, 400));
      steps.push({ step: "Contract REJECTED the settlement", detail: settleError });
    }

    // Deterministic protocol delta from settled on-chain Escrow state (immune to RPC balance fallback errors)
    const netDelta = sponsored
      ? 0n
      : state === "Refunded"
        ? slashedAmount
        : -lockedAmount;

    const prov = await read("provider", [sc.addr(onchainProvider)]);

    return NextResponse.json({
      escrowId: id.toString(),
      fault: sponsored ? "sponsored" : "none",
      provider: providerName,
      ok,
      latencyMs,
      maxLatencyMs,
      state,
      rejected: settleError !== null,
      lockTx: sent.hash,
      settleTx,
      steps,
      data,
      agentDeltaStroops: netDelta.toString(),
      callFeeStroops: sponsored ? "0" : lockedAmount.toString(),
      prepareTokenVerified: Boolean(tokenClaims),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: explainContractError((e as Error).message.slice(0, 400)), steps }, { status: 500 });
  }
}
