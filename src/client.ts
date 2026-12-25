// Talks to the OffRouter API. One chat() call handles all three ways to pay
// (prepaid key, wallet, free demo) and, when encryption is on, seals the
// messages to the enclave before anything goes over the network.
import { EnclaveCache, verifyHybridEnclave } from './attest.js';
import type { Config } from './config.js';
import { encryptRequest, encryptWebRequest, encryptWebRequestHybrid, type Session } from './e2ee.js';
import { loadAudio, loadImage, MAX_IMAGES } from './media.js';
import { makeWallet, settlement, type Wallet } from './pay.js';
import { receiptSigned, WebEnclaveCache } from './web.js';
import { MAX_STRATEGY_BYTES, readPaperAgents, toAtomic, updatePaperAgents, type PaperAgent, type PaperInput, type SavedAgent } from './paper.js';

export type Model = {
  id: string;
  /** "chat", or "image" for an image model (not served by chat, so left out of the list). */
  type?: string;
  context_length: number;
  input_usdc_per_mtok: number;
  output_usdc_per_mtok: number;
  input_modalities?: string[];
  discount_pct?: number;
  min_output_tokens?: number;
  e2ee?: { version: string; model: string } | null;
  /** "shielded" models run on a zero-retention host, not in an enclave. */
  privacy?: string;
};

export type ChatInput = {
  model: string;
  prompt: string;
  system?: string;
  max_tokens?: number;
  temperature?: number;
  /** Local image paths, http(s) URLs or data URLs, for a model that reads images. */
  images?: string[];
};

/** A model that is not a chat model: transcription, embedding or rerank. */
export type ToolModel = {
  id: string;
  type: 'transcription' | 'embedding' | 'rerank';
  context_length?: number;
  input_usdc_per_mtok?: number;
  usdc_per_minute?: number;
  max_audio_seconds?: number;
  discount_pct?: number;
};

export type TranscribeInput = { file: string; model?: string; language?: string; prompt?: string; timestamps?: boolean };
export type TranscribeResult = {
  model: string;
  text: string;
  language?: string;
  duration?: number;
  segments?: { start: number; end: number; text: string }[];
  chargeUsd: number | null;
  receiptUrl: string | null;
  paidWith: 'key' | 'wallet';
  transaction?: string;
};

export type EmbedResult = { model: string; vectors: number[][]; tokens: number; chargeUsd: number | null; receiptUrl: string | null; paidWith: 'key' | 'wallet'; transaction?: string };
export type RerankResult = { model: string; results: { index: number; score: number }[]; tokens: number; chargeUsd: number | null; receiptUrl: string | null; paidWith: 'key' | 'wallet'; transaction?: string };

export type ImageModel = { id: string; type: 'image'; max_images: number; usdc_per_image: number; discount_pct?: number };

export type ImageInput = { model?: string; prompt: string; n?: number; size?: string };

export type ImageResult = {
  model: string;
  images: { data: string; mimeType: string; revisedPrompt?: string }[];
  chargeUsd: number | null;
  receiptUrl: string | null;
  paidWith: 'key' | 'wallet';
  transaction?: string;
};

export type ChatResult = {
  model: string;
  text: string;
  promptTokens: number;
  completionTokens: number;
  chargeUsd: number | null;
  receiptUrl: string | null;
  encrypted: boolean;
  paidWith: 'key' | 'wallet' | 'demo';
  transaction?: string;
  demoRemaining?: number;
};

/** An agent in the Studio directory, as anyone may see it. Its instructions and memory stay in the enclave. */
export type StudioAgent = {
  id: string;
  name: string;
  purpose: string;
  examples?: { task: string; expect: string }[];
  tools: string[];
  model: string;
  builder: string;
  address: string;
  config_hash: string;
  status: string;
  created_at: number;
  scheduled: boolean;
  stats: { good_runs: number; failed_runs: number; first_good_run_at: number | null; last_good_run_at: number | null; credits_spent: string };
  evaluation?: { at: number; judge: string; score: number; passed: boolean; leaked: boolean } | null;
  standing?: {
    ready: boolean;
    working?: { passed: boolean; score: number; evaluated_at: number; expires_at: number } | null;
    alive?: { ready: boolean; good_runs: number; needs_runs: number; live_for_sec: number; needs_sec: number } | null;
  };
  last_run_at?: number | null;
  image?: string | null;
};

