// Client side of end-to-end encryption to the enclave. It encrypts the content
// of each message to a key that the enclave's attestation report vouches for,
// and decrypts the answer with a throwaway key made for that one request. The
// OffRouter gateway in the middle only ever sees ciphertext.
//
// This file is just the cryptography. It trusts whatever key it is given, so
// only hand it a key from a report you verified yourself (see attest.ts).
//
// Wire format is "E2EE v2" from the enclave gateway. For every encrypted
// field: a fresh ephemeral key, ECDH with the recipient's key, HKDF-SHA256 to
// an AES-256-GCM key, and the field's position in the request bound in as
// associated data:
//   hex( ephemeral_public_key || nonce (12) || ciphertext || tag (16) )
// Locksley runs in OffRouter's own enclave and takes "E2EE v3" instead, whose key
// exchange is hybrid post-quantum: see encryptHybrid.
import { x25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';

/** An entry of `e2ee_public_keys` in the attestation report's key set. */
export type ServiceKey = { key_id?: string; algo: string; public_key: string };

export class E2eeError extends Error {}
/** The request itself cannot be encrypted whole, so it was never sent. */
export class UnsealableError extends E2eeError {
  readonly status = 400;
  readonly code = 'e2ee_unsupported_param';
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
function unhex(text: string): Uint8Array {
  const s = text.replace(/^0x/, '');
  if (s.length % 2 || !/^[0-9a-fA-F]*$/.test(s)) throw new E2eeError('not hex');
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
}
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

type Suite = {
  algo: string;
  info: string;
  /** Bytes of a public key as it sits at the front of a ciphertext. */
  publicLength: number;
  keypair(): { secret: Uint8Array; public: Uint8Array };
  /** The ECDH secret that goes into the key derivation. */
  shared(secret: Uint8Array, peer: Uint8Array): Uint8Array;
  /** A public key as published, in the form `shared` takes. */
  parse(publicKey: string): Uint8Array;
};

const SUITES: Suite[] = [
  {
    algo: 'x25519-aes-256-gcm-hkdf-sha256',
    info: 'aci.e2ee.v2.x25519',
    publicLength: 32,
    keypair() {
      const secret = x25519.utils.randomPrivateKey();
      return { secret, public: x25519.getPublicKey(secret) };
    },
    shared: (secret, peer) => x25519.getSharedSecret(secret, peer),
    parse(publicKey) {
      const bytes = unhex(publicKey);
      if (bytes.length !== 32) throw new E2eeError('an X25519 public key is 32 bytes');
      return bytes;
    },
  },
  {
    algo: 'secp256k1-aes-256-gcm-hkdf-sha256',
    info: 'aci.e2ee.v2.secp256k1',
    publicLength: 65,
    keypair() {
      const secret = secp256k1.utils.randomPrivateKey();
      return { secret, public: secp256k1.getPublicKey(secret, false) };
    },
    // The x coordinate of the shared point.
    shared: (secret, peer) => secp256k1.getSharedSecret(secret, peer, false).slice(1, 33),
    parse(publicKey) {
      const bytes = unhex(publicKey);
      // 64 bytes is the same key without its 0x04 prefix.
      if (bytes.length === 64) return Uint8Array.from([4, ...bytes]);
      if (bytes.length !== 65 || bytes[0] !== 4) throw new E2eeError('a secp256k1 public key is 65 bytes, uncompressed');
      return bytes;
    },
  },
];

/** The key to encrypt to, out of the ones a report offers: X25519 when it is there. Null when none is usable. */
export function chooseKey(keys: ServiceKey[] | undefined | null): ServiceKey | null {
  for (const suite of SUITES) {
    const key = keys?.find((k) => k?.algo === suite.algo && typeof k.public_key === 'string');
    if (key) return key;
  }
  return null;
}

const aesKey = (suite: Suite, shared: Uint8Array, usage: 'encrypt' | 'decrypt') =>
  crypto.subtle.importKey('raw', Uint8Array.from(hkdf(sha256, shared, undefined, suite.info, 32)), 'AES-GCM', false, [usage]);

async function seal(suite: Suite, recipient: Uint8Array, plaintext: string, aad: string): Promise<string> {
  const ephemeral = suite.keypair();
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(suite, suite.shared(ephemeral.secret, recipient), 'encrypt');
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8.encode(aad) }, key, utf8.encode(plaintext)));
  return hex(Uint8Array.from([...ephemeral.public, ...nonce, ...sealed]));
}

