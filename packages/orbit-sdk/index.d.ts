export type ProviderName = "oracle" | "weather";
export type FaultMode = "none" | "slow" | "drift" | "forge";
export type EscrowState = "Open" | "Released" | "Refunded" | "Reclaimed";

export interface OrbitClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface X402ProviderEntry {
  address: string;
  priceStroops: string;
  priceXlm: number;
  maxLatencyMs: number;
  bondXlm: number;
  encumberedXlm?: number;
  paused: boolean;
  served: number;
  breached: number;
  promoPoolXlm: number;
  promoPerWallet: number;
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
  asset: { code: string; sac: string; decimals: number; tokenAgnosticSac?: boolean };
  accepts: unknown[];
  verification: {
    scheme: string;
    cap: string;
    standard: string;
    domainPrefix: string;
    context: string;
    signatureBytes: number;
    publicKeyBytes: number;
    publicKeyFingerprint: string;
  };
  security: Record<string, unknown>;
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

export interface RunResult {
  escrowId: string;
  fault: string;
  provider: string;
  ok: boolean;
  latencyMs: number;
  state: EscrowState | string;
  rejected: boolean;
  lockTx?: string;
  settleTx?: string | null;
  steps: OrbitStep[];
  data: {
    readings: { source: string; value: number | null; error?: string }[];
    median: number | null;
    spread: number | null;
    unit: string;
  };
  customPreview?: string | null;
  agentDeltaStroops: string;
  ledger?: number;
  error?: string;
}

export interface X402HandshakeResult {
  challengeStatus: number;
  challenge: unknown;
  responseStatus: number;
  data: RunResult["data"];
  receipt: {
    x402Version: number;
    scheme: string;
    verifierScheme: string;
    escrowId: string;
    state: string;
    latencyMs: number;
    lockTx: string;
    settleTx: string;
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
  state: EscrowState;
  sponsored: boolean;
  expiresLedger: number;
  requestHash: string;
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
  error?: string;
}

export declare const DEFAULT_BASE_URL: string;

export declare class OrbitClient {
  baseUrl: string;
  fetchImpl: typeof globalThis.fetch;
  timeoutMs: number;
  constructor(options?: OrbitClientOptions);
  discover(): Promise<X402Manifest>;
  getState(payer?: string): Promise<Record<string, unknown>>;
  getEscrows(limit?: number): Promise<EscrowsResponse>;
  fetchWith402(provider?: ProviderName, paymentHeader?: string): Promise<X402HandshakeResult>;
  runScenario(provider: ProviderName, fault?: FaultMode): Promise<RunResult>;
  callCustomApi(url: string, requiredFields?: string[] | string): Promise<RunResult>;
  runSponsored(provider: ProviderName): Promise<RunResult>;
  testBudgetGuard(perCallMaxXlm?: number): Promise<ControlResult>;
  testKillSwitch(provider?: ProviderName): Promise<ControlResult>;
  setBudget(perCallMaxXlm: number, adminToken?: string): Promise<ControlResult>;
  setPaused(provider: ProviderName, paused: boolean, adminToken?: string): Promise<ControlResult>;
  reclaim(id: string | number | bigint): Promise<ReclaimResult>;
}

export declare function createOrbitClient(options?: OrbitClientOptions): OrbitClient;
