import { Address, StrKey, Transaction, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE, XLM_SAC } from "./chain";
import { hex } from "./pq";

export const MAX_LOCK_XDR_LENGTH = 16_384;
export const MAX_LOCK_FEE_STROOPS = 5_000_000n; // 0.5 XLM inclusion-fee ceiling

export interface ValidatedLockTx {
  tx: Transaction;
  fnName: "lock" | "lock_sponsored";
  payer: string;
  provider: string;
  timeoutLedgers: number;
  maxPrice: bigint;
  maxLatencyMs: number;
  requestHashHex: string;
}

/**
 * Strictly validate a Stellar lock / lock_sponsored XDR (Audit H-01 complete 6/6 arg fix).
 * - Caps XDR size, rejects FeeBumpTransaction, requires 1 op with no op-level source override
 * - Requires empty memo, bounded fee (<= 0.5 XLM), and signature (unless requireSigned: false)
 * - Validates ScVal discriminants & bounds for ALL 6 arguments:
 *   [0] payer (scvAddress, Ed25519 G... == tx.source)
 *   [1] provider (scvAddress, allowedProviders)
 *   [2] request_hash (scvBytes, 32 bytes, expectedRequestHashHex)
 *   [3] timeout_ledgers (scvU32, 13..=360 paid / <=36 sponsored)
 *   [4] max_price (scvI128, > 0n & <= maxAllowedPrice)
 *   [5] max_latency_ms (scvU32, 1..=60_000 & <= maxAllowedLatencyMs)
 * - Validates any Soroban auth entries target only CONTRACT_ID and XLM_SAC::transfer
 */
