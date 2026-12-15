import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { BolnaProvider } from './providers/bolna.provider';
import { DograhProvider } from './providers/dograh.provider';
import {
  VoiceProvider,
  TriggerCallInput,
  TriggerCallResult,
  ExecutionResult,
  isRetryableDispatchError,
} from './voice-provider.interface';

// Registry + selection + failover across voice providers.
//   default provider:  VOICE_PROVIDER env (fallback 'bolna')
//   failover:          on unless VOICE_FAILOVER='false'. Because placing a call
//                      is NOT idempotent, we only fail over to the next provider
//                      when the failed provider is *certain* the call was never
//                      dispatched (it threw a retryable VoiceDispatchError, e.g.
//                      missing config, a connection error, or a pre-dispatch 4xx).
//                      Ambiguous errors (timeouts, 5xx after accept) stop the
//                      attempt rather than risk dialing the same number twice.
//   explicit provider: when a caller names a provider, it is authoritative — we
//                      place the call on exactly that provider or raise an error,
//                      never silently substitute another vendor, and never fail over.
@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  private readonly providers = new Map<string, VoiceProvider>();

  constructor(bolna: BolnaProvider, dograh: DograhProvider) {
    for (const p of [bolna, dograh]) this.providers.set(p.name, p);
  }

  private get defaultName() { return (process.env.VOICE_PROVIDER || 'bolna').toLowerCase(); }
  private get failoverEnabled() { return process.env.VOICE_FAILOVER !== 'false'; }

  get(name?: string): VoiceProvider | undefined {
    return name ? this.providers.get(name.toLowerCase()) : undefined;
  }

  list() {
    return [...this.providers.values()].map((p) => ({
      name: p.name,
      configured: p.isConfigured(),
      default: p.name === this.defaultName,
    }));
  }

  // Ordered candidate list for a non-explicit call: [chosen, …other configured].
  // Only *configured* providers are included.
  private order(agentProvider?: string): VoiceProvider[] {
    const chosen = (agentProvider || this.defaultName).toLowerCase();
    const names = [chosen, ...[...this.providers.keys()].filter((n) => n !== chosen)];
    const seen = new Set<string>();
    const out: VoiceProvider[] = [];
    for (const n of names) {
      const p = this.providers.get(n);
      if (p && !seen.has(n) && p.isConfigured()) { out.push(p); seen.add(n); }
    }
    return out;
  }

  async triggerCall(
    input: TriggerCallInput,
    opts: { provider?: string; agentProvider?: string } = {},
  ): Promise<TriggerCallResult> {
    let candidates: VoiceProvider[];

    if (opts.provider) {
      // Explicit request: that exact provider, or a clear error — no substitution.
      const p = this.get(opts.provider);
      if (!p) {
        throw new BadRequestException(
          `Unknown voice provider '${opts.provider}'. Known: ${[...this.providers.keys()].join(', ')}.`,
        );
      }
      if (!p.isConfigured()) {
        throw new BadRequestException(`Voice provider '${opts.provider}' is not configured.`);
      }
      candidates = [p]; // explicit → never fail over to a different vendor
    } else {
      candidates = this.order(opts.agentProvider);
      if (!this.failoverEnabled) candidates = candidates.slice(0, 1);
    }

    if (!candidates.length) {
      throw new BadRequestException('No voice provider is configured. Set VOICE_PROVIDER and provider credentials.');
    }

    let lastErr: any;
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      try {
        const result = await p.triggerCall(input);
        if (i > 0) this.logger.warn(`Voice failover: placed call via '${p.name}' after an earlier provider failed.`);
        return result;
      } catch (err: any) {
        lastErr = err;
        const retryable = isRetryableDispatchError(err);
        const hasNext = i < candidates.length - 1;
        this.logger.warn(
          `Provider '${p.name}' failed to place call: ${err?.message}.` +
            (retryable && hasNext ? ' Call was not dispatched — trying next provider…' : ''),
        );
        // Stop unless we are *sure* no call went out AND another provider remains.
        // This prevents a timeout / post-accept error from triggering a duplicate call.
        if (!retryable) break;
      }
    }
    throw new BadRequestException(`Voice call failed. Last error: ${lastErr?.message || 'unknown'}`);
  }

  // Sync/poll a call on the SAME provider that placed it.
  async getExecution(providerName: string, externalId: string): Promise<ExecutionResult> {
    const p = this.get(providerName);
    if (!p) throw new BadRequestException(`Unknown voice provider '${providerName}'`);
    return p.getExecution(externalId);
  }
}