async function open(suite: Suite, secret: Uint8Array, ciphertext: string, aad: string): Promise<string> {
  const bytes = unhex(ciphertext);
  if (bytes.length < suite.publicLength + 12 + 16) throw new E2eeError('too short to be a ciphertext');
  const ephemeral = bytes.slice(0, suite.publicLength);
  const nonce = bytes.slice(suite.publicLength, suite.publicLength + 12);
  const key = await aesKey(suite, suite.shared(secret, ephemeral), 'decrypt');
  return text.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8.encode(aad) }, key, bytes.slice(suite.publicLength + 12)));
}

// The associated data is canonical JSON (RFC 8785). For these values that is JSON.stringify with the members in
// alphabetical order, which is the order they are written in here.
const requestAad = (algo: string, field: string, model: string, nonce: string, ts: number) => JSON.stringify({ algo, field, model, nonce, purpose: 'aci.e2ee.request.v2', ts });
const responseAad = (algo: string, field: string, id: string, model: string, nonce: string, ts: number) => JSON.stringify({ algo, field, id, model, nonce, purpose: 'aci.e2ee.response.v2', ts });

// What the enclave encrypts in an answer, under `choices.{i}.message` or `choices.{i}.delta`.
const ANSWER_FIELDS = ['content', 'reasoning', 'reasoning_content'];

export type Session = {
  /** The request to send: the same body, with the content of every message encrypted. */
  body: any;
  /** The encryption headers to send with it. */
  headers: Record<string, string>;
  /** Did the enclave say it encrypted the answer? If not, do not read the answer as one: it was not made from your messages. */
  applied(headers: Headers | { get(name: string): string | null }): boolean;
  /** A whole (non-streamed) completion, with its encrypted fields opened. Throws E2eeError if one does not open. */
  decryptCompletion<T = any>(completion: T): Promise<T>;
  /** One streamed chunk, with its encrypted fields opened. Chunks with nothing encrypted come back as they are. */
  decryptChunk<T = any>(chunk: T): Promise<T>;
};

/** Open the encrypted fields of every choice in an answer or a streamed chunk. */
async function openChoicesWith(response: any, part: 'message' | 'delta', openField: (value: unknown, field: string, id: unknown) => Promise<unknown>): Promise<any> {
  if (!response || !Array.isArray(response.choices)) return response;
  const choices = await Promise.all(
    response.choices.map(async (choice: any) => {
      const inner = choice?.[part];
      if (!inner || typeof inner !== 'object') return choice;
      const opened = { ...inner };
      // The field path names the choice by its own index, which a stream carries on each chunk.
      const index = Number.isInteger(choice.index) ? choice.index : response.choices.indexOf(choice);
      for (const name of ANSWER_FIELDS) if (name in inner) opened[name] = await openField(inner[name], `choices.${index}.${part}.${name}`, response.id);
      return { ...choice, [part]: opened };
    }),
  );
  return { ...response, choices };
}

/**
 * Encrypt a chat request to the enclave.
 *
 * `key` is the enclave's key, from a verified attestation report. `model` is
 * the model's name as the enclave knows it (`e2ee.model` in GET /v1/models):
 * every ciphertext is bound to it, so a request encrypted for one model cannot
 * be served by another. `body.model` stays the id you would normally send.
 *
 * What is encrypted: the `content` of every message, as a string or as a
 * whole array of parts. What is not: the model, `max_tokens` and the other
 * settings, tool definitions, and the arguments of tool calls.
 *
 * A session is for one request. To retry, encrypt again: the enclave takes
 * each nonce once.
 */