export function assertOrbitLockTx(
  signedXdr: string,
  opts: {
    expectedContractId?: string;
    expectedAssetSac?: string;
    networkPassphrase?: string;
    allowedProviders?: string[];
    expectedRequestHashHex?: string;
    minTimeoutLedgers?: number;
    maxTimeoutLedgers?: number;
    maxAllowedPrice?: bigint;
    maxAllowedLatencyMs?: number;
    requireSigned?: boolean;
  } = {}
): ValidatedLockTx {
  if (!signedXdr || signedXdr.length > MAX_LOCK_XDR_LENGTH) {
    throw new Error(`Signed XDR must be non-empty and at most ${MAX_LOCK_XDR_LENGTH} chars.`);
  }
  const expectedContractId = opts.expectedContractId ?? CONTRACT_ID;
  const expectedAssetSac = opts.expectedAssetSac ?? XLM_SAC;
  const networkPassphrase = opts.networkPassphrase ?? NETWORK_PASSPHRASE;
  const requireSigned = opts.requireSigned ?? true;

  const parsed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  if (!(parsed instanceof Transaction)) {
    throw new Error("FeeBumpTransaction is not accepted; submit a standard Transaction.");
  }
  if (requireSigned && (!parsed.signatures || parsed.signatures.length < 1)) {
    throw new Error("Transaction must carry at least 1 signature.");
  }
  if (parsed.memo && parsed.memo.type !== "none") {
    throw new Error("Transaction memo must be empty.");
  }
  if (BigInt(parsed.fee) > MAX_LOCK_FEE_STROOPS) {
    throw new Error(`Transaction fee (${parsed.fee}) exceeds ceiling (${MAX_LOCK_FEE_STROOPS}).`);
  }
  if (!parsed.operations || parsed.operations.length !== 1) {
    throw new Error("Signed transaction must contain exactly 1 operation.");
  }

  const op = parsed.operations[0];
  if (op.source) {
    throw new Error("Operation-level source override is not allowed.");
  }
  if (op.type !== "invokeHostFunction") {
    throw new Error("Operation must be a Soroban invokeHostFunction call.");
  }
  if (!op.func || op.func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("Operation must be a Soroban invokeContract call.");
  }

  const invokeArgs = op.func.invokeContract;
  const targetContract = Address.fromScAddress(invokeArgs.contractAddress).toString();
  const fnName = invokeArgs.functionName.toString();

  if (!expectedContractId || targetContract !== expectedContractId) {
    throw new Error(`Unexpected target contract (${targetContract}). Must target ${expectedContractId}.`);
  }
  if (fnName !== "lock" && fnName !== "lock_sponsored") {
    throw new Error(`Unexpected contract function '${fnName}'. Only lock / lock_sponsored allowed.`);
  }

  const rawArgs = invokeArgs.args || [];
  if (rawArgs.length !== 6) {
    throw new Error(`Expected 6 v2.3 ${fnName} arguments, got ${rawArgs.length}.`);
  }

  // Strict ScVal type checks (blocks scvString / non-UTF8 coercion bypasses)
  const scType = (v: unknown) => (v as { type?: string })?.type;
  if (scType(rawArgs[0]) !== "scvAddress") throw new Error("arg[0] payer must be scvAddress.");
  if (scType(rawArgs[1]) !== "scvAddress") throw new Error("arg[1] provider must be scvAddress.");
  if (scType(rawArgs[2]) !== "scvBytes") throw new Error("arg[2] request_hash must be scvBytes.");
  if (scType(rawArgs[3]) !== "scvU32") throw new Error("arg[3] timeout_ledgers must be scvU32.");
  if (scType(rawArgs[4]) !== "scvI128") throw new Error("arg[4] max_price must be scvI128.");
  if (scType(rawArgs[5]) !== "scvU32") throw new Error("arg[5] max_latency_ms must be scvU32.");

  const payer = String(scValToNative(rawArgs[0]));
  if (!StrKey.isValidEd25519PublicKey(payer)) {
    throw new Error("payer must be a valid Ed25519 G... public key.");
  }
  if (payer !== parsed.source) {
    throw new Error(`payer (${payer}) must match transaction source (${parsed.source}).`);
  }

  const provider = String(scValToNative(rawArgs[1]));
  if (!StrKey.isValidEd25519PublicKey(provider) && !StrKey.isValidContract(provider)) {
    throw new Error("provider must be a valid Stellar address.");
  }
  if (payer === provider) {
    throw new Error("Self-dealing (payer == provider) is not allowed.");
  }
  if (opts.allowedProviders && opts.allowedProviders.length > 0 && !opts.allowedProviders.includes(provider)) {
    throw new Error(`Unsupported provider (${provider}) in signed transaction.`);
  }

  const reqHashRaw = scValToNative(rawArgs[2]);
  if (!(reqHashRaw instanceof Uint8Array) || reqHashRaw.length !== 32) {
    throw new Error("Invalid 32-byte request_hash argument in transaction.");
  }
  const requestHashHex = hex(reqHashRaw);
  if (opts.expectedRequestHashHex && requestHashHex.toLowerCase() !== opts.expectedRequestHashHex.toLowerCase()) {
    throw new Error("Signed request_hash does not match expected requestHashHex.");
  }

  const timeoutLedgers = Number(scValToNative(rawArgs[3]));
  const minTimeout = opts.minTimeoutLedgers ?? 13;
  const maxTimeout = opts.maxTimeoutLedgers ?? (fnName === "lock_sponsored" ? 36 : 360);
  if (!Number.isInteger(timeoutLedgers) || timeoutLedgers < minTimeout || timeoutLedgers > maxTimeout) {
    throw new Error(`timeout_ledgers (${timeoutLedgers}) must be between ${minTimeout} and ${maxTimeout}.`);
  }

  const maxPrice = BigInt(scValToNative(rawArgs[4]) as bigint | number | string);
  if (maxPrice <= 0n) {
    throw new Error("max_price must be positive.");
  }
  if (opts.maxAllowedPrice !== undefined && maxPrice > opts.maxAllowedPrice) {
    throw new Error(`max_price (${maxPrice}) exceeds allowed ceiling (${opts.maxAllowedPrice}).`);
  }

  const maxLatencyMs = Number(scValToNative(rawArgs[5]));
  if (!Number.isInteger(maxLatencyMs) || maxLatencyMs <= 0 || maxLatencyMs > 60_000) {
    throw new Error(`max_latency_ms (${maxLatencyMs}) must be between 1 and 60000.`);
  }
  if (opts.maxAllowedLatencyMs !== undefined && maxLatencyMs > opts.maxAllowedLatencyMs) {
    throw new Error(`max_latency_ms (${maxLatencyMs}) exceeds allowed ceiling (${opts.maxAllowedLatencyMs}).`);
  }

  // Validate Soroban authorization entries (when present after prepareTransaction)
  const auths = (op as { auth?: Array<{ credentials?: { type?: string }; rootInvocation?: { function?: { type?: string; contractFn?: { contractAddress: unknown; functionName: unknown } }; subInvocations?: unknown[] } }> }).auth;
  if (Array.isArray(auths)) {
    for (const entry of auths) {
      if (entry.credentials?.type !== "sorobanCredentialsSourceAccount") {
        throw new Error("Unsupported Soroban auth credential type.");
      }
      const root = entry.rootInvocation;
      if (root?.function?.type === "sorobanAuthorizedFunctionTypeContractFn" && root.function.contractFn) {
        const rContract = Address.fromScAddress(root.function.contractFn.contractAddress as never).toString();
        const rFn = String(root.function.contractFn.functionName);
        if (rContract !== expectedContractId || rFn !== fnName) {
          throw new Error(`Unexpected root auth invocation: ${rContract}::${rFn}`);
        }
        const subs = (root.subInvocations || []) as Array<{ function?: { type?: string; contractFn?: { contractAddress: unknown; functionName: unknown } } }>;
        for (const sub of subs) {
          if (sub.function?.type === "sorobanAuthorizedFunctionTypeContractFn" && sub.function.contractFn) {
            const sContract = Address.fromScAddress(sub.function.contractFn.contractAddress as never).toString();
            const sFn = String(sub.function.contractFn.functionName);
            if (expectedAssetSac && (sContract !== expectedAssetSac || sFn !== "transfer")) {
              throw new Error(`Unexpected sub-invocation auth: ${sContract}::${sFn}`);
            }
          }
        }
      }
    }
  }

  return { tx: parsed, fnName, payer, provider, timeoutLedgers, maxPrice, maxLatencyMs, requestHashHex };
}
