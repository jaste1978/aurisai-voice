import { Injectable, Logger } from '@nestjs/common';
import {
  VoiceProvider, TriggerCallInput, TriggerCallResult, ExecutionResult, VoiceAgentSummary,
  VoiceDispatchError,
} from '../voice-provider.interface';

// Dograh (open-source, self-hostable) provider. Config via env:
//   DOGRAH_BASE_URL  e.g. https://app.dograh.com  or  https://voice-oss.yourdomain.com
//   DOGRAH_API_KEY   dg_...   (sent as X-API-Key)
//   DOGRAH_TIMEOUT_MS optional request timeout (default 15000)
// agentRef = a Dograh *workflow uuid*. Calls are placed via the public trigger.
//
// NOTE: Dograh isn't stood up yet — the exact run-status/transcript response
// shapes are best-effort from its API docs and should be confirmed against a
// live instance when we "connect" this (see TODOs).
@Injectable()
export class DograhProvider implements VoiceProvider {
  readonly name = 'dograh';
  private readonly logger = new Logger(DograhProvider.name);

  // Cap how much of a transcript we pull into memory from an arbitrary URL.
  private static readonly MAX_TRANSCRIPT_BYTES = 2_000_000; // ~2 MB

  private get base() { return (process.env.DOGRAH_BASE_URL || '').replace(/\/$/, ''); }
  private get key() { return process.env.DOGRAH_API_KEY || ''; }
  private get timeoutMs() { return Number(process.env.DOGRAH_TIMEOUT_MS) || 15000; }

  isConfigured(): boolean {
    return !!this.base && !!this.key;
  }

  private headers() {
    return { 'Content-Type': 'application/json', 'X-API-Key': this.key };
  }

  // fetch with an AbortController timeout so a hung instance can't stall the
  // request (and, during failover, the fallback to another provider).
  private async fetchT(url: string, init: RequestInit = {}): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async triggerCall(input: TriggerCallInput): Promise<TriggerCallResult> {
    const url = `${this.base}/api/v1/public/agent/workflow/${input.agentRef}`;
    const payload: Record<string, any> = {
      phone_number: input.phoneNumber,
      initial_context: input.variables || {},
    };
    if (input.webhookUrl) payload.webhook_url = input.webhookUrl;

    let res: Response;
    try {
      res = await this.fetchT(url, { method: 'POST', headers: this.headers(), body: JSON.stringify(payload) });
    } catch (err: any) {
      // Network error / timeout before any response: the call never went out,
      // so it's safe to fail over to another provider.
      const aborted = err?.name === 'AbortError';
      throw new VoiceDispatchError(
        `Dograh trigger ${aborted ? `timed out after ${this.timeoutMs}ms` : 'connection failed'}: ${err?.message || 'unknown'}`,
        true,
        err,
      );
    }

    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      // A rejection status means the request was refused before dispatch → retryable.
      // (5xx is ambiguous, but Dograh returns the run id on accept, so a non-2xx
      // here reliably means no call was placed.)
      throw new VoiceDispatchError(
        `Dograh trigger failed: ${res.status} ${JSON.stringify(body).slice(0, 200)}`,
        true,
        body,
      );
    }
    const runId = body.workflow_run_id ?? body.id;
    if (!runId) {
      // Accepted but no run id to address later — don't risk a duplicate.
      throw new VoiceDispatchError('Dograh trigger returned no run id', false, body);
    }
    // Encode workflow + run so getExecution can address the run later.
    return { provider: this.name, externalId: `${input.agentRef}:${runId}`, status: body.status || 'in_progress', raw: body };
  }

  async getExecution(externalId: string): Promise<ExecutionResult> {
    // Split only on the first ':' — guards against a ref/run id that contains one.
    const sep = externalId.indexOf(':');
    const workflowRef = sep === -1 ? externalId : externalId.slice(0, sep);
    const runId = sep === -1 ? '' : externalId.slice(sep + 1);
    // TODO(connect): confirm the exact run-status route on a live instance.
    const url = `${this.base}/api/v1/workflow/${workflowRef}/runs/${runId}`;
    const res = await this.fetchT(url, { headers: this.headers() });
    const e: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Dograh getExecution failed: ${res.status}`);

    const gathered = e.gathered_context || {};
    let transcript = '';
    if (e.transcript_url) {
      transcript = await this.fetchTranscript(e.transcript_url);
    }
    return {
      status: gathered.call_status || e.status || 'unknown',
      transcript,
      recordingUrl: e.recording_url || null,
      durationSec: Math.round(e.cost_info?.call_duration_seconds || e.duration || 0),
      summary: gathered.summary || null,
      raw: e,
    };
  }

  // Best-effort transcript fetch: timed out, and capped so an unexpectedly huge
  // body can't exhaust memory. Failures are swallowed (transcript is optional).
  private async fetchTranscript(url: string): Promise<string> {
    try {
      const res = await this.fetchT(url);
      if (!res.ok || !res.body) return '';
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.length;
          if (total > DograhProvider.MAX_TRANSCRIPT_BYTES) {
            await reader.cancel().catch(() => {});
            this.logger.warn(`Dograh transcript exceeded ${DograhProvider.MAX_TRANSCRIPT_BYTES} bytes — truncated.`);
            break;
          }
          chunks.push(value);
        }
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch {
      return ''; // best-effort
    }
  }

  async listAgents(): Promise<VoiceAgentSummary[]> {
    const res = await this.fetchT(`${this.base}/api/v1/workflow/fetch`, { headers: this.headers() });
    const body: any = await res.json().catch(() => ({}));
    const rows = Array.isArray(body) ? body : body.data || body.workflows || [];
    return rows.map((w: any) => ({ id: w.uuid || w.id, name: w.name }));
  }

  async getAccount() {
    // BYOK / self-hosted: no central wallet to report.
    return null;
  }
}