export async function encryptRequest(body: any, opts: { key: ServiceKey; model: string; now?: number }): Promise<Session> {
  if (opts.key?.algo === HYBRID_ALGO) return encryptHybrid(body, opts);
  const suite = SUITES.find((s) => s.algo === opts.key?.algo);
  if (!suite) throw new E2eeError(`no support for the key type ${JSON.stringify(opts.key?.algo)}`);
  if (!body || !Array.isArray(body.messages)) throw new E2eeError('`messages` is required');
  if (typeof opts.model !== 'string' || !opts.model) throw new E2eeError('the model\'s `e2ee.model` name is required');
  const service = suite.parse(opts.key.public_key);
  const client = suite.keypair();
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const ts = Math.floor((opts.now ?? Date.now()) / 1000);

  let sealedAny = false;
  const messages = await Promise.all(
    body.messages.map(async (m: any, i: number) => {
      if (!m || m.content == null) return m;
      // An array of parts is encrypted whole, as its JSON.
      const plaintext = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      sealedAny = true;
      return { ...m, content: await seal(suite, service, plaintext, requestAad(suite.algo, `messages.${i}.content`, opts.model, nonce, ts)) };
    }),
  );
  if (!sealedAny) throw new E2eeError('no message has any content to encrypt');

  const openField = async (value: unknown, field: string, id: unknown): Promise<unknown> => {
    if (typeof value !== 'string' || value === '') return value;
    try {
      return await open(suite, client.secret, value, responseAad(suite.algo, field, typeof id === 'string' ? id : '', opts.model, nonce, ts));
    } catch {
      throw new E2eeError(`the answer's ${field} did not decrypt with this request's key: it was not made by the enclave for this request`);
    }
  };
  return {
    body: { ...body, messages },
    headers: {
      'X-E2EE-Version': '2',
      'X-Client-Pub-Key': hex(client.public),
      'X-Model-Pub-Key': hex(service),
      'X-E2EE-Nonce': nonce,
      'X-E2EE-Timestamp': String(ts),
    },
    applied: (headers) => headers.get('x-e2ee-applied') === 'true',
    decryptCompletion: (completion) => openChoicesWith(completion, 'message', openField),
    decryptChunk: (chunk) => openChoicesWith(chunk, 'delta', openField),
  };
}

export type WebSession = {
  body: { request: string };
  headers: Record<string, string>;
  /** The answer, opened. Throws E2eeError if it was not sealed by the enclave for this request. */
  open<T = any>(answer: { id: string; response: string }): Promise<T>;
};

/**
 * Encrypt a private web search or fetch to the gateway enclave's web key (GET /v1/web, checked by web.ts).
 * The whole request is one field, `request`, and the answer one field, `response`; the route
 * (`web-search` or `web-fetch`) is bound in where a model name would be, so one cannot be replayed as the other.
 */
export async function encryptWebRequest(request: unknown, opts: { publicKey: string; model: 'web-search' | 'web-fetch'; now?: number }): Promise<WebSession> {
  const suite = SUITES[0];
  const service = suite.parse(opts.publicKey);
  const client = suite.keypair();
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const ts = Math.floor((opts.now ?? Date.now()) / 1000);
  const ciphertext = await seal(suite, service, JSON.stringify(request), requestAad(suite.algo, 'request', opts.model, nonce, ts));
  return {
    body: { request: ciphertext },
    headers: { 'X-E2EE-Version': '2', 'X-Client-Pub-Key': hex(client.public), 'X-Model-Pub-Key': hex(service), 'X-E2EE-Nonce': nonce, 'X-E2EE-Timestamp': String(ts) },
    async open(answer) {
      if (typeof answer?.response !== 'string' || typeof answer?.id !== 'string') throw new E2eeError('the answer is not encrypted: it was not made by the enclave for this request');
      let plain: string;
      try {
        plain = await open(suite, client.secret, answer.response, responseAad(suite.algo, 'response', answer.id, opts.model, nonce, ts));
      } catch {
        throw new E2eeError('the answer did not decrypt with this request\'s key: it was not made by the enclave for this request');
      }
      return JSON.parse(plain);
    },
  };
}

// E2EE v3 for private web search and fetch: the key exchange is hybrid post-quantum, X-Wing
// (ML-KEM-768 + X25519), so a request or answer recorded today cannot be opened later by breaking X25519
// alone. One encapsulation per request; HKDF-SHA256 turns its shared secret into an AES-256-GCM key for
// the request and one for the answer. Must match gateway/src/sealed.ts.
//   request:  hex( x-wing ciphertext (1120) || nonce (12) || ciphertext || tag (16) )
//   response: hex( nonce (12) || ciphertext || tag (16) )
export const HYBRID_ALGO = 'xwing-aes-256-gcm-hkdf-sha256';

