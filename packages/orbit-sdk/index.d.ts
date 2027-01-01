export type ProviderName = "oracle" | "weather";
export type FaultMode = "none" | "slow" | "drift" | "forge";
export type EscrowState = "Open" | "Released" | "Refunded" | "Reclaimed";

export interface OrbitClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface OrbitHttpError extends Error {
  status: number;
  data: unknown;
  paymentResponseHeader?: string | null;
}

export interface OnchainProviderStats {
  price: string;
  max_latency_ms: number;
  bond: string;
  encumbered: string;
  sponsored_encumbered?: string;
  paused: boolean;
  self_paused?: boolean;
  sponsored_enabled?: boolean;
  served: number;
  breached: number;
}

export interface OnchainPromoStats {
  pool: string;
  admin_pool: string;
  provider_pool: string;
  admin_encumbered?: string;
  admin_max_price?: string;
  admin_max_latency_ms?: number;
  per_wallet: number;
}

export interface StateProviderEntry {
  address: string;
  onchain: OnchainProviderStats | null;
  promo: OnchainPromoStats | null;
  promoUsed: number;
}

export interface StateResponse {
  network: string;
  protocol: number;
  version: string;
  contract: string;
  explorer: string;
  ledger: number;
  nextEscrowId: number;
  pqVersion: number;
  pqPublicKeyFingerprint: string;
  treasuryStroops: string;
  treasuryXlm: number;
  agent?: string;
  agentBalanceXlm?: number;
  agentBudgetStroops?: string;
  agentBudgetXlm?: number;
  promoSubject?: string;
  claimableStroops?: string;
  claimableXlm?: number;
  providers: Record<string, StateProviderEntry>;
}

export interface X402ProviderEntry {
  address: string;
  priceStroops: string;
  priceXlm: number;
  maxLatencyMs: number;
  bondXlm: number;
  encumberedXlm?: number;
  paused: boolean;
  sponsoredEnabled?: boolean;
  served: number;
  breached: number;
  promoPoolXlm: number;
  adminPoolXlm?: number;
  providerPoolXlm?: number;
  promoPerWallet: number;
  operatorType?: string;
  sponsorDisclosure?: string;
}

