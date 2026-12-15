import { Injectable } from '@nestjs/common';
import { BolnaService } from '../../bolna/bolna.service';
import {
  VoiceProvider, TriggerCallInput, TriggerCallResult, ExecutionResult, VoiceAgentSummary,
  VoiceDispatchError,
} from '../voice-provider.interface';

// Thin adapter over the existing, working BolnaService — no behavior change to it.
@Injectable()
export class BolnaProvider implements VoiceProvider {
  readonly name = 'bolna';
  constructor(private bolna: BolnaService) {}

  isConfigured(): boolean {
    return !!process.env.BOLNA_API_KEY;
  }

  async triggerCall(input: TriggerCallInput): Promise<TriggerCallResult> {
    // NOTE: BolnaService uses the global WEBHOOK_URL for completion callbacks;
    // input.webhookUrl (per-call override) is not yet supported on this provider.
    let res: any;
    try {
      res = await this.bolna.triggerCall(
        input.phoneNumber,
        input.agentRef,
        input.variables?.customer_id ?? 'unknown',
        { ...(input.variables || {}), purpose: input.variables?.purpose || 'outreach' },
      );
    } catch (err: any) {
      // Only treat it as safe-to-fail-over when we're sure the call never went
      // out: no HTTP response (connection/DNS error) or a pre-dispatch 4xx.
      const status = err?.response?.status;
      const neverDispatched = status === undefined || (status >= 400 && status < 500);
      throw new VoiceDispatchError(
        `Bolna triggerCall failed${status ? ` (HTTP ${status})` : ''}: ${err?.message || 'unknown error'}`,
        neverDispatched,
        err,
      );
    }
    const externalId = res?.execution_id || res?.id;
    if (!externalId) {
      // Call may have been placed but we can't address it later — do NOT fail
      // over (that would risk a second call); surface it as non-retryable.
      throw new VoiceDispatchError('Bolna triggerCall returned no execution id', false, res);
    }
    return { provider: this.name, externalId, status: 'in_progress', raw: res };
  }

  async getExecution(externalId: string): Promise<ExecutionResult> {
    const e = await this.bolna.getExecution(externalId);
    return {
      status: e.status,
      transcript: e.transcript || '',
      recordingUrl: e.telephony_data?.recording_url || e.recording_url || null,
      durationSec: Math.round(e.conversation_duration || e.duration || 0),
      summary: e.summary || null,
      raw: e,
    };
  }

  async listAgents(): Promise<VoiceAgentSummary[]> {
    const res = await this.bolna.getAgents();
    const agents = Array.isArray(res) ? res : res.agents || res.data || [];
    return agents.map((a: any) => ({ id: a.id, name: a.agent_name || a.name }));
  }

  async getAccount() {
    try {
      const me = await this.bolna.getMe();
      return { email: me?.email, wallet: me?.wallet };
    } catch {
      return null;
    }
  }
}