/** A hybrid key's id: sha256 of its public key, in hex. Sent as X-Model-Pub-Key. */
export const hybridKeyId = (publicKey: string) => hex(sha256(unhex(publicKey)));

const gcmKey = (shared: Uint8Array, info: string) => crypto.subtle.importKey('raw', Uint8Array.from(hkdf(sha256, shared, undefined, info, 32)), 'AES-GCM', false, ['encrypt', 'decrypt']);

/**
 * Like encryptWebRequest, to the gateway enclave's hybrid key (`e2ee_hybrid` at GET /v1/web, checked by web.ts).
 * `hybridPublicKey` is the whole X-Wing public key, hex (1216 bytes).
 */
export async function encryptWebRequestHybrid(request: unknown, opts: { hybridPublicKey: string; model: 'web-search' | 'web-fetch'; now?: number }): Promise<WebSession> {
  const pub = unhex(opts.hybridPublicKey);
  if (pub.length !== 1216) throw new E2eeError('an X-Wing public key is 1216 bytes');
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const ts = Math.floor((opts.now ?? Date.now()) / 1000);
  const { cipherText, sharedSecret } = xwing.encapsulate(pub);
  const reqKey = await gcmKey(sharedSecret, 'aci.e2ee.v3.xwing.request');
  const resKey = await gcmKey(sharedSecret, 'aci.e2ee.v3.xwing.response');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = JSON.stringify({ algo: HYBRID_ALGO, field: 'request', model: opts.model, nonce, purpose: 'aci.e2ee.request.v3', ts });
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, reqKey, utf8.encode(JSON.stringify(request))));
  return {
    body: { request: hex(Uint8Array.from([...cipherText, ...iv, ...sealed])) },
    headers: { 'X-E2EE-Version': '3', 'X-Model-Pub-Key': hybridKeyId(opts.hybridPublicKey), 'X-E2EE-Nonce': nonce, 'X-E2EE-Timestamp': String(ts) },
    async open(answer) {
      if (typeof answer?.response !== 'string' || typeof answer?.id !== 'string') throw new E2eeError('the answer is not encrypted: it was not made by the enclave for this request');
      let plain: string;
      try {
        const bytes = unhex(answer.response);
        if (bytes.length < 12 + 16) throw new Error('short');
        const raad = JSON.stringify({ algo: HYBRID_ALGO, field: 'response', id: answer.id, model: opts.model, nonce, purpose: 'aci.e2ee.response.v3', ts });
        plain = text.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: utf8.encode(raad) }, resKey, bytes.slice(12)));
      } catch {
        throw new E2eeError('the answer did not decrypt with this request\'s key: it was not made by the enclave for this request');
      }
      return JSON.parse(plain);
    },
  };
}

// What a v3 chat cannot carry: it would travel outside the sealed fields, so the enclave refuses it.
const UNSEALABLE = ['tools', 'tool_choice', 'functions', 'function_call', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'echo'];

/**
 * E2EE v3 for a chat (Locksley): one X-Wing encapsulation per request, HKDF-SHA256 to a key for the
 * request and one for the answer, and per field
 *   hex( nonce (12) || ciphertext || tag (16) )
 * What is encrypted is the same as in v2. Tool definitions and tool calls are refused here, before
 * anything is sent or paid for, because the enclave refuses them.
 * `fixed` is only for the test vectors.
 */
