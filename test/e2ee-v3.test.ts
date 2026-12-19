// E2EE v3 (Locksley): against the enclave's own fixed vectors, and through the client.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttestationError, checkHybridReport } from '../src/attest.js';
import { canEncrypt, OffRouter } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { E2eeError, encryptHybrid, encryptRequest, HYBRID_ALGO } from '../src/e2ee.js';

const v = JSON.parse(readFileSync(new URL('./fixtures/locksley-e2ee-v3-vectors.json', import.meta.url), 'utf8'));
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const key = { algo: HYBRID_ALGO, key_id: v.key_id, public_key: v.public_key };
const ts = Number(v.request.headers['X-E2EE-Timestamp']);
const fixed = { rand: unhex(v.encapsulation_randomness), nonce: v.request.headers['X-E2EE-Nonce'], ivs: v.request.ivs.map(unhex) };
const ask = { messages: [{ role: 'user', content: 'what is a TEE?' }] };

afterEach(() => vi.unstubAllGlobals());

describe('e2ee v3', () => {
  it('matches the enclave\'s vectors byte for byte and opens its answer', async () => {
    const s = await encryptHybrid(v.request.plaintext, { key, model: v.model, now: ts * 1000, fixed });
    expect(s.headers).toEqual(v.request.headers);
    expect(s.body).toEqual(v.request.body);
    const answer = (id: string) => ({ id, choices: [{ index: 0, message: { role: 'assistant', content: v.response.sealed } }] });
    expect((await s.decryptCompletion(answer(v.response.id))).choices[0]!.message.content).toBe(v.response.plaintext);
    await expect(s.decryptCompletion(answer('another-id'))).rejects.toThrow(E2eeError);
  });

  it('is chosen by the key type, and needs the enclave to confirm v3', async () => {
    const s = await encryptRequest(ask, { key, model: 'locksley-27b' });
    expect(s.headers['X-E2EE-Version']).toBe('3');
    expect(JSON.stringify(s.body)).not.toContain('what is a TEE?');
    expect(s.applied(new Headers({ 'x-e2ee-applied': 'true', 'x-e2ee-version': '3' }))).toBe(true);
    expect(s.applied(new Headers({ 'x-e2ee-applied': 'true', 'x-e2ee-version': '2' }))).toBe(false);
  });

  it('refuses a key whose id is not its hash, and anything that cannot be sealed', async () => {
    await expect(encryptHybrid(ask, { key: { ...key, key_id: 'ee'.repeat(32) }, model: 'locksley-27b' })).rejects.toThrow(/sha256/);
    await expect(encryptHybrid({ ...ask, tools: [{}] }, { key, model: 'locksley-27b' })).rejects.toMatchObject({ status: 400 });
    await expect(encryptHybrid({ messages: [...ask.messages, { role: 'assistant', content: null, tool_calls: [{}] }] }, { key, model: 'locksley-27b' })).rejects.toThrow(/tool calls/);
  });
});

describe('the v3 report', () => {
  const report = { e2ee_hybrid: { version: '3', algo: HYBRID_ALGO, model: 'locksley-27b', key_id: v.key_id, public_key: v.public_key } };
  it('is refused for another model, a wrong key id, or with no quote', async () => {
    const check = (h: object, model = 'locksley-27b') => checkHybridReport({ e2ee_hybrid: { ...report.e2ee_hybrid, ...h } }, '00'.repeat(32), model);
    await expect(check({}, 'other')).rejects.toThrow(/another model/);
    await expect(check({ key_id: 'ee'.repeat(32) })).rejects.toThrow(/key id/);
    await expect(check({ version: '2' })).rejects.toThrow(/no E2EE v3 key/);
    await expect(check({})).rejects.toThrow(AttestationError);
  });
});

describe('the client', () => {
  const models = [
    { id: 'locksley-27b', type: 'chat', e2ee: { version: '3', model: 'locksley-27b' } },
    { id: 'orbio', type: 'chat', e2ee: { version: 'orbio-3', model: 'orbio/x' } },
    { id: 'coder', type: 'chat', e2ee: { version: '2', model: 'vendor/coder' } },
  ] as any[];
  const enclave = { key, keyset: '', notAfter: 1e12, commit: null, repo: null, verifiedAt: 0 };

  function setup(answers: ((headers: Headers) => Response)[]) {
    const sent: { headers: Headers; body: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      if (String(url).endsWith('/v1/models')) return Response.json({ data: models });
      sent.push({ headers: new Headers(init.headers), body: String(init.body) });
      return answers.shift()!(sent.at(-1)!.headers);
    });
    const api = new OffRouter(loadConfig({ OFFROUTER_API_KEY: 'off_sk_test' }));
    const own = api.enclaveFor(models[0]);
    let refreshed = 0;
    vi.spyOn(own, 'get').mockResolvedValue(enclave);
    vi.spyOn(own, 'refresh').mockImplementation(async () => (refreshed++, enclave));
    vi.spyOn(api.enclave, 'get').mockRejectedValue(new Error('asked the wrong enclave'));
    return { api, sent, refreshes: () => refreshed };
  }
  const stale = () => Response.json({ error: { message: 'stale', code: 'e2ee_stale_key' } }, { status: 409 });

  it('seals Locksley with v3 to its own enclave, and checks the key again when it went stale', async () => {
    const { api, sent, refreshes } = setup([stale, () => Response.json({ id: 'x', choices: [{ index: 0, message: { content: '' } }] }, { headers: { 'x-e2ee-applied': 'true', 'x-e2ee-version': '3' } })]);
    const r = await api.chat({ model: 'locksley-27b', prompt: 'what is a TEE?' });
    expect(r.encrypted).toBe(true);
    expect(refreshes()).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers.get('x-e2ee-version')).toBe('3');
    expect(sent[1]!.headers.get('x-e2ee-nonce')).not.toBe(sent[0]!.headers.get('x-e2ee-nonce'));
    expect(sent.map((s) => s.body).join()).not.toContain('what is a TEE?');
  });

  it('does not read an answer the enclave did not confirm', async () => {
    const { api } = setup([() => Response.json({ id: 'x', choices: [{ index: 0, message: { content: 'plain' } }] })]);
    await expect(api.chat({ model: 'locksley-27b', prompt: 'hi there' })).rejects.toThrow(/did not confirm/);
  });

  it('sends nothing for a scheme it does not speak', async () => {
    const { api, sent } = setup([]);
    expect(models.map(canEncrypt)).toEqual([true, false, true]);
    await expect(api.chat({ model: 'orbio', prompt: 'hi there' })).rejects.toThrow(/does not support end to end encryption/);
    expect(sent).toHaveLength(0);
  });
});
