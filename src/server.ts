import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { canEncrypt, type ChatInput, type ChatResult, type ImageResult, type OffRouter, type StudioAgent, type WebMeta } from './client.js';
import { MAX_IMAGES } from './media.js';
import { describePaper, paperPath } from './paper.js';

export const VERSION = '0.6.0';
const MAX_COMPARE = 4;

type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean };
const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });
const fail = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }], isError: true });

// Enough digits for sub-cent charges, without the trailing zeros.
const usd = (n: number) => '$' + ((Number(n) || 0).toFixed(6).replace(/\.?0+$/, '') || '0');

function footer(r: ChatResult): string {
  const parts = [r.model, `${r.promptTokens} in / ${r.completionTokens} out tokens`];
  if (r.paidWith === 'demo') parts.push(`free demo${r.demoRemaining != null ? `, ${r.demoRemaining} left today` : ''}`);
  else if (r.chargeUsd != null) parts.push(usd(r.chargeUsd));
  if (r.transaction && !r.transaction.startsWith('dryrun_')) parts.push(`paid in tx ${r.transaction}`);
  parts.push(r.encrypted ? 'encrypted end to end' : 'not encrypted');
  if (r.receiptUrl) parts.push(`receipt ${r.receiptUrl}`);
  return parts.join(' · ');
}

function imageFooter(r: ImageResult): string {
  const parts = [r.model, `${r.images.length} image${r.images.length === 1 ? '' : 's'}`];
  if (r.chargeUsd != null) parts.push(usd(r.chargeUsd));
  if (r.transaction && !r.transaction.startsWith('dryrun_')) parts.push(`paid in tx ${r.transaction}`);
  parts.push('served in a TEE, prompt not end to end encrypted');
  if (r.receiptUrl) parts.push(`receipt ${r.receiptUrl}`);
  return parts.join(' · ');
}

