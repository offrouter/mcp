# OffRouter MCP

[![OffRouter MCP on Glama](https://glama.ai/mcp/servers/offrouter/mcp/badge)](https://glama.ai/mcp/servers/offrouter/mcp)

An MCP server for [OffRouter](https://offrouter.org), private inference for agents.

Sealed models on OffRouter run inside a GPU TEE (Intel TDX plus an NVIDIA confidential GPU), and every answer from one comes back with a signed receipt. A few models are shielded instead: an outside host can read the prompt but is not told who sent it, and there is no receipt. `list_models` marks them, and this server refuses to send to them while encryption is on. OffRouter does not cache or log prompts. This server goes one step further: it encrypts your prompt on your own machine, to a key the enclave proves it holds, before anything goes over the network. OffRouter's gateway sits in the middle and only ever sees ciphertext.

That is the main reason to run this locally instead of using the hosted endpoint at `https://offrouter.org/mcp`. A remote MCP server has to read your prompt to build the request. This one never sends it in the clear.

## Quick start

You don't need an account to try it. With no configuration it uses OffRouter's free demo (a few chat models, a limited number of calls a day).

**Claude Code**

```bash
claude mcp add offrouter -- npx -y @offrouter/mcp
```

**Claude Desktop, Cursor, Windsurf and other clients**

```json
{
  "mcpServers": {
    "offrouter": {
      "command": "npx",
      "args": ["-y", "@offrouter/mcp"],
      "env": {
        "OFFROUTER_API_KEY": "off_sk_..."
      }
    }
  }
}
```

Then ask your agent something like "use offrouter to verify the enclave" or "ask deepseek-v4.1-flash on offrouter to review this contract".

**Nothing to install.** If you'd rather not run anything locally, add the hosted server at `https://offrouter.org/mcp` with your key as an `Authorization: Bearer off_sk_...` header. It has the same models, but your prompt reaches the gateway in the clear, and it can't pay per call from a wallet.

## Private mode for coding agents

Private mode runs your coding agent's own model calls through OffRouter. A small proxy on your machine speaks the OpenAI API. Before any request leaves your machine, it encrypts every message in the conversation to the enclave: your prompts, the system prompt, and the files the agent reads. The gateway in between only ever sees ciphertext.

```bash
npx -y @offrouter/mcp init     # check your key, pick a model, set up your agents
npx -y @offrouter/mcp proxy    # run it while you code
```

`init` saves your key to `~/.offrouter/config.json`, which only you can read, so it isn't copied into every agent's config. Agents point at `http://127.0.0.1:7402/v1` with the placeholder key `offrouter-private-mode`.

| Agent | Setup |
| --- | --- |
| OpenCode | `init` adds an "OffRouter (private mode)" provider to `~/.config/opencode/opencode.json` and keeps a backup |
| Codex CLI, Continue, Cline, Roo Code, Kilo Code, Aider | `init` prints the exact settings to paste |
| Any OpenAI-compatible tool | Set the base URL to `http://127.0.0.1:7402/v1` |
| Cursor, Claude Code | Not supported. Cursor sends model calls through its own servers, and Claude Code speaks Anthropic's API. Add the MCP server instead (see the quick start above) |

`GET /v1/models` on the proxy lists only models that support end to end encryption. A request for any other model is refused rather than sent in the clear. Every response carries `x-offrouter-private-mode: e2ee`, along with the charge and receipt headers.

**What private mode encrypts:** the content of every message, including tool results, so files your agent opens and command output it reads are sealed.

**What it doesn't encrypt:** tool definitions, the arguments of tool calls (so code the model writes through an edit tool), the model name and settings. The enclave protocol (E2EE v2) leaves these in the clear. Locksley uses E2EE v3, which refuses tools instead, so it can't run a coding agent through the proxy. They reach the gateway readable and are still served in the TEE with nothing stored. As with the MCP server, the gateway also sees sizes, timing, your IP and who paid.

The proxy only answers clients on this machine. It listens on 127.0.0.1, rejects any other `Host`, and only accepts JSON. Any local program can still spend through it while it runs, so stop it when you're done. Private mode needs a prepaid key or `OFFROUTER_WALLET_KEY`; the free demo can't run a coding agent. When paying from a wallet, long coding contexts can exceed the default $0.10 cap per call, so raise `OFFROUTER_MAX_USD`.

## Three ways to pay

Pick one by setting an environment variable. If you set both, the key is used.

| Setup | How it pays | Good for |
| --- | --- | --- |
| nothing | Free demo, a few chat models with a daily limit (`account` shows what is left) | Trying it out |
| `OFFROUTER_API_KEY` | A prepaid key, billed per token | Everyday use |
| `OFFROUTER_WALLET_KEY` | Pay per call with x402 from your own wallet | Agents that hold their own funds |

**Prepaid key.** Sign in with a wallet at [offrouter.org/dashboard](https://offrouter.org/dashboard), fund a key, and copy the `off_sk_...` value. Each call is charged the exact token cost.

**Wallet.** Every call is paid on its own with a signed USDC transfer on Base, or USDG on Robinhood Chain. The private key stays in this process and is only used to sign the payment. OffRouter quotes each call as a ceiling (your whole input plus `max_tokens` of output) and refunds the unused part to the same wallet afterwards. This server won't sign anything above `OFFROUTER_MAX_USD`, whatever the server asks for. Use a dedicated wallet with a small balance, not your main one.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `OFFROUTER_API_KEY` | | Prepaid key, starts with `off_sk_` |
| `OFFROUTER_WALLET_KEY` | | Private key of a wallet to pay per call from |
| `OFFROUTER_MAX_USD` | `0.10` | Most a single wallet payment can be, in USD |
| `OFFROUTER_NETWORK` | both | Only pay on `base` or only on `robinhood` |
| `OFFROUTER_MAX_TOKENS` | `2048` | Output budget when the agent doesn't set one |
| `OFFROUTER_E2EE` | `on` | Set to `off` to send prompts to the gateway in the clear |
| `OFFROUTER_IMAGE_DIR` | a temp folder | Where `generate_image` saves its images |
| `OFFROUTER_BASE_URL` | `https://offrouter.org` | API to talk to |

## Tools

- **list_models** lists the chat models with context length and price per million tokens (and which ones read images), then the image, speech to text, embedding and rerank models with their prices.
- **ask** sends a prompt to one model and returns the answer, what it cost, and a link to its signed receipt. Add up to 4 `images` (local paths, URLs or data URLs; PNG, JPEG, WebP or GIF, up to 8 MB each) for a model that reads them, like `gemma-4-31b` or `kimi-k3`. Images are read on your machine and encrypted with the prompt, so the gateway never sees them; a URL is downloaded here first. Images need a key or a wallet.
- **generate_image** makes 1 to 4 images from a text prompt on a private image model (like `flux-2-klein`), priced per image. The images come back inline and are saved as files. Image models don't take end to end encryption yet, so the prompt reaches the gateway in the clear; it's still served in the TEE and nothing is stored. Needs a key or a wallet.
- **web_search** searches the web from inside an OffRouter enclave, so the search engine sees the enclave and never your machine, IP or account. Emails, keys, card numbers and the like are taken out of the query before it leaves. The query and the results are encrypted end to end to a key the enclave's Intel TDX quote vouches for, checked on your machine first. $0.008 a search. Needs a key or a wallet.
- **web_fetch** reads a page as clean text the same way: the site sees the enclave, with no cookies or referrer, and the URL and page are encrypted end to end. $0.002 a page. Needs a key or a wallet.
- **transcribe_audio** turns a recording into text on a private speech model (`whisper-large-v3` or `voxtral-small-24b`), priced per minute, from a local file or a URL up to 25 MB. Ask for `timestamps` to get timed segments. Audio isn't end to end encrypted: it reaches the gateway in the clear on its way to the TEE, and nothing is kept. Needs a key or a wallet.
- **embed** turns up to 256 texts into vectors on a private embedding model, saves them to a JSON file, and shows how similar the texts are to each other. Not end to end encrypted. Needs a key or a wallet.
- **rerank** orders up to 100 documents by how well they answer a query, with a score each, on a private rerank model. Not end to end encrypted. Needs a key or a wallet.
- **compare** runs the same prompt on 2 to 4 models in parallel, so you can see the answers and costs side by side. It takes `images` too.
- **account** shows the key balance and recent spend, the wallet address and cap, or what's left on the demo.
- **verify_enclave** checks the enclave from your machine right now and shows the key your prompts are encrypted to. Pass `model: "locksley-27b"` to check Locksley's own enclave.
- **list_agents** lists the agents published on [OffRouter Studio](https://offrouter.org/studio): what each does, its model, how its runs have gone and whether it has a ready standing. Filter by a search term or to ready agents only.
- **get_agent** shows one Studio agent in full: its example tasks, latest evaluation, wallet and config hash.
- **paper_agent_create** starts a private trading agent with pretend money. See below.
- **paper_agent_status** shows the paper agents made on this machine: balance, result so far and recent decisions, each with a receipt.
- **paper_agent_control** pauses, resumes or closes one.

The same calls are on the client, `listAgents()` and `getAgent(id)`, and need no key or wallet: the Studio directory is public.

## Paper trading agents

Ask your agent: "Start a paper trading agent with $1,000 that buys $25 of ETH when it is 1% below its recent average."

On a schedule, a private model reads your strategy and the live [Private Swap](https://offrouter.org/swap) price on Robinhood Chain, then buys ETH with pretend dollars or waits. It is free, needs no key or wallet, and cannot move real money.

- **It only buys ETH.** It never sells, and it stops when its pretend balance is spent.
- **It looks at most once an hour.** You set the most it may spend per buy and per day. Private Swap's own limit per order applies too.
- **Your strategy is read inside an enclave** and is never sent back. On the way there it passes OffRouter's gateway, which does not store or log it. It is not end to end encrypted.
- **Its key stays on your machine**, in `~/.offrouter/paper-agents.json`, readable by you only. Keep that file: without it you cannot check on the agent or stop it.
- **A model makes the decisions**, so it can misread a strategy. Check its recent looks with `paper_agent_status`.
- **Places are limited.** Close agents you are done with.

Results are simulated: a real order can fill at a different price. None of this is financial advice.

## How the encryption works

Before the first call, the server fetches an attestation report for a random nonce it just generated and checks it with the enclave gateway's reference verifier:

1. The Intel TDX quote verifies all the way up to Intel's root certificate.
2. The report covers our nonce, so it was made just now and is not a replay, and it binds the enclave's key set.
3. The boot log replays to the measured launch file, which pins the open source [enclave gateway](https://github.com/Dstack-TEE/private-ai-gateway) at a specific commit.

If any of these fail, nothing is sent. If they pass, each message is encrypted to the enclave's X25519 key (HKDF-SHA256, then AES-256-GCM, with a fresh ephemeral key for every field). Each ciphertext is bound to the request's nonce and timestamp and to the model, so it can't be replayed or redirected to a different model. The answer comes back encrypted to a one-time key this server made for that request, and it's decrypted here. If the answer doesn't decrypt, it wasn't made by the enclave for your request, and the server throws it away.

The verified key is cached until shortly before it expires. If the enclave rejects a request, usually because its key rotated, the server checks the enclave again and retries once.

**Locksley** runs in OffRouter's own enclave, so it has its own report and key. The server checks that report the same way, plus a second Intel TDX quote that ties the encryption key to the same machine and launch file. Messages are then encrypted with a hybrid post-quantum key exchange (X-Wing: ML-KEM-768 with X25519). Encrypted Locksley requests can't carry tools, so Locksley answers without its live lookups. Set `OFFROUTER_E2EE=off` if you need those, and the prompt then reaches the gateway in the clear.

Models marked `no e2ee` in `list_models` can't be encrypted from this client. The server refuses to send to them while encryption is on.

## What stays visible

To be clear about what this does and doesn't hide:

- The gateway can't read your messages, the images you attach, or the answers.
- Audio for `transcribe_audio`, texts for `embed` and `rerank`, and prompts for `generate_image` are not end to end encrypted yet: the gateway passes them to the TEE in the clear, and doesn't keep them.
- The gateway still sees which model you picked, settings like `max_tokens` and `temperature`, the size of the ciphertext, the token counts the enclave reports, timing, your IP address, and who paid.
- With a wallet, the payment itself is a normal onchain transfer, so it's public.
- Your MCP client (Claude, Cursor and so on) sees the prompt and the answer, because that's where they come from and go to. This server protects the hop from your machine to the model.

## Development

```bash
npm install
npm test
npm run build
OFFROUTER_API_KEY=off_sk_... npm run dev
```

Requires Node 20 or newer.

## License

MIT