export async function encryptHybrid(
  body: any,
  opts: { key: ServiceKey; model: string; now?: number; fixed?: { rand: Uint8Array; nonce: string; ivs: Uint8Array[] } },
): Promise<Session> {
  if (!body || !Array.isArray(body.messages)) throw new E2eeError('`messages` is required');
  if (typeof opts.model !== 'string' || !opts.model) throw new E2eeError('the model\'s `e2ee.model` name is required');
  const refused = UNSEALABLE.filter((p) => body[p] != null && body[p] !== false);
  if (body.messages.some((m: any) => Array.isArray(m?.tool_calls) && m.tool_calls.length)) refused.push('tool calls in messages');
  if (refused.length) throw new UnsealableError(`An encrypted request to ${opts.model} cannot carry ${refused.join(', ')}: they would travel outside the encrypted fields. Use another model for this.`);
  const pub = unhex(opts.key.public_key);
  if (pub.length !== 1216) throw new E2eeError('an X-Wing public key is 1216 bytes');
  // The key's id is its hash: computed here, never taken on trust.
  const keyId = hybridKeyId(opts.key.public_key);
  if (opts.key.key_id && opts.key.key_id.toLowerCase() !== keyId) throw new E2eeError('the key_id is not the sha256 of this public key');

  const { cipherText, sharedSecret } = xwing.encapsulate(pub, opts.fixed?.rand);
  const reqKey = await gcmKey(sharedSecret, 'aci.e2ee.v3.xwing.request');
  const resKey = await gcmKey(sharedSecret, 'aci.e2ee.v3.xwing.response');
  const nonce = opts.fixed?.nonce ?? hex(crypto.getRandomValues(new Uint8Array(32)));
  const ts = Math.floor((opts.now ?? Date.now()) / 1000);

  let sealed = 0;
  const messages: any[] = [];
  for (const [i, m] of body.messages.entries()) {
    if (!m || m.content == null) {
      messages.push(m);
      continue;
    }
    const plaintext = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    const iv = Uint8Array.from(opts.fixed?.ivs[sealed] ?? crypto.getRandomValues(new Uint8Array(12)));
    const aad = JSON.stringify({ algo: HYBRID_ALGO, field: `messages.${i}.content`, model: opts.model, nonce, purpose: 'aci.e2ee.request.v3', ts });
    const bytes = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, reqKey, utf8.encode(plaintext)));
    messages.push({ ...m, content: hex(iv) + hex(bytes) });
    sealed++;
  }
  if (!sealed) throw new E2eeError('no message has any content to encrypt');

  const openField = async (value: unknown, field: string, id: unknown): Promise<unknown> => {
    if (typeof value !== 'string' || value === '') return value;
    try {
      const bytes = unhex(value);
      if (bytes.length < 12 + 16) throw new Error('short');
      const aad = JSON.stringify({ algo: HYBRID_ALGO, field, id: typeof id === 'string' ? id : '', model: opts.model, nonce, purpose: 'aci.e2ee.response.v3', ts });
      return text.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: utf8.encode(aad) }, resKey, bytes.slice(12)));
    } catch {
      throw new E2eeError(`the answer's ${field} did not decrypt with this request's key: it was not made by the enclave for this request`);
    }
  };

  return {
    body: { ...body, messages },
    headers: { 'X-E2EE-Version': '3', 'X-Model-Pub-Key': keyId, 'X-E2EE-Encap': hex(cipherText), 'X-E2EE-Nonce': nonce, 'X-E2EE-Timestamp': String(ts) },
    applied: (headers) => headers.get('x-e2ee-applied') === 'true' && headers.get('x-e2ee-version') === '3',
    decryptCompletion: (completion) => openChoicesWith(completion, 'message', openField),
    decryptChunk: (chunk) => openChoicesWith(chunk, 'delta', openField),
  };
}

/** The enclave's side, for tests and for anything that plays the enclave: open a request field, seal an answer field. */
export const enclave = {
  openRequestField(algo: string, secret: Uint8Array, ciphertext: string, field: string, model: string, nonce: string, ts: number) {
    const suite = SUITES.find((s) => s.algo === algo)!;
    return open(suite, secret, ciphertext, requestAad(algo, field, model, nonce, ts));
  },
  sealAnswerField(algo: string, clientPublic: string, plaintext: string, field: string, id: string, model: string, nonce: string, ts: number) {
    const suite = SUITES.find((s) => s.algo === algo)!;
    return seal(suite, suite.parse(clientPublic), plaintext, responseAad(algo, field, id, model, nonce, ts));
  },
  keypair(algo: string) {
    const pair = SUITES.find((s) => s.algo === algo)!.keypair();
    return { secret: pair.secret, public: hex(pair.public) };
  },
  requestAad,
  responseAad,
};