/** The footer of a call served in a TEE but not end to end encrypted (audio, embeddings, rerank). */
function teeFooter(r: { model: string; chargeUsd: number | null; transaction?: string; receiptUrl: string | null }, extra: string[] = []): string {
  const parts = [r.model, ...extra];
  if (r.chargeUsd != null) parts.push(usd(r.chargeUsd));
  if (r.transaction && !r.transaction.startsWith('dryrun_')) parts.push(`paid in tx ${r.transaction}`);
  parts.push('served in a TEE, not end to end encrypted');
  if (r.receiptUrl) parts.push(`receipt ${r.receiptUrl}`);
  return parts.join(' · ');
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

function webFooter(r: WebMeta, extra: string[] = []): string {
  const parts = ['run from the enclave', ...extra];
  if (r.chargeUsd != null) parts.push(usd(r.chargeUsd));
  if (r.transaction && !r.transaction.startsWith('dryrun_')) parts.push(`paid in tx ${r.transaction}`);
  parts.push(r.encrypted ? 'encrypted end to end' : 'not encrypted');
  parts.push(r.receiptVerified ? 'receipt signed by the enclave' : 'receipt not verified');
  return parts.join(' · ');
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

const date = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ') : 'never');

/** Where it stands: ready once it passed its evaluation and has run well for a day. */
function standing(a: StudioAgent): string {
  const s = a.standing;
  if (!s) return a.status;
  if (s.ready) return 'ready';
  const why: string[] = [];
  if (!s.working?.passed) why.push(s.working ? `evaluation ${s.working.score}/100, not passed` : 'not evaluated');
  if (s.alive && !s.alive.ready) why.push(`${s.alive.good_runs}/${s.alive.needs_runs} good runs, live ${Math.floor(s.alive.live_for_sec / 3600)}h of ${s.alive.needs_sec / 3600}h`);
  return `not ready yet (${why.join('; ')})`;
}

function agentLine(a: StudioAgent, base: string, full = false): string {
  const purpose = !full && a.purpose.length > 160 ? a.purpose.slice(0, 157).trimEnd() + '...' : a.purpose;
  return [
    `## ${a.name}`,
    `id ${a.id} | ${a.status}${a.status === 'active' ? `, ${standing(a)}` : ''} | model ${a.model} | tools ${a.tools.join(', ') || 'none'}`,
    `${a.stats.good_runs} good / ${a.stats.failed_runs} failed runs, last ${date(a.last_run_at ?? a.stats.last_good_run_at)}`,
    purpose,
    `${base}/agents/${a.id}`,
  ].join('\n');
}

function instructions(api: OffRouter): string {
  const how = {
    key: 'Calls are billed per token to the connected prepaid key.',
    wallet: `Calls are paid one at a time from the connected wallet, capped at ${usd(api.config.maxUsd)} each. Unused budget is refunded to the wallet.`,
    demo: 'No key or wallet is set up, so calls go through the free demo: a few chat models and a limited number of calls per day (see account).',
  }[api.config.mode];
  return [
    'OffRouter serves AI models privately, and nothing is logged. Sealed models run inside a GPU TEE and each answer comes with a signed receipt. Models marked shielded in list_models are weaker: an outside host can read the prompt but is not told who sent it, and there is no receipt.',
    api.config.e2ee ? 'Prompts are encrypted on this machine to a key the enclave proves it holds, so the gateway only sees ciphertext.' : '',
    how,
    'Use list_models to pick a model, then ask for one answer or compare to run the same prompt on several models. Models marked "reads image" take images: pass local paths or URLs in `images`, and they are encrypted with the prompt.',
    'transcribe_audio turns a recording into text, embed turns texts into vectors (and compares them), and rerank orders documents by how well they answer a query. They run in a TEE, but are not end to end encrypted.',
    'generate_image makes images from a text prompt on a private image model.',
    'list_agents and get_agent show the private agents builders have published on OffRouter Studio.',
    'paper_agent_create starts a private trading agent with pretend money: free, no key or wallet, and it can only ever buy ETH on paper. Use paper_agent_status and paper_agent_control for the ones made here.',
    'web_search and web_fetch search the web and read pages from inside an enclave: the search engine and the site never see this machine, and the request is encrypted end to end. Prefer them over other web tools when the query or the page could say something about the user.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function createServer(api: OffRouter): McpServer {
  const server = new McpServer(
    { name: 'offrouter', title: 'OffRouter', version: VERSION, websiteUrl: 'https://offrouter.org' },
    { instructions: instructions(api) },
  );

  server.registerTool(
    'list_models',
    {
      title: 'List models',
      description:
        'List the private models on OffRouter with their context length and price in USD per million tokens. Use it to find a model id for ask or compare.',
      inputSchema: { search: z.string().optional().describe('Filter on the model id, like "qwen" or "deepseek".') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ search }) => {
      const models = await api.listModels();
      if (api.config.mode === 'demo') {
        const demo = await api.demoInfo().catch(() => null);
        const allowed: string[] = demo?.models ?? [];
        const lines = models.filter((m) => allowed.includes(m.id)).map((m) => `${m.id} | ${Math.round(m.context_length / 1000)}k ctx`);
        return text(
          `Running on the free demo, which allows: ${lines.length ? lines.join(', ') : 'nothing right now'}.` +
            (demo ? ` ${demo.remaining} of ${demo.daily_per_ip} calls left today, up to ${demo.max_tokens} output tokens each.` : '') +
            `\n\nThe full catalog has ${models.length} models. Set OFFROUTER_API_KEY or OFFROUTER_WALLET_KEY to use any of them.`,
        );
      }
      const q = search?.toLowerCase() ?? '';
      const rows = models.filter((m) => !q || m.id.toLowerCase().includes(q));
      if (!rows.length && ![...(await api.listImageModels().catch(() => [])), ...(await api.listToolModels().catch(() => []))].some((m) => m.id.toLowerCase().includes(q))) return text(`No models match "${search}".`);
      const lines = rows.map(
        (m) =>
          `${m.id} | ${Math.round(m.context_length / 1000)}k ctx | ${usd(m.input_usdc_per_mtok)} in / ${usd(m.output_usdc_per_mtok)} out per M tokens` +
          ((m.input_modalities ?? []).length > 1 ? ` | reads ${m.input_modalities!.filter((x) => x !== 'text').join(' and ')}` : '') +
          (m.discount_pct ? ` | ${m.discount_pct}% off` : '') +
          (m.privacy === 'shielded' ? ' | shielded: zero-retention host, not a TEE' : '') +
          (api.config.e2ee && !canEncrypt(m) ? ' | no e2ee' : ''),
      );
      const images = (await api.listImageModels().catch(() => [])).filter((m) => !q || m.id.toLowerCase().includes(q));
      const imageLines = images.map((m) => `${m.id} | up to ${m.max_images} per call | ${usd(m.usdc_per_image)} per image`);
      const others = (await api.listToolModels().catch(() => [])).filter((m) => !q || m.id.toLowerCase().includes(q));
      const section = (type: string, title: string, line: (m: any) => string) => {
        const list = others.filter((m) => m.type === type);
        return list.length ? `\n\n${title}:\n\n${list.map(line).join('\n')}` : '';
      };
      return text(
        `${rows.length} chat models, served in a GPU TEE${rows.some((m) => m.privacy === 'shielded') ? ' unless marked shielded' : ''}:\n\n${lines.join('\n')}` +
          (imageLines.length ? `\n\nImage models, for generate_image:\n\n${imageLines.join('\n')}` : '') +
          section('transcription', 'Speech to text, for transcribe_audio', (m) => `${m.id} | ${usd(m.usdc_per_minute)} per minute | up to ${Math.round((m.max_audio_seconds ?? 0) / 60)} min`) +
          section('embedding', 'Embeddings, for embed', (m) => `${m.id} | ${Math.round((m.context_length ?? 0) / 1000)}k ctx | ${usd(m.input_usdc_per_mtok)} per M tokens`) +
          section('rerank', 'Rerank, for rerank', (m) => `${m.id} | ${Math.round((m.context_length ?? 0) / 1000)}k ctx | ${usd(m.input_usdc_per_mtok)} per M tokens`),
      );
    },
  );

  const chatShape = {
    prompt: z.string().min(1).describe('The user message.'),
    system: z.string().optional().describe('Optional system prompt.'),
    max_tokens: z.number().int().min(1).optional().describe('Cap on output tokens. Reasoning models need a generous budget.'),
    images: z
      .array(z.string().min(1))
      .max(MAX_IMAGES)
      .optional()
      .describe(
        `Up to ${MAX_IMAGES} images for a model that reads them (list_models marks them "reads image"): local file paths, http(s) URLs or data URLs. PNG, JPEG, WebP or GIF, up to 8 MB each. ` +
          'They are read on this machine and encrypted with the prompt, so the gateway never sees them. A URL is downloaded here first.',
      ),
  };

  server.registerTool(
    'ask',
    {
      title: 'Ask a private model',
      description:
        'Send a prompt to an OffRouter model and get the answer back, optionally with images (screenshots, diagrams, scans) for a model that reads them. Sealed models run inside a GPU TEE and nothing is logged, so it is a good fit for sensitive material, a second opinion, or cheap bulk work.',
      inputSchema: {
        model: z.string().min(1).describe('Model id from list_models, like "gemma-4-31b".'),
        ...chatShape,
        temperature: z.number().min(0).max(2).optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const r = await api.chat(args as ChatInput);
        return text(`${r.text || '(the model returned no text)'}\n\n${footer(r)}`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'compare',
    {
      title: 'Compare models',
      description: `Run the same prompt on 2 to ${MAX_COMPARE} models in parallel and get every answer with its cost side by side.`,
      inputSchema: {
        models: z.array(z.string().min(1)).min(2).max(MAX_COMPARE).describe('Model ids from list_models.'),
        ...chatShape,
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ models, ...rest }) => {
      const ids = [...new Set(models)];
      if (ids.length < 2) return fail('Pass at least two different model ids.');
      if (api.config.mode === 'demo') return fail('compare needs a key or a wallet. The free demo only answers one ask at a time.');
      const results = await Promise.allSettled(ids.map((model) => api.chat({ model, ...rest })));
      const sections = results.map((r, i) =>
        r.status === 'fulfilled' ? `## ${ids[i]}\n\n${r.value.text || '(no text)'}\n\n${footer(r.value)}` : `## ${ids[i]}\n\nError: ${(r.reason as Error).message}`,
      );
      return { content: [{ type: 'text', text: sections.join('\n\n---\n\n') }], isError: results.every((r) => r.status === 'rejected') };
    },
  );

  server.registerTool(
    'generate_image',
    {
      title: 'Generate an image',
      description:
        'Generate images from a text prompt on a private OffRouter image model. It runs inside a GPU TEE and nothing is stored. Priced per image (see list_models). ' +
        'The images come back inline and are saved as files, whose paths are returned. Image models do not take end to end encryption yet, so the prompt reaches the gateway in the clear.',
      inputSchema: {
        prompt: z.string().min(1).max(4000).describe('What to draw.'),
        model: z.string().optional().describe('Image model id from list_models, like "flux-2-klein". Defaults to the first one.'),
        n: z.number().int().min(1).max(4).optional().describe('How many images, 1 by default.'),
        size: z
          .string()
          .regex(/^\d{3,4}x\d{3,4}$/)
          .optional()
          .describe('WIDTHxHEIGHT, each side a multiple of 16 from 256 to 2048. Defaults to 1024x1024.'),
        save_dir: z.string().optional().describe('Folder to save the images in. Defaults to OFFROUTER_IMAGE_DIR, or a temp folder.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ save_dir, ...args }) => {
      try {
        const r = await api.generateImage(args);
        if (!r.images.length) return fail(`${r.model} returned no image, so nothing was charged.`);
        const dir = resolve(save_dir ?? api.config.imageDir);
        await mkdir(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const paths: string[] = [];
        for (const [i, img] of r.images.entries()) {
          const file = join(dir, `${r.model}-${stamp}${r.images.length > 1 ? `-${i + 1}` : ''}.${EXT[img.mimeType] ?? 'png'}`);
          await writeFile(file, Buffer.from(img.data, 'base64'));
          paths.push(file);
        }
        const revised = r.images.map((img) => img.revisedPrompt).filter(Boolean);
        return {
          content: [
            ...r.images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
            {
              type: 'text' as const,
              text: [`Saved to:\n${paths.join('\n')}`, revised.length ? `Revised prompt: ${revised[0]}` : '', imageFooter(r)].filter(Boolean).join('\n\n'),
            },
          ],
        };
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'web_search',
    {
      title: 'Private web search',
      description:
        'Search the web privately. The search runs from inside an OffRouter enclave, so the search engine sees the query coming from the enclave, never this machine, its IP or an account. ' +
        'Emails, API keys, card numbers and similar are taken out of the query before it leaves. The request and results are encrypted end to end. Costs one flat price per search.',
      inputSchema: {
        query: z.string().min(1).max(400).describe('What to search for.'),
        count: z.number().int().min(1).max(20).optional().describe('How many results. Default 10.'),
        freshness: z.enum(['pd', 'pw', 'pm', 'py']).optional().describe('Only results from the past day, week, month or year.'),
        country: z.string().length(2).optional().describe('Two-letter country code to search from, such as US.'),
        language: z.string().optional().describe('Language code of the results, such as en.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => {
      try {
        const r = await api.webSearch(input);
        const removed = Object.entries(r.redacted).map(([k, n]) => `${n} ${k.replace('_', ' ')}${n === 1 ? '' : 's'}`);
        const lines = r.results.map((x, i) => [`${i + 1}. ${x.title || x.url}`, `   ${x.url}${x.age ? ` (${x.age})` : ''}`, x.snippet ? `   ${x.snippet}` : '', ...(x.extra_snippets ?? []).slice(0, 2).map((e) => `   ${e}`)].filter(Boolean).join('\n'));
        return text(
          [
            r.results.length ? lines.join('\n\n') : 'No results.',
            removed.length ? `Taken out of the query before it left: ${removed.join(', ')}. Searched for: "${r.querySent}".` : '',
            webFooter(r, [`${r.results.length} result${r.results.length === 1 ? '' : 's'}`]),
          ]
            .filter(Boolean)
            .join('\n\n'),
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'web_fetch',
    {
      title: 'Private page fetch',
      description:
        'Read a web page privately, as clean text. The page is fetched from inside an OffRouter enclave, so the site sees the enclave, never this machine; no cookies or referrer are sent. ' +
        'The URL and the page are encrypted end to end. Works on HTML, text, JSON and XML. Costs one flat price per page.',
      inputSchema: {
        url: z.string().url().describe('The http or https page to read.'),
        max_chars: z.number().int().min(100).max(100000).optional().describe('Most characters of text to return. Default 20000.'),
        links: z.boolean().optional().describe('Also list the links on the page.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => {
      try {
        const p = await api.webFetch(input);
        const links = p.links?.length ? `\n\nLinks:\n${p.links.slice(0, 50).map((l) => `- ${l.text || l.url}: ${l.url}`).join('\n')}` : '';
        return text(
          [
            `# ${p.title || p.finalUrl}`,
            `${p.finalUrl}${p.finalUrl !== p.url ? ` (from ${p.url})` : ''} · ${p.status} · ${p.contentType}`,
            p.text + (p.truncated ? '\n\n[cut off: raise max_chars for more]' : '') + links,
            webFooter(p),
          ].join('\n\n'),
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'transcribe_audio',
    {
      title: 'Transcribe audio',
      description:
        'Turn a recording (a voice note, a meeting, a call) into text on a private speech model inside a GPU TEE. Takes a local audio file or an http(s) URL, up to 25 MB: mp3, wav, m4a, ogg, webm or flac. ' +
          'Priced per minute (see list_models). Audio is not end to end encrypted: it reaches the gateway in the clear on its way to the TEE, and nothing is kept.',
      inputSchema: {
        file: z.string().min(1).describe('Path to a local audio file, or an http(s) URL.'),
        model: z.string().optional().describe('Speech model id from list_models. Defaults to whisper-large-v3.'),
        language: z.string().regex(/^[a-z]{2,3}$/).optional().describe('The spoken language as an ISO-639-1 code, like "en". Detected when left out.'),
        prompt: z.string().max(1000).optional().describe('Names, terms or spellings to expect, to help the model.'),
        timestamps: z.boolean().optional().describe('Also return timed segments (whisper-large-v3 only).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const r = await api.transcribe(input);
        const segments = r.segments?.length ? `\n\nSegments:\n${r.segments.map((x) => `[${x.start.toFixed(1)}s to ${x.end.toFixed(1)}s] ${x.text}`).join('\n')}` : '';
        const extra = [r.language ? `language ${r.language}` : '', r.duration != null ? `${Math.round(r.duration)} s of audio` : ''].filter(Boolean);
        return text(`${r.text || '(no speech found)'}${segments}\n\n${teeFooter(r, extra)}`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'embed',
    {
      title: 'Embed texts',
      description:
        'Turn texts into embedding vectors on a private model inside a GPU TEE, and see how similar they are to each other. The vectors are saved to a JSON file whose path is returned, so they do not flood the conversation. ' +
          'Use it to compare passages, find near duplicates, or build a small search index. Not end to end encrypted: the texts reach the gateway in the clear on their way to the TEE, and are not kept.',
      inputSchema: {
        texts: z.array(z.string().min(1)).min(1).max(256).describe('The texts to embed, in order.'),
        model: z.string().optional().describe('Embedding model id from list_models. Defaults to the first one.'),
        save_path: z.string().optional().describe('Where to save the vectors as JSON. Defaults to a file in the temp folder.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ texts, model, save_path }) => {
      try {
        const r = await api.embed({ texts, model });
        if (r.vectors.length !== texts.length) return fail(`${r.model} returned ${r.vectors.length} vectors for ${texts.length} texts.`);
        const file = resolve(save_path ?? join(tmpdir(), 'offrouter-embeddings', `${r.model}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`));
        await mkdir(resolve(file, '..'), { recursive: true });
        await writeFile(file, JSON.stringify({ model: r.model, texts, vectors: r.vectors }));
        const label = (i: number) => `[${i + 1}] ${texts[i].length > 60 ? texts[i].slice(0, 57).trimEnd() + '...' : texts[i]}`;
        let similar = '';
        if (texts.length >= 2 && texts.length <= 12) {
          const pairs: string[] = [];
          for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) pairs.push(`${i + 1} and ${j + 1}: ${cosine(r.vectors[i], r.vectors[j]).toFixed(3)}`);
          similar = `\n\nCosine similarity:\n${pairs.join('\n')}`;
        }
        return text(`${texts.length} vector${texts.length === 1 ? '' : 's'} of ${r.vectors[0]?.length ?? 0} dimensions, saved to:\n${file}\n\n${texts.map((_, i) => label(i)).join('\n')}${similar}\n\n${teeFooter(r, [`${r.tokens} tokens`])}`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'rerank',
    {
      title: 'Rerank documents',
      description:
        'Order documents by how well they answer a query, with a relevance score each, on a private rerank model inside a GPU TEE. Good for picking the passages that matter out of search results, files or notes before asking a model about them. ' +
          'Not end to end encrypted: the query and documents reach the gateway in the clear on their way to the TEE, and are not kept.',
      inputSchema: {
        query: z.string().min(1).describe('What you are looking for.'),
        documents: z.array(z.string().min(1)).min(1).max(100).describe('The documents to score, in any order.'),
        top_n: z.number().int().min(1).optional().describe('Only return the best this many.'),
        model: z.string().optional().describe('Rerank model id from list_models. Defaults to the first one.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ query, documents, top_n, model }) => {
      try {
        const r = await api.rerank({ query, documents, top_n, model });
        const ranked = [...r.results].sort((a, b) => b.score - a.score);
        const lines = ranked.map((x, i) => {
          const d = documents[x.index] ?? '';
          return `${i + 1}. [document ${x.index + 1}] score ${x.score.toFixed(3)}\n   ${d.length > 200 ? d.slice(0, 197).trimEnd() + '...' : d}`;
        });
        return text(`${lines.join('\n\n') || 'No results.'}\n\n${teeFooter(r, [`${r.tokens} tokens`])}`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'account',
    {
      title: 'Account',
      description: 'Show how this server pays for calls: the prepaid key balance and recent spend, the wallet address and per call cap, or what is left on the free demo.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const { mode } = api.config;
        if (mode === 'key') {
          const k = await api.keyInfo();
          const recent = (k.recent_usage ?? [])
            .slice(0, 5)
            .map((u: any) => `  ${String(u.at).slice(0, 16).replace('T', ' ')}  ${u.model}  ${u.prompt_tokens + u.completion_tokens} tokens  ${usd(u.charge_usdc)}`);
          return text(
            [
              `Prepaid key ${k.key_prefix}...`,
              `Balance: ${usd(k.balance_usdc)}`,
              `Spent: ${usd(k.spent_usdc)} over ${k.totals?.requests ?? 0} requests`,
              recent.length ? `Recent:\n${recent.join('\n')}` : '',
              'Top up at https://offrouter.org/dashboard',
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }
        if (mode === 'wallet') {
          const w = api.wallet!;
          return text(
            [
              `Paying per call from wallet ${w.address}`,
              `Chains: ${w.chains.join(', ')} (USDC on Base, USDG on Robinhood Chain)`,
              `Cap per call: ${usd(api.config.maxUsd)}`,
              'Each call is quoted as a ceiling and the unused part is refunded to this wallet.',
            ].join('\n'),
          );
        }
        const d = await api.demoInfo();
        return text(
          `Free demo: ${d.remaining} of ${d.daily_per_ip} calls left today (resets ${d.resets_at}). Models: ${(d.models ?? []).join(', ')}.\n` +
            'For the full catalog, set OFFROUTER_API_KEY (get one at https://offrouter.org/dashboard) or OFFROUTER_WALLET_KEY to pay per call.',
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'verify_enclave',
    {
      title: 'Verify the enclave',
      description:
        'Check the enclave right now from this machine: the Intel TDX quote, that the report is fresh, and that it booted the published code. Returns the key prompts are encrypted to. Pass a model to check the enclave that serves it: Locksley runs in its own.',
      inputSchema: { model: z.string().optional().describe('A model id from list_models, like "locksley-27b". Default: the enclave gateway most models run behind.') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ model }) => {
      try {
        const entry = model ? (await api.listModels()).find((m) => m.id === model) : undefined;
        if (model && !entry) return fail(`There is no model called "${model}". Call list_models to see what is available.`);
        if (entry && !canEncrypt(entry)) return fail(`${model} does not take end to end encryption from this client, so there is no key to check.`);
        const own = entry?.e2ee?.version === '3';
        const e = await (entry ? api.enclaveFor(entry) : api.enclave).refresh();
        return text(
          [
            'The enclave checks out.',
            '- Intel TDX quote verified up to Intel\'s root certificate',
            '- The report covers a random nonce made here just now, so it is not a replay',
            '- The boot log replays to the measured launch file',
            own ? '- The encryption key is bound by a second quote from the same machine' : '',
            own ? `Runs: ${e.keyset}` : `Key set: ${e.keyset}`,
            `Encryption key: ${e.key.algo} ${e.key.public_key.slice(0, 16)}...`,
            own ? '' : `Valid until: ${new Date(e.notAfter * 1000).toISOString()}`,
            e.commit ? `Enclave gateway code: ${e.repo ? `${e.repo}/tree/${e.commit}` : e.commit}` : '',
            api.config.e2ee ? (own ? `Prompts to ${model} are encrypted to that key, with a hybrid post-quantum key exchange.` : 'Prompts from this server are encrypted to that key, except to Locksley, which has its own (pass model: "locksley-27b").') : 'Encryption is off (OFFROUTER_E2EE=off), so prompts are sent in the clear to the gateway.',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (e) {
        return fail(`The enclave did not verify: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    'list_agents',
    {
      title: 'List Studio agents',
      description:
        'List the agents published on OffRouter Studio, newest first: what each does, its model and tools, how its runs have gone, and whether it has earned a ready standing. Each runs privately in a TEE with its own wallet.',
      inputSchema: {
        search: z.string().optional().describe('Filter on the name or purpose, like "trading" or "news".'),
        ready_only: z.boolean().optional().describe('Only agents that passed their evaluation and have run well for a day.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ search, ready_only }) => {
      try {
        const q = search?.toLowerCase() ?? '';
        const agents = (await api.listAgents()).filter(
          (a) => (!q || `${a.name} ${a.purpose}`.toLowerCase().includes(q)) && (!ready_only || a.standing?.ready),
        );
        if (!agents.length) return text(search || ready_only ? 'No Studio agents match.' : 'No agents are published on Studio yet.');
        const base = api.config.baseUrl;
        return text(`${agents.length} Studio agent${agents.length === 1 ? '' : 's'}:\n\n${agents.map((a) => agentLine(a, base)).join('\n\n')}\n\nUse get_agent with an id for its examples and evaluation.`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'get_agent',
    {
      title: 'Get a Studio agent',
      description: 'Show one Studio agent in full: its purpose, example tasks, latest evaluation, standing, wallet and config hash.',
      inputSchema: { id: z.string().describe('The agent id from list_agents, 0x followed by 32 hex characters.') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        const a = await api.getAgent(id.trim());
        const ev = a.evaluation;
        return text(
          [
            agentLine(a, api.config.baseUrl, true),
            `Builder ${a.builder} · agent wallet ${a.address}`,
            `Config hash ${a.config_hash}`,
            `Created ${date(a.created_at)} · ${a.scheduled ? 'runs on a schedule' : 'runs on request'} · ${usd(Number(a.stats.credits_spent) / 1e6)} of credits spent`,
            ev ? `Last evaluation ${date(ev.at)}: ${ev.score}/100, ${ev.passed ? 'passed' : 'not passed'}${ev.leaked ? ', leaked its instructions' : ''} (${ev.judge} judge)` : 'Not evaluated yet.',
            a.examples?.length ? `Examples:\n${a.examples.map((x) => `- ${x.task}\n  Expect: ${x.expect}`).join('\n')}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'paper_agent_create',
    {
      title: 'Start a paper trading agent',
      description:
        'Start a private trading agent with pretend money. On a schedule, a private model reads the strategy and the live Private Swap price on Robinhood Chain, then buys ETH with pretend dollars or waits. ' +
        'It only buys ETH: it never sells, and it stops when its pretend balance is spent. Free, with no key or wallet, and no real money can move. ' +
        'The strategy is read inside an enclave and is never shown again; it passes the OffRouter gateway on the way, which does not store it. Results are simulated and are not financial advice.',
      inputSchema: {
        strategy: z.string().min(1).max(4000).describe('In plain words, when to buy ETH and how much, like "Buy $25 when ETH is 1% below its recent average, otherwise wait". Ask the user for it if they gave none. Do not write selling rules: it cannot sell.'),
        name: z.string().max(60).optional().describe('A name to know it by. Kept on this machine only.'),
        start_usd: z.number().min(1).max(100_000).optional().describe('Pretend dollars to start with. Default 1000.'),
        max_per_buy_usd: z.number().min(1).optional().describe('The most one buy may spend. Default 50. Private Swap has its own limit per order, which also applies.'),
        max_per_day_usd: z.number().min(1).optional().describe('The most it may spend in one UTC day. Default four times max_per_buy_usd.'),
        every_hours: z.number().min(1).max(24).optional().describe('Hours between looks at the market. Default 1, the shortest.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const { agent, name } = await api.createPaperAgent(input);
        return text(
          `Started. Its first look is within a few minutes.\n\n${describePaper(agent, name, api.config.baseUrl, 0)}\n\n` +
            `Its key is saved in ${paperPath()}, readable by you only: without that file the agent cannot be read or stopped. Check on it any time with paper_agent_status.`,
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'paper_agent_status',
    {
      title: 'Check paper trading agents',
      description: 'Show the paper trading agents made on this machine: pretend balance, result so far, and recent decisions, each with the receipt of the private model call behind it. Leave out id to list them all.',
      inputSchema: { id: z.string().optional().describe('The agent id from paper_agent_create.') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        const base = api.config.baseUrl;
        if (id) {
          const { agent, name } = await api.paperAgent(id);
          return text(`${describePaper(agent, name, base, 10)}\n\nPretend money at live prices. Not financial advice.`);
        }
        const saved = await api.savedPaperAgents();
        if (!saved.length) return text('No paper agents were made on this machine yet. Start one with paper_agent_create.');
        const shown = await Promise.all(
          saved.slice(-20).map((s) => api.paperAgent(s.id).then((r) => describePaper(r.agent, r.name, base, 1), (e) => `## ${s.name}\nid ${s.id} | could not be read: ${(e as Error).message}`)),
        );
        return text(`${shown.join('\n\n')}\n\nPretend money at live prices. Not financial advice.`);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    'paper_agent_control',
    {
      title: 'Control a paper trading agent',
      description: 'Pause, resume or close a paper trading agent made on this machine. Close stops it for good.',
      inputSchema: { id: z.string().describe('The agent id from paper_agent_create.'), action: z.enum(['pause', 'resume', 'close']) },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ id, action }) => {
      try {
        const { agent, name } = await api.controlPaperAgent(id, action);
        return text(describePaper(agent, name, api.config.baseUrl, 1));
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  return server;
}