export interface X402AcceptEntry {
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  maxAmountRequired: string;
  resource: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface X402Manifest {
  x402Version: number;
  protocol: string;
  version: string;
  network: string;
  networkPassphrase: string;
  protocolVersion: number;
  rpcUrl: string;
  contractId: string;
  treasuryXlm?: number;
  asset: { code: string; sac: string; decimals: number; tokenAgnosticSac?: boolean };
  accepts: X402AcceptEntry[];
  verification: {
    scheme: string;
    cap: string;
    standard: string;
    domainPrefix: string;
    context: string;
    signatureBytes: number;
    publicKeyBytes: number;
    publicKeyFingerprint: string;
    versionedKeys?: boolean;
    persistentPqKeys?: boolean;
    emergencyRevocation?: boolean;
  };
  security: Record<string, unknown>;
  disclosure?: {
    environment: string;
    operatorModel: string;
    selectionPolicy: string;
    verifierTrust: string;
    promptSafety: string;
  };
  endpoints: Record<string, string>;
  providers: Record<string, X402ProviderEntry>;
  ledger: number;
  nextEscrowId: number;
}

export interface OrbitStep {
  step: string;
  tx?: string;
  url?: string;
  detail?: string;
}

export interface ProviderBody {
  provider?: ProviderName;
  readings: { source: string; value: number | null; error?: string }[];
  median: number | null;
  spread: number | null;
  unit: string;
  sources_ok?: number;
  quorum?: number;
  quality_ok?: boolean;
  quality_note?: string;
  fetched_at?: string;
}

export interface RunResult {
  escrowId: string;
  fault: string;
  provider: string;
  ok: boolean;
  latencyMs: number;
  maxLatencyMs?: number;
  state: EscrowState | string;
  rejected: boolean;
  lockTx?: string;
  settleTx?: string | null;
  steps: OrbitStep[];
  data: ProviderBody;
  customPreview?: string | null;
  untrustedExternalData?: boolean;
  securityNotice?: string;
  prepareTokenVerified?: boolean;
  agentDeltaStroops: string;
  callFeeStroops?: string;
  providerStats?: OnchainProviderStats;
  promoStats?: OnchainPromoStats;
  ledger?: number;
  error?: string;
}

export interface X402HandshakeResult {
  challengeStatus: number;
  challenge: unknown;
  paymentRequiredHeader: string | null;
  wwwAuthenticate: string | null;
  responseStatus: number;
  paymentResponseHeader: string | null;
  data: ProviderBody;
  receipt: {
    x402Version: number;
    scheme: string;
    verifierScheme: string;
    escrowId: string;
    state: string;
    latencyMs: number;
    lockTx: string;
    settleTx: string;
    claimTx?: string;
    explorerUrl: string;
    sigPrefix: string;
  };
}

export interface EscrowAuditEntry {
  id: string;
  payer: string;
  provider: string;
  providerName: string;
  amountStroops: string;
  amountXlm: number;
  slashedStroops: string;
  slashedXlm: number;
  maxLatencyMs?: number;
  pqKeyVersion?: number;
  state: EscrowState;
  sponsored: boolean;
  expiresLedger: number;
  requestHash: string;
  attribution?: {
    verifierKeyVersion: number;
    liabilityModel: string;
    settledBy: string;
  };
}

export interface EscrowsResponse {
  contract: string;
  nextEscrowId: number;
  ledger: number;
  escrows: EscrowAuditEntry[];
}

export interface ControlResult {
  ok: boolean;
  action: string;
  tx?: string;
  url?: string;
  blockedError?: string;
  setTx?: string;
  setUrl?: string;
  resetTx?: string;
  resetUrl?: string;
  pauseTx?: string;
  pauseUrl?: string;
  resumeTx?: string;
  resumeUrl?: string;
  perCallMaxXlm?: number;
  capXlm?: number;
  stroops?: string;
  provider?: ProviderName;
  paused?: boolean;
}

export interface ReclaimResult {
  ok: boolean;
  tx?: string;
  url?: string;
  claimTx?: string;
  claimUrl?: string;
  remainingLedgers?: number;
  amountStroops?: string;
  sponsored?: boolean;
  error?: string;
}

export interface PrepareWalletLockResult {
  xdr: string;
  networkPassphrase: string;
  requestHashHex: string;
  prepareToken: string;
  provider: ProviderName;
  maxPriceStroops: string;
  maxLatencyMs: number;
  timeoutLedgers: number;
  sponsored: boolean;
}

export declare const DEFAULT_BASE_URL: string;

export declare class OrbitClient {
  baseUrl: string;
  fetchImpl: typeof globalThis.fetch;
  timeoutMs: number;
  constructor(options?: OrbitClientOptions);
  discover(): Promise<X402Manifest>;
  getState(payer?: string): Promise<StateResponse>;
  getEscrows(limit?: number): Promise<EscrowsResponse>;
  fetchWith402(provider?: ProviderName, paymentHeader?: string): Promise<X402HandshakeResult>;
  runScenario(provider: "oracle", fault?: "none" | "slow" | "forge"): Promise<RunResult>;
  runScenario(provider: "weather", fault?: FaultMode): Promise<RunResult>;
  callCustomApi(
    url: string,
    requiredFields?: string[] | string | null,
    opts?: { maxPriceXlm?: number; maxLatencyMs?: number }
  ): Promise<RunResult>;
  runSponsored(provider: ProviderName): Promise<RunResult>;
  testBudgetGuard(perCallMaxXlm?: number): Promise<ControlResult>;
  testKillSwitch(provider?: ProviderName): Promise<ControlResult>;
  setBudget(perCallMaxXlm: number, adminToken?: string): Promise<ControlResult>;
  setPaused(provider: ProviderName, paused: boolean, adminToken?: string): Promise<ControlResult>;
  reclaim(id: string | number | bigint): Promise<ReclaimResult>;
  prepareWalletLock(params: {
    payer: string;
    provider: ProviderName;
    sponsored?: boolean;
    maxPriceStroops?: string;
    maxLatencyMs?: number;
  }): Promise<PrepareWalletLockResult>;
  completeWalletLock(params: {
    signedXdr: string;
    requestHashHex: string;
    prepareToken?: string;
  }): Promise<RunResult>;
}

export declare function createOrbitClient(options?: OrbitClientOptions): OrbitClient;
