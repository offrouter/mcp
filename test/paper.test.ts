import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as http, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OffRouter } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { describePaper, paperPath, paperValue, readPaperAgents, toAtomic, type PaperAgent } from '../src/paper.js';

const ID = '0x' + 'ab'.repeat(16);
const KEY = '0x' + 'cd'.repeat(32);
const agent = (over: Partial<PaperAgent> = {}): PaperAgent => ({
  id: ID, status: 'active', paper: { start: '1000000000', balance_in: '900000000', balance_out: '50000000000000000', price: 0.0005, price_at: 1798000000 },
  decimals_in: 6, decimals_out: 18, symbol_in: 'USDG', symbol_out: 'ETH', model: 'gemma-4-31b', interval_sec: 3600, max_per_run: '50000000', max_per_day: '200000000', created_at: 1798000000,
  runs: [{ at: 1798000000, action: 'swap', amount: '50000000', receipt: 'rcpt-1', fill: { amount_out: '25000000000000000' } }, { at: 1797990000, action: 'hold', note: 'daily_limit' }],
  ...over,
});

let home: string;
let server: Server;
let api: OffRouter;
let seen: { method: string; url: string; headers: any; body: any }[];
let paused = false;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'offrouter-paper-'));
  process.env.OFFROUTER_HOME = home;
  seen = [];
  paused = false;
  server = http(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
    const send = (code: number, v: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/v1/agents' && req.method === 'GET') return send(200, { paper: { min_interval_sec: 3600 }, pairs: [{ token_in: '0xusdg', token_out: '0xeth', decimals_in: 6, decimals_out: 18, symbol_in: 'USDG', symbol_out: 'ETH' }] });
    if (req.url === '/v1/agents') return send(200, { ...agent({ runs: [] }), key: KEY, next: 'keep it' });
    if (req.url === '/v1/demo') return send(200, { models: ['a', 'b'], plain_models: ['b'] });
    if (req.url === '/v1/demo/chat') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\nevent: offrouter.stored\ndata: {"prompt_tokens":16,"completion_tokens":2}\n\ndata: [DONE]\n\n');
    if (req.headers['x-agent-key'] !== KEY) return send(404, { error: { message: 'No such agent for this key.', code: 'agent_not_found' } });
    if (req.url!.endsWith('/pause')) paused = true;
    return send(200, agent(paused ? { status: 'paused' } : {}));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  api = new OffRouter(loadConfig({ OFFROUTER_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, OFFROUTER_API_KEY: 'off_sk_secret', OFFROUTER_E2EE: 'off' }));
});
afterEach(async () => {
  server.close();
  delete process.env.OFFROUTER_HOME;
  await rm(home, { recursive: true, force: true });
});

describe('paper agents', () => {
  it('always asks for a paper agent, in atomic units, and never sends the OffRouter key', async () => {
    const { agent: made, name } = await api.createPaperAgent({ strategy: ' buy dips ', name: 'Dip' });
    const post = seen.find((r) => r.method === 'POST')!;
    expect(post.body).toMatchObject({ paper: true, strategy: 'buy dips', paper_balance: '1000000000', max_per_run: '50000000', max_per_day: '200000000', interval_sec: 3600 });
    expect(post.body).not.toHaveProperty('owner');
    expect(post.body).not.toHaveProperty('model');
    expect(post.headers.authorization).toBeUndefined();
    expect(name).toBe('Dip');
    expect(JSON.stringify(made)).not.toContain(KEY);
  });

  it('saves the key for its owner only, and keeps every agent made at once', async () => {
    await Promise.all([1, 2, 3].map((n) => api.createPaperAgent({ strategy: 's', name: `a${n}` })));
    expect((await readPaperAgents()).map((a) => a.name).sort()).toEqual(['a1', 'a2', 'a3']);
    expect((await stat(paperPath())).mode & 0o777).toBe(0o600);
    expect(await readFile(paperPath(), 'utf8')).toContain(KEY);
  });

  it('makes nothing when the saved file is damaged, and leaves the file alone', async () => {
    await writeFile(paperPath(), '{broken');
    await expect(api.createPaperAgent({ strategy: 's' })).rejects.toThrow('left as it is');
    expect(seen.some((r) => r.method === 'POST')).toBe(false);
    expect(await readFile(paperPath(), 'utf8')).toBe('{broken');
  });

  it('reads and controls only agents made here', async () => {
    await expect(api.paperAgent(ID)).rejects.toThrow('made on this machine');
    await api.createPaperAgent({ strategy: 's' });
    expect((await api.paperAgent(ID.toUpperCase().replace('0X', '0x'))).agent.status).toBe('active');
    expect((await api.controlPaperAgent(ID, 'pause')).agent.status).toBe('paused');
  });

  it('keeps small budgets consistent and refuses a daily limit below one buy', async () => {
    await api.createPaperAgent({ strategy: 's', start_usd: 10 });
    expect(seen.find((r) => r.method === 'POST')!.body).toMatchObject({ paper_balance: '10000000', max_per_run: '10000000', max_per_day: '10000000' });
    await expect(api.createPaperAgent({ strategy: 's', max_per_buy_usd: 50, max_per_day_usd: 20 })).rejects.toThrow('at least');
  });

  it('values the balance at the last price', () => {
    expect(paperValue(agent())).toMatchObject({ cash: 900, held: 0.05, start: 1000, total: 1000, changePct: 0 });
    const out = describePaper(agent({ waiting_for: 'paper_spent' }), 'Dip', 'https://x');
    expect(out).toContain('finished');
    expect(out).toContain('$2,000.00 per ETH');
    expect(out).toContain('bought 0.02500 ETH for $50.00');
    expect(out).toContain('held (daily limit reached)');
    expect(toAtomic(0.1 + 0.2, 6)).toBe('300000');
  });
});

it('reads the token counts the demo sends beside the stream', async () => {
  const demo = new OffRouter(loadConfig({ OFFROUTER_BASE_URL: api.config.baseUrl, OFFROUTER_E2EE: 'off' }));
  expect(await demo.chat({ model: 'm', prompt: 'hi' })).toMatchObject({ text: 'ok', promptTokens: 16, completionTokens: 2 });
});

it('leaves out demo models that only answer unencrypted, while encryption is on', async () => {
  const demo = (e2ee: string) => new OffRouter(loadConfig({ OFFROUTER_BASE_URL: api.config.baseUrl, OFFROUTER_E2EE: e2ee })).demoInfo();
  expect((await demo('on')).models).toEqual(['a']);
  expect((await demo('off')).models).toEqual(['a', 'b']);
});