export type WebSearchInput = { query: string; count?: number; country?: string; language?: string; freshness?: 'pd' | 'pw' | 'pm' | 'py' };
export type WebFetchInput = { url: string; max_chars?: number; links?: boolean };

/** What every private web answer carries besides its content. */
export type WebMeta = {
  chargeUsd: number | null;
  encrypted: boolean;
  /** The enclave's signer signed the receipt of what left it. */
  receiptVerified: boolean;
  paidWith: 'key' | 'wallet';
  transaction?: string;
};

export type WebSearchResult = WebMeta & {
  querySent: string;
  redacted: Record<string, number>;
  results: { title: string; url: string; snippet: string; age?: string; extra_snippets?: string[] }[];
};

export type WebPage = WebMeta & {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string | null;
  text: string;
  truncated: boolean;
  links?: { text: string; url: string }[];
};

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
}

/** Can this client encrypt to the model's enclave? Orbio's own scheme (version orbio-3) is not supported here yet. */
export const canEncrypt = (m: Model): boolean => !!m.e2ee?.model && (m.e2ee.version === '2' || m.e2ee.version === '3');

// The enclave turned a request down in a way that usually means its key changed.
const KEY_CHANGED = new Set(['e2ee_rejected', 'e2ee_stale_key']);

const MODELS_TTL_MS = 5 * 60_000;

export class OffRouter {
  /** The enclave gateway most models run behind (E2EE v2). Locksley has its own: enclaveFor(). */
  readonly enclave: EnclaveCache;
  private readonly hybrid = new Map<string, EnclaveCache>();
  readonly web: WebEnclaveCache;
  readonly wallet: Wallet | null;
  private catalog: { at: number; list: Promise<any[]> } | null = null;

  constructor(readonly config: Config) {
    this.enclave = new EnclaveCache(config.baseUrl);
    this.web = new WebEnclaveCache(config.baseUrl);
    this.wallet = config.mode === 'wallet' ? makeWallet(config) : null;
  }

  /** The checked key a model's requests are encrypted to: Phala's enclave gateway for v2, the model's own enclave for v3. */
  enclaveFor(entry: Model): EnclaveCache {
    if (entry.e2ee?.version !== '3') return this.enclave;
    let cache = this.hybrid.get(entry.id);
    if (!cache) {
      const { id, e2ee } = entry;
      cache = new EnclaveCache(this.config.baseUrl, (base) => verifyHybridEnclave(base, id, e2ee.model));
      this.hybrid.set(id, cache);
    }
    return cache;
  }

  private async refreshKey(model: string): Promise<void> {
    const entry = (await this.listModels()).find((m) => m.id === model);
    await (entry ? this.enclaveFor(entry) : this.enclave).refresh();
  }

  private all(): Promise<any[]> {
    if (!this.catalog || Date.now() - this.catalog.at > MODELS_TTL_MS) {
      const list = this.getJson('/v1/models').then((b: any) => (b.data ?? []) as any[]);
      this.catalog = { at: Date.now(), list };
      list.catch(() => (this.catalog = null));
    }
    return this.catalog.list;
  }

  /** The chat models. Image, transcription, embedding and rerank models have their own calls, so they are left out. */
  async listModels(): Promise<Model[]> {
    return ((await this.all()) as Model[]).filter((m) => !m.type || m.type === 'chat');
  }

  /** Transcription, embedding and rerank models. */
  async listToolModels(type?: ToolModel['type']): Promise<ToolModel[]> {
    return ((await this.all()) as ToolModel[]).filter((m) => (type ? m.type === type : ['transcription', 'embedding', 'rerank'].includes(m.type)));
  }

  /** The model to use for a call: the one asked for, which must be of that type, or the first of that type. */
  private async pick(type: ToolModel['type'], asked: string | undefined, prefer?: string): Promise<ToolModel> {
    const models = await this.listToolModels(type);
    const id = asked ?? (models.find((m) => m.id === prefer) ?? models[0])?.id;
    const entry = models.find((m) => m.id === id);
    if (!entry) throw new ApiError(asked ? `There is no ${type} model called "${asked}". ${type} models: ${models.map((m) => m.id).join(', ') || 'none'}.` : `OffRouter has no ${type} model right now.`, 404, 'model_not_found');
    return entry;
  }

