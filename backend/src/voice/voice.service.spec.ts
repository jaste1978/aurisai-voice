import { VoiceService } from './voice.service';
import { VoiceDispatchError, VoiceProvider } from './voice-provider.interface';

// Minimal fake provider so we can observe exactly how many times each vendor's
// triggerCall is invoked — the whole point of the duplicate-call fix.
function fakeProvider(name: string, configured: boolean, impl: jest.Mock): VoiceProvider {
  return {
    name,
    isConfigured: () => configured,
    triggerCall: impl,
    getExecution: jest.fn(),
    listAgents: jest.fn(),
  };
}

function makeService(bolnaImpl: jest.Mock, dograhImpl: jest.Mock, opts: { bolnaConfigured?: boolean; dograhConfigured?: boolean } = {}) {
  const bolna = fakeProvider('bolna', opts.bolnaConfigured ?? true, bolnaImpl);
  const dograh = fakeProvider('dograh', opts.dograhConfigured ?? true, dograhImpl);
  // Constructor only needs the two providers; cast through unknown for the fakes.
  return new VoiceService(bolna as any, dograh as any);
}

describe('VoiceService failover (no duplicate calls)', () => {
  const origEnv = { ...process.env };
  afterEach(() => { process.env = { ...origEnv }; });

  it('fails over to the next provider ONLY on a retryable (never-dispatched) error', async () => {
    process.env.VOICE_PROVIDER = 'bolna';
    process.env.VOICE_FAILOVER = 'true';
    const bolna = jest.fn().mockRejectedValue(new VoiceDispatchError('bolna down', true)); // retryable
    const dograh = jest.fn().mockResolvedValue({ provider: 'dograh', externalId: 'wf:run1' });
    const svc = makeService(bolna, dograh);

    const res = await svc.triggerCall({ phoneNumber: '+91900', agentRef: 'a' });

    expect(res.provider).toBe('dograh');
    expect(bolna).toHaveBeenCalledTimes(1);
    expect(dograh).toHaveBeenCalledTimes(1); // placed exactly once on fallback
  });

  it('does NOT fail over on an ambiguous error — prevents a duplicate call', async () => {
    process.env.VOICE_PROVIDER = 'bolna';
    process.env.VOICE_FAILOVER = 'true';
    // Plain Error (or a non-retryable VoiceDispatchError) == might have been placed.
    const bolna = jest.fn().mockRejectedValue(new Error('timeout after accept'));
    const dograh = jest.fn().mockResolvedValue({ provider: 'dograh', externalId: 'wf:run1' });
    const svc = makeService(bolna, dograh);

    await expect(svc.triggerCall({ phoneNumber: '+91900', agentRef: 'a' })).rejects.toThrow();

    expect(bolna).toHaveBeenCalledTimes(1);
    expect(dograh).not.toHaveBeenCalled(); // the key assertion: no second call placed
  });

  it('explicit provider is authoritative — never substitutes another vendor', async () => {
    process.env.VOICE_PROVIDER = 'bolna';
    const bolna = jest.fn().mockResolvedValue({ provider: 'bolna', externalId: 'x' });
    const dograh = jest.fn().mockResolvedValue({ provider: 'dograh', externalId: 'y' });
    // Caller explicitly asks for dograh, but it's not configured.
    const svc = makeService(bolna, dograh, { dograhConfigured: false });

    await expect(
      svc.triggerCall({ phoneNumber: '+91900', agentRef: 'a' }, { provider: 'dograh' }),
    ).rejects.toThrow(/not configured/);

    expect(bolna).not.toHaveBeenCalled(); // did NOT fall back to bolna
    expect(dograh).not.toHaveBeenCalled();
  });

  it('rejects an unknown explicit provider', async () => {
    const svc = makeService(jest.fn(), jest.fn());
    await expect(
      svc.triggerCall({ phoneNumber: '+91900', agentRef: 'a' }, { provider: 'twilio' }),
    ).rejects.toThrow(/Unknown voice provider/);
  });
});
