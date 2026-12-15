// Vendor-agnostic voice-provider abstraction. Each backend (Bolna, Dograh, …)
// implements this so the rest of the platform never has to know which vendor
// placed a call. This layer is standalone — it does NOT change the existing
// Bolna call path; it's wired in ("connected") separately when ready.

export interface TriggerCallInput {
  phoneNumber: string;
  agentRef: string;                     // Bolna agent id, or Dograh workflow uuid
  variables?: Record<string, any>;      // dynamic context injected into the agent
  webhookUrl?: string;                  // optional per-call completion callback
}

export interface TriggerCallResult {
  provider: string;                     // which provider actually placed it
  externalId: string;                   // provider-native execution/run id
  status?: string;
  raw?: any;
}

export interface ExecutionResult {
  status: string;
  transcript?: string;
  recordingUrl?: string | null;
  durationSec?: number;
  summary?: string | null;
  raw?: any;
}

export interface VoiceAgentSummary {
  id: string;
  name: string;
}

export interface VoiceProvider {
  readonly name: string;                // 'bolna' | 'dograh' | …
  isConfigured(): boolean;              // are the creds/URL present?
  triggerCall(input: TriggerCallInput): Promise<TriggerCallResult>;
  getExecution(externalId: string): Promise<ExecutionResult>;
  listAgents(): Promise<VoiceAgentSummary[]>;
  getAccount?(): Promise<{ email?: string; wallet?: number } | null>;
}

export const VOICE_PROVIDERS = 'VOICE_PROVIDERS'; // DI token for the provider list

// Error a provider throws when it fails to place a call. `retryable` MUST only
// be true when the provider is certain the call was NOT dispatched (missing
// config, DNS/connection error, or a vendor response rejecting the request
// before it was placed). Leave it false for anything ambiguous — a timeout or a
// 5xx after the vendor accepted — so the registry never risks a duplicate call.
export class VoiceDispatchError extends Error {
  constructor(
    message: string,
    public readonly retryable = false,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'VoiceDispatchError';
  }
}

// Only fail over when the thrown error explicitly says the call was never
// dispatched. Any other error (plain Error, unexpected throw) is treated as
// non-retryable so a non-idempotent call is never placed twice.
export function isRetryableDispatchError(err: unknown): boolean {
  return err instanceof VoiceDispatchError && err.retryable === true;
}