  private paidHeaders(what: string): Record<string, string> {
    const { mode } = this.config;
    if (mode === 'demo') throw new ApiError(`${what} needs a key or a wallet: the free demo only serves chat. Set OFFROUTER_API_KEY or OFFROUTER_WALLET_KEY.`, 402);
    return mode === 'key' ? { authorization: `Bearer ${this.config.apiKey}` } : {};
  }

  private paid(res: Response) {
    const charge = res.headers.get('x-offrouter-charge-usd');
    const mode = this.config.mode as 'key' | 'wallet';
    return {
      chargeUsd: charge == null ? null : Number(charge),
      receiptUrl: res.headers.get('x-offrouter-receipt-url'),
      paidWith: mode,
      transaction: mode === 'wallet' ? settlement(res.headers)?.transaction : undefined,
    };
  }

  /**
   * Speech to text. The file is uploaded to the gateway and transcribed inside a TEE; audio does not take
   * end to end encryption, so the gateway passes it on in the clear, and keeps nothing.
   */
  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const headers = this.paidHeaders('Transcription');
    const model = await this.pick('transcription', input.model, 'whisper-large-v3');
    const { blob, name } = await loadAudio(input.file);
    const form = new FormData();
    form.set('model', model.id);
    form.set('file', blob, name);
    if (input.language) form.set('language', input.language);
    if (input.prompt) form.set('prompt', input.prompt);
    if (input.timestamps) form.set('response_format', 'verbose_json');
    const res = await this.send_('/v1/audio/transcriptions', headers, form);
    const out: any = await res.json();
    return {
      model: model.id,
      text: String(out.text ?? '').trim(),
      ...(out.language ? { language: String(out.language) } : {}),
      ...(typeof out.duration === 'number' ? { duration: out.duration } : {}),
      ...(Array.isArray(out.segments) ? { segments: out.segments.map((s: any) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text ?? '').trim() })) } : {}),
      ...this.paid(res),
    };
  }

  /** Embeddings, served in a TEE. Not end to end encrypted: the text reaches the gateway in the clear, and is not kept. */
  async embed(input: { texts: string[]; model?: string }): Promise<EmbedResult> {
    const headers = { 'content-type': 'application/json', ...this.paidHeaders('Embeddings') };
    const model = await this.pick('embedding', input.model);
    const res = await this.post('/v1/embeddings', headers, { model: model.id, input: input.texts });
    const out: any = await res.json();
    const vectors = [...(out.data ?? [])].sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0)).map((d: any) => d.embedding as number[]);
    return { model: model.id, vectors, tokens: out.usage?.total_tokens ?? out.usage?.prompt_tokens ?? 0, ...this.paid(res) };
  }

  /** Score documents against a query, served in a TEE. Not end to end encrypted, and not kept. */
  async rerank(input: { query: string; documents: string[]; top_n?: number; model?: string }): Promise<RerankResult> {
    const headers = { 'content-type': 'application/json', ...this.paidHeaders('Rerank') };
    const model = await this.pick('rerank', input.model);
    const res = await this.post('/v1/rerank', headers, { model: model.id, query: input.query, documents: input.documents, ...(input.top_n ? { top_n: input.top_n } : {}) });
    const out: any = await res.json();
    const results = (out.results ?? []).map((r: any) => ({ index: Number(r.index), score: Number(r.relevance_score ?? r.score) }));
    return { model: model.id, results, tokens: out.usage?.total_tokens ?? out.meta?.billed_units?.input_tokens ?? 0, ...this.paid(res) };
  }

  async listImageModels(): Promise<ImageModel[]> {
    return ((await this.all()) as ImageModel[]).filter((m) => m.type === 'image');
  }

  /**
   * Generate images. Image models do not take end to end encryption yet, so the prompt reaches
   * the gateway in the clear; it is still served inside the TEE and nothing is stored.
   */
  async generateImage(input: ImageInput): Promise<ImageResult> {
    const { mode } = this.config;
    if (mode === 'demo') throw new ApiError('Image generation needs a key or a wallet: the free demo only serves chat. Set OFFROUTER_API_KEY or OFFROUTER_WALLET_KEY.', 402);
    const models = await this.listImageModels();
    const model = input.model ?? models[0]?.id;
    if (!model) throw new ApiError('OffRouter has no image model right now.', 404, 'model_not_found');
    const entry = models.find((m) => m.id === model);
    if (!entry) throw new ApiError(`There is no image model called "${model}". Image models: ${models.map((m) => m.id).join(', ') || 'none'}.`, 404, 'model_not_found');

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (mode === 'key') headers.authorization = `Bearer ${this.config.apiKey}`;
    const body = { model, prompt: input.prompt, n: input.n ?? 1, size: input.size ?? '1024x1024', response_format: 'b64_json' };
    const res = await this.post('/v1/images/generations', headers, body);
    const out: any = await res.json();
    const images = (out.data ?? [])
      .filter((d: any) => typeof d?.b64_json === 'string' && d.b64_json)
      .map((d: any) => ({ data: d.b64_json as string, mimeType: mimeOf(d.b64_json), ...(d.revised_prompt ? { revisedPrompt: String(d.revised_prompt) } : {}) }));
    const charge = res.headers.get('x-offrouter-charge-usd');
    return {
      model,
      images,
      chargeUsd: charge == null ? null : Number(charge),
      receiptUrl: res.headers.get('x-offrouter-receipt-url'),
      paidWith: mode,
      transaction: mode === 'wallet' ? settlement(res.headers)?.transaction : undefined,
    };
  }

  /** Balance and recent usage of the prepaid key. */
  keyInfo(): Promise<any> {
    return this.getJson('/v1/keys/me', { authorization: `Bearer ${this.config.apiKey}` });
  }

  /** What the free demo allows and what this IP has left today. */
  async demoInfo(): Promise<any> {
    const d: any = await this.getJson('/v1/demo');
    // The demo serves some models only unencrypted. This client seals every call unless told not to, so it cannot use those.
    if (this.config.e2ee) d.models = (d.models ?? []).filter((m: string) => !(d.plain_models ?? []).includes(m));
    return d;
  }

  /** The Studio directory: the newest agents first, closed ones left out. */
  async listAgents(): Promise<StudioAgent[]> {
    const b: any = await this.getJson('/v1/studio/agents');
    return (b.agents ?? []) as StudioAgent[];
  }

  /** One Studio agent's public view, with its examples and last evaluation. */
  async getAgent(id: string): Promise<StudioAgent> {
    if (!/^0x[0-9a-fA-F]{32}$/.test(id)) throw new ApiError('An agent id is 0x followed by 32 hex characters.', 400, 'invalid_agent_id');
    return this.getJson(`/v1/studio/agents/${id}/public`);
  }

  /**
   * Start a paper trading agent. It needs no key or wallet: the model calls are on us and the money is pretend.
   * The strategy is read by the enclave; it passes our gateway on the way, which does not store or log it.
   */
  async createPaperAgent(input: PaperInput): Promise<{ agent: PaperAgent; name: string }> {
    const strategy = input.strategy.trim();
    if (!strategy) throw new ApiError('Say how the agent should decide when to buy.', 400);
    if (Buffer.byteLength(strategy) > MAX_STRATEGY_BYTES) throw new ApiError(`Keep the strategy under ${MAX_STRATEGY_BYTES} bytes.`, 400);
    const info: any = await this.getJson('/v1/agents');
    const pair = (info.pairs ?? []).find((p: any) => p.symbol_in === 'USDG' && p.symbol_out === 'ETH');
    if (!info.paper || !pair) throw new ApiError('Paper agents are not available right now.', 503, 'paper_unavailable');
    const start = input.start_usd ?? 1000;
    const perBuy = input.max_per_buy_usd ?? Math.min(50, start);
    const perDay = input.max_per_day_usd ?? Math.max(perBuy, Math.min(perBuy * 4, start));
    if (perDay < perBuy) throw new ApiError('max_per_day_usd must be at least max_per_buy_usd.', 400);
    // Before anything is made: the one copy of the agent's key has to have somewhere to go.
    await updatePaperAgents((list) => list);
    const made: any = await (
      await this.plainPost('/v1/agents', {
        paper: true,
        paper_balance: toAtomic(start, pair.decimals_in),
        token_in: pair.token_in,
        token_out: pair.token_out,
        strategy,
        interval_sec: Math.max(Math.round((input.every_hours ?? 1) * 3600), info.paper.min_interval_sec),
        max_per_run: toAtomic(perBuy, pair.decimals_in),
        max_per_day: toAtomic(perDay, pair.decimals_in),
      })
    ).json();
    const { key, next: _next, ...agent } = made;
    const name = input.name?.trim() || `Paper agent ${String(agent.id).slice(2, 8)}`;
    try {
      await updatePaperAgents((list) => [...list, { id: agent.id, key, name, baseUrl: this.config.baseUrl, createdAt: new Date().toISOString() }]);
    } catch (e) {
      // Without its key nobody could ever read or stop it, so it is not left running.
      await this.plainPost(`/v1/agents/${agent.id}/close`, undefined, { 'x-agent-key': key }).catch(() => {});
      throw new Error(`The agent's key could not be saved, so the agent was closed: ${(e as Error).message}`);
    }
    return { agent, name };
  }

  /** The paper agents made from this machine, on this API. */
  async savedPaperAgents(): Promise<SavedAgent[]> {
    return (await readPaperAgents()).filter((a) => a.baseUrl === this.config.baseUrl);
  }

  private async savedPaperAgent(id: string): Promise<SavedAgent> {
    const found = (await this.savedPaperAgents()).find((a) => a.id.toLowerCase() === id.trim().toLowerCase());
    if (!found) throw new ApiError(`No paper agent with id ${id} was made on this machine. Call paper_agent_status with no id to list yours.`, 404, 'agent_not_found');
    return found;
  }

  async paperAgent(id: string): Promise<{ agent: PaperAgent; name: string }> {
    const saved = await this.savedPaperAgent(id);
    return { agent: await this.getJson(`/v1/agents/${saved.id}`, { 'x-agent-key': saved.key }), name: saved.name };
  }

  async controlPaperAgent(id: string, action: 'pause' | 'resume' | 'close'): Promise<{ agent: PaperAgent; name: string }> {
    const saved = await this.savedPaperAgent(id);
    await this.plainPost(`/v1/agents/${saved.id}/${action}`, undefined, { 'x-agent-key': saved.key });
    return this.paperAgent(id);
  }

  /** POST with no payment and no OffRouter key, whatever this server pays with: paper agents are free. */
  private async plainPost(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const res = await fetch(`${this.config.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!res.ok) throw await apiError(res);
    return res;
  }

  async chat(input: ChatInput): Promise<ChatResult> {
    const { mode } = this.config;
    const messages: { role: string; content: unknown }[] = [];
    if (input.system) messages.push({ role: 'system', content: input.system });
    if (input.images?.length) {
      if (mode === 'demo') throw new ApiError('Images need a key or a wallet: the free demo takes text only. Set OFFROUTER_API_KEY or OFFROUTER_WALLET_KEY.', 402);
      if (input.images.length > MAX_IMAGES) throw new ApiError(`Send at most ${MAX_IMAGES} images in one call.`, 400);
      const entry = (await this.listModels()).find((m) => m.id === input.model);
      if (entry && !(entry.input_modalities ?? []).includes('image')) {
        const vision = (await this.listModels()).filter((m) => (m.input_modalities ?? []).includes('image')).map((m) => m.id);
        throw new ApiError(`${input.model} does not read images. Models that do: ${vision.join(', ') || 'none right now'}.`, 400, 'images_unsupported');
      }
      const urls = await Promise.all(input.images.map(loadImage));
      // Text first, then the images: inside the encrypted message when encryption is on.
      messages.push({ role: 'user', content: [{ type: 'text', text: input.prompt }, ...urls.map((url) => ({ type: 'image_url', image_url: { url } }))] });
    } else {
      messages.push({ role: 'user', content: input.prompt });
    }

    const body: Record<string, unknown> = { model: input.model, messages };
    if (mode !== 'demo') {
      // Pay per call needs max_tokens, since the price is quoted as a ceiling. With a key it is optional,
      // but we send our default anyway so a runaway answer can't drain the balance.
      body.max_tokens = input.max_tokens ?? this.config.defaultMaxTokens;
      if (typeof input.temperature === 'number') body.temperature = input.temperature;
    }

    try {
      return await this.send(input.model, body);
    } catch (e) {
      // The enclave takes each nonce once and rejects ciphertext for a key it no longer holds. The usual
      // cause is a rotated key, so check the enclave again and retry once with a fresh encryption.
      if (e instanceof ApiError && KEY_CHANGED.has(e.code ?? '') && this.config.e2ee) {
        await this.refreshKey(input.model);
        return this.send(input.model, body);
      }
      throw e;
    }
  }

  /**
   * Send an OpenAI chat request as it is (tools, streaming and all), encrypted to the enclave when
   * encryption is on, and hand back the raw response with the session that opens it. Used by the
   * private mode proxy. `apiKey` overrides the configured way to pay for this one call.
   */
  async openChat(body: any, apiKey?: string): Promise<{ res: Response; session: Session | null }> {
    try {
      return await this.openChatOnce(body, apiKey);
    } catch (e) {
      if (e instanceof ApiError && KEY_CHANGED.has(e.code ?? '') && this.config.e2ee) {
        await this.refreshKey(String(body?.model ?? ''));
        return this.openChatOnce(body, apiKey);
      }
      throw e;
    }
  }

  private async openChatOnce(body: any, apiKey?: string): Promise<{ res: Response; session: Session | null }> {
    const key = apiKey ?? (this.config.mode === 'key' ? this.config.apiKey : undefined);
    if (!key && this.config.mode !== 'wallet') {
      throw new ApiError('Private mode needs a prepaid key or a wallet: the free demo cannot run a coding agent. Run `npx @offrouter/mcp init`, or set OFFROUTER_API_KEY.', 401, 'no_key');
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;

    let session: Session | null = null;
    let payload = body;
    if (this.config.e2ee) {
      const model = String(body?.model ?? '');
      const entry = (await this.listModels()).find((m) => m.id === model);
      if (!entry) throw new ApiError(`There is no model called "${model}" on OffRouter.`, 404, 'model_not_found');
      if (!canEncrypt(entry)) throw new ApiError(`${model} does not support end to end encryption from this client, so private mode will not send it. Pick a model from GET /v1/models on this proxy.`, 400, 'e2ee_unsupported');
      const enclave = await this.enclaveFor(entry).get();
      session = await encryptRequest(body, { key: enclave.key, model: entry.e2ee!.model });
      assertSealed(body, session.body);
      payload = session.body;
      Object.assign(headers, session.headers);
    }
    const res = await this.post('/v1/chat/completions', headers, payload, !!key);
    if (session && !session.applied(res.headers)) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError('The enclave did not confirm it encrypted the answer, so it was not read.', 502, 'e2ee_not_applied');
    }
    return { res, session };
  }

  private async send(model: string, body: Record<string, unknown>): Promise<ChatResult> {
    const { mode } = this.config;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (mode === 'key') headers.authorization = `Bearer ${this.config.apiKey}`;

    let session: Session | null = null;
    let payload = body;
    if (this.config.e2ee) {
      const entry = (await this.listModels()).find((m) => m.id === model);
      if (!entry) throw new ApiError(`There is no model called "${model}". Call list_models to see what is available.`, 404, 'model_not_found');
      if (!canEncrypt(entry)) throw new ApiError(`${model} does not support end to end encryption from this client. Set OFFROUTER_E2EE=off to call it in the clear.`, 400);
      const enclave = await this.enclaveFor(entry).get();
      session = await encryptRequest(body, { key: enclave.key, model: entry.e2ee!.model });
      // Belt and braces: never send a request that still has the prompt, or an image, in it.
      assertSealed(body, session.body);
      payload = session.body;
      Object.assign(headers, session.headers);
    }

    const path = mode === 'demo' ? '/v1/demo/chat' : '/v1/chat/completions';
    const res = await this.post(path, headers, payload);
    if (session && !session.applied(res.headers)) throw new Error('The enclave did not confirm it encrypted the answer, so it was not read.');

    let text = '';
    let promptTokens = 0;
    let completionTokens = 0;
    if (mode === 'demo') {
      // The demo always streams.
      const out = await readStream(res, session);
      text = out.text;
      promptTokens = out.usage?.prompt_tokens ?? 0;
      completionTokens = out.usage?.completion_tokens ?? 0;
    } else {
      let completion: any = await res.json();
      if (session) completion = await session.decryptCompletion(completion);
      text = String(completion.choices?.[0]?.message?.content ?? '');
      promptTokens = completion.usage?.prompt_tokens ?? 0;
      completionTokens = completion.usage?.completion_tokens ?? 0;
    }

    const charge = res.headers.get('x-offrouter-charge-usd');
    const remaining = res.headers.get('x-offrouter-demo-remaining');
    return {
      model,
      text: text.trim(),
      promptTokens,
      completionTokens,
      chargeUsd: charge == null ? null : Number(charge),
      receiptUrl: res.headers.get('x-offrouter-receipt-url'),
      encrypted: !!session,
      paidWith: mode,
      transaction: mode === 'wallet' ? settlement(res.headers)?.transaction : undefined,
      demoRemaining: remaining == null ? undefined : Number(remaining),
    };
  }

  /** POST, paid from the wallet in wallet mode, with payment failures turned into readable errors. */
  /** Search the web from the enclave. Encrypted end to end unless OFFROUTER_E2EE is off. */
  async webSearch(input: WebSearchInput): Promise<WebSearchResult> {
    const { body, meta } = await this.webCall('web-search', input);
    return { ...meta, querySent: body.query_sent, redacted: body.redacted ?? {}, results: body.results ?? [] };
  }

  /** Read a page from the enclave. Encrypted end to end unless OFFROUTER_E2EE is off. */
  async webFetch(input: WebFetchInput): Promise<WebPage> {
    const { body, meta } = await this.webCall('web-fetch', input);
    return { ...meta, url: body.url, finalUrl: body.final_url, status: body.status, contentType: body.content_type, title: body.title ?? null, text: body.text ?? '', truncated: !!body.truncated, links: body.links };
  }

  private async webCall(model: 'web-search' | 'web-fetch', request: object, retried = false): Promise<{ body: any; meta: WebMeta }> {
    const { mode } = this.config;
    if (mode === 'demo') throw new ApiError('Private web search needs a key or a wallet: the free demo only serves chat. Set OFFROUTER_API_KEY or OFFROUTER_WALLET_KEY.', 402);
    const enclave = await this.web.get();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (mode === 'key') headers.authorization = `Bearer ${this.config.apiKey}`;
    const path = model === 'web-search' ? '/v1/web/search' : '/v1/web/fetch';
    // Hybrid post-quantum (v3) when the enclave offers a signed hybrid key, v2 otherwise.
    const session = !this.config.e2ee
      ? null
      : enclave.hybridPublicKey
        ? await encryptWebRequestHybrid(request, { hybridPublicKey: enclave.hybridPublicKey, model })
        : await encryptWebRequest(request, { publicKey: enclave.publicKey, model });
    let res: Response;
    try {
      res = await this.post(path, { ...headers, ...(session?.headers ?? {}) }, session ? session.body : request);
    } catch (e) {
      // The enclave restarted with a new key: check it again, once, and encrypt to that.
      if (!retried && e instanceof ApiError && e.code === 'e2ee_stale_key') {
        await this.web.refresh();
        return this.webCall(model, request, true);
      }
      throw e;
    }
    if (session && res.headers.get('x-e2ee-applied') !== 'true') throw new Error('The answer was not encrypted to this request, so it was not read.');
    const raw: any = await res.json();
    const body = session ? await session.open(raw) : raw;
    if (body?.error) throw new ApiError(body.error.message || 'The request was refused.', body.error.status ?? 400, body.error.code);
    const charge = res.headers.get('x-offrouter-charge-usd');
    return {
      body,
      meta: {
        chargeUsd: charge == null ? null : Number(charge),
        encrypted: !!session,
        receiptVerified: await receiptSigned(enclave.gateway, body.receipt, body.signature),
        paidWith: mode,
        transaction: mode === 'wallet' ? settlement(res.headers)?.transaction : undefined,
      },
    };
  }

  private post(path: string, headers: Record<string, string>, payload: unknown, keyed = false): Promise<Response> {
    return this.send_(path, headers, JSON.stringify(payload), keyed);
  }

  /** POST a body as it is (JSON text or a multipart form), paid from the wallet in wallet mode. */
  private async send_(path: string, headers: Record<string, string>, body: string | FormData, keyed = false): Promise<Response> {
    const mode = keyed ? 'key' : this.config.mode;
    const doFetch = mode === 'wallet' ? this.wallet!.fetch : fetch;
    let res: Response;
    try {
      res = await doFetch(`${this.config.baseUrl}${path}`, { method: 'POST', headers, body });
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (mode === 'wallet' && /spendControls|maxAmountPerPayment/.test(msg)) {
        throw new Error(`Not paid: this call is quoted above the $${this.config.maxUsd} cap per call. Lower max_tokens (or n, for images) or raise OFFROUTER_MAX_USD.`);
      }
      if (mode === 'wallet') throw new Error(`Payment failed: ${msg.replace(/\.+$/, '')}.`);
      throw e;
    }
    if (!res.ok) {
      const err = await apiError(res);
      if (mode === 'wallet' && res.status === 402) {
        const why = /insufficient_balance/.test(err.message) ? 'it does not hold enough' : err.message.replace(/\.+$/, '');
        throw new ApiError(`The wallet ${this.wallet!.address} could not pay: ${why}. Fund it with USDC on Base or USDG on Robinhood Chain.`, 402, err.code);
      }
      throw err;
    }
    return res;
  }

  private async getJson(path: string, headers: Record<string, string> = {}): Promise<any> {
    const res = await fetch(`${this.config.baseUrl}${path}`, { headers: { accept: 'application/json', ...headers } });
    if (!res.ok) throw await apiError(res);
    return res.json();
  }
}

/**
 * Belt and braces for a whole conversation: refuse to send a request whose wire form still has any
 * message's text in it. Tool call arguments are not covered, since E2EE v2 leaves them in the clear (v3 refuses them).
 */
export function assertSealed(plain: any, sealed: any): void {
  const wire = JSON.stringify(sealed);
  for (const m of plain?.messages ?? []) {
    if (m?.content == null) continue;
    const parts: string[] =
      typeof m.content === 'string'
        ? [m.content]
        : Array.isArray(m.content)
          ? m.content.map((p: any) => (typeof p?.text === 'string' ? p.text : typeof p?.image_url?.url === 'string' ? p.image_url.url.slice(-64) : ''))
          : [];
    for (const p of parts) if (p.length >= 8 && wire.includes(JSON.stringify(p).slice(1, -1))) throw new Error('Encryption did not apply, so the request was not sent.');
  }
}

/** PNG, JPEG or WebP, from the first bytes. */
function mimeOf(b64: string): string {
  if (b64.startsWith('iVBOR')) return 'image/png';
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

async function apiError(res: Response): Promise<ApiError> {
  const body: any = await res.json().catch(() => null);
  const err = body?.error;
  const message = (typeof err === 'string' ? err : err?.message) || `OffRouter answered ${res.status}.`;
  return new ApiError(message, res.status, typeof err === 'object' ? err?.code : undefined);
}

/** Reads a server sent event stream of chat chunks, decrypting each one when the request was encrypted. */
async function readStream(res: Response, session: Session | null): Promise<{ text: string; usage: any }> {
  let text = '';
  let usage: any = null;
  let event = '';
  let buf = '';
  const decoder = new TextDecoder();
  const handle = async (line: string) => {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
      return;
    }
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    // Named events (offrouter.forwarded, offrouter.stored) are the gateway's own notes, not model output.
    // The demo sends its token counts only in offrouter.stored, never in a chunk.
    if (event) {
      if (event === 'offrouter.stored') {
        try {
          const note = JSON.parse(data);
          if (!usage && Number.isInteger(note.prompt_tokens)) usage = { prompt_tokens: note.prompt_tokens, completion_tokens: note.completion_tokens ?? 0 };
        } catch {}
      }
      event = '';
      return;
    }
    let chunk = JSON.parse(data);
    if (chunk.error) throw new ApiError(chunk.error.message ?? 'The stream ended with an error.', 502, chunk.error.code);
    if (session) chunk = await session.decryptChunk(chunk);
    text += chunk.choices?.[0]?.delta?.content ?? '';
    if (chunk.usage) usage = chunk.usage;
  };
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(part, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      await handle(line);
    }
  }
  if (buf.trim()) await handle(buf.trim());
  return { text, usage };
}
