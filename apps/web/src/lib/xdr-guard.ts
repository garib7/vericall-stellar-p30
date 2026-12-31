import { Address, Transaction, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE } from "./chain";
import { hex } from "./pq";

export interface ValidatedLockTx {
  tx: Transaction;
  fnName: "lock" | "lock_sponsored";
  payer: string;
  provider: string;
  timeoutLedgers: number;
  requestHashHex: string;
}

/**
 * Strictly validate a user-signed Stellar XDR before broadcasting (Audit C-1 & H-4 fix).
 * Uses @stellar/stellar-sdk v17 / @stellar/js-xdr v5 property accessors:
 * - Rejects FeeBumpTransaction (must be standard Transaction)
 * - Requires exactly 1 invokeHostFunction -> hostFunctionTypeInvokeContract op
 * - Verifies contractAddress === expectedContractId and fnName in {lock, lock_sponsored}
 * - Inspects all 6 v2.2 arguments BEFORE broadcast (allowed provider, timeout bounds, requestHash match)
 */
export function assertOrbitLockTx(
  signedXdr: string,
  opts: {
    expectedContractId?: string;
    networkPassphrase?: string;
    allowedProviders?: string[];
    expectedRequestHashHex?: string;
    minTimeoutLedgers?: number;
    maxTimeoutLedgers?: number;
  } = {}
): ValidatedLockTx {
  const expectedContractId = opts.expectedContractId ?? CONTRACT_ID;
  const networkPassphrase = opts.networkPassphrase ?? NETWORK_PASSPHRASE;
  const minTimeout = opts.minTimeoutLedgers ?? 12;
  const maxTimeout = opts.maxTimeoutLedgers ?? 360;

  const parsed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  if (!(parsed instanceof Transaction)) {
    throw new Error("FeeBumpTransaction is not accepted; submit a standard Transaction.");
  }
  if (!parsed.operations || parsed.operations.length !== 1) {
    throw new Error("Signed transaction must contain exactly 1 operation.");
  }

  const op = parsed.operations[0];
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
    throw new Error(`Expected 6 v2.2 ${fnName} arguments, got ${rawArgs.length}.`);
  }

  const payer = String(scValToNative(rawArgs[0]));
  const provider = String(scValToNative(rawArgs[1]));
  const reqHashRaw = scValToNative(rawArgs[2]) as Uint8Array | Buffer;
  const timeoutLedgers = Number(scValToNative(rawArgs[3]));

  if (!(reqHashRaw instanceof Uint8Array) || reqHashRaw.length !== 32) {
    throw new Error("Invalid 32-byte request_hash argument in transaction.");
  }
  const requestHashHex = hex(reqHashRaw);

  if (opts.allowedProviders && opts.allowedProviders.length > 0 && !opts.allowedProviders.includes(provider)) {
    throw new Error(`Unsupported provider (${provider}) in signed transaction.`);
  }
  if (!Number.isInteger(timeoutLedgers) || timeoutLedgers < minTimeout || timeoutLedgers > maxTimeout) {
    throw new Error(`timeout_ledgers (${timeoutLedgers}) must be between ${minTimeout} and ${maxTimeout}.`);
  }
  if (opts.expectedRequestHashHex && requestHashHex.toLowerCase() !== opts.expectedRequestHashHex.toLowerCase()) {
    throw new Error("Signed request_hash does not match expected requestHashHex.");
  }

  return { tx: parsed, fnName, payer, provider, timeoutLedgers, requestHashHex };
}
