// Finds the enclave's encryption key without taking the gateway's word for it.
//
// We ask for an attestation report that covers a random nonce we just made up,
// then check it with the enclave gateway's reference verifier: the Intel TDX
// quote has to verify up to Intel's root, the report has to cover our nonce
// and the key set, and the boot log has to replay to the measured launch file.
// Only then do we use a key from it. A key from a report that fails any of
// those could belong to anyone, including the gateway.
import { verifyComposeMeasurement, verifyQuote, verifyReportBinding } from '@phala/aci-verifier';
import type { AttestationReport } from '@phala/aci-verifier';
import { getCollateralAndVerify } from '@phala/dcap-qvl';
import { createHash, randomBytes } from 'node:crypto';
import { chooseKey, HYBRID_ALGO, hybridKeyId, type ServiceKey } from './e2ee.js';

export type Enclave = {
  key: ServiceKey;
  /** Digest of the key set the hardware report vouches for. */
  keyset: string;
  /** Unix seconds after which the key set should not be used. */
  notAfter: number;
  /** Commit of the open source enclave gateway, when the measured launch file pins one. */
  commit: string | null;
  repo: string | null;
  verifiedAt: number;
};

const failed = (checks: { name: string; ok: boolean; detail?: string }[]) =>
  checks
    .filter((c) => !c.ok)
    .map((c) => c.detail || c.name)
    .join('; ');

export class AttestationError extends Error {}

export async function verifyEnclave(baseUrl: string): Promise<Enclave> {
  const nonce = randomBytes(32).toString('hex');
  const res = await fetch(`${baseUrl}/v1/private/attestation?nonce=${nonce}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new AttestationError(`the attestation endpoint answered ${res.status}`);
  const report = (await res.json()) as AttestationReport;

  const quote = await verifyQuote(report);
  if (!quote.ok) throw new AttestationError(`the hardware quote did not verify: ${quote.detail || 'no reason given'}`);

  const binding = await verifyReportBinding(report, nonce);
  if (!binding.ok || !binding.keyset || !binding.workloadKeysetDigest) {
    throw new AttestationError(`the report does not cover our nonce and key set: ${failed(binding.checks) || 'no key set bound'}`);
  }

  const code = await verifyComposeMeasurement(report);
  if (!code.ok) throw new AttestationError(`the boot measurement does not match: ${failed(code.checks) || 'no reason given'}`);

  const keyset = binding.keyset;
  if (keyset.not_after * 1000 < Date.now()) throw new AttestationError('the key set has expired');

  const key = chooseKey(keyset.e2ee_public_keys);
  if (!key) throw new AttestationError('the enclave offers no encryption key this client supports');

  const src = report.attestation.source_provenance as { repo_url?: unknown; repo_commit?: unknown } | undefined;
  const commit = typeof src?.repo_commit === 'string' && /^[0-9a-f]{40}$/.test(src.repo_commit) ? src.repo_commit : null;
  const compose = String((report.attestation.evidence as Record<string, unknown>)?.app_compose ?? '');
  const pinned = commit && compose.includes(commit) ? commit : null;
  const repo = typeof src?.repo_url === 'string' ? (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(?=\.git$|$)/.exec(src.repo_url)?.[0] ?? null) : null;

  return { key, keyset: binding.workloadKeysetDigest, notAfter: keyset.not_after, commit: pinned, repo, verifiedAt: Date.now() };
}

/** How long a checked v3 key is used before it is checked again. Its report carries no expiry of its own. */
const HYBRID_TTL_SEC = 10 * 60;

/**
 * The key of a model that runs in OffRouter's own enclave (Locksley), which takes E2EE v3. Its report is
 * a different kind from the one above, so it has its own checks, all made here:
 *   1. the enclave's TDX quote verifies up to Intel's root, for its signing key and our nonce;
 *   2. a second quote verifies the same way, for the encryption key and our nonce;
 *   3. both come from the same machine, booted from the same launch file;
 *   4. the boot log replays to that launch file, and it runs the encryption sidecar, pinned by digest;
 *   5. the key's id is the sha256 of the key, and it is for the model we asked about.
 */
export async function verifyHybridEnclave(baseUrl: string, model: string, e2eeModel = model): Promise<Enclave> {
  const nonce = randomBytes(32).toString('hex');
  const res = await fetch(`${baseUrl}/v1/private/attestation?model=${encodeURIComponent(model)}&nonce=${nonce}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new AttestationError(`the attestation endpoint answered ${res.status}`);
  const r = (await res.json()) as Record<string, any>;
  return checkHybridReport(r, nonce, e2eeModel);
}

type Td = { mrTd: Uint8Array; rtMr0: Uint8Array; rtMr1: Uint8Array; rtMr2: Uint8Array; rtMr3: Uint8Array; reportData: Uint8Array };
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function intelQuote(quote: unknown, what: string): Promise<Td> {
  const raw = String(quote ?? '').toLowerCase().replace(/^0x/, '');
  if (!raw || raw.length % 2 || !/^[0-9a-f]+$/.test(raw)) throw new AttestationError(`the report has no ${what} quote`);
  let td: Td | null | undefined;
  try {
    const v: any = await getCollateralAndVerify(new Uint8Array(Buffer.from(raw, 'hex')));
    td = v.report?.asTd10?.();
  } catch (e) {
    throw new AttestationError(`the ${what} quote did not verify: ${(e as Error)?.message || e}`);
  }
  if (!td) throw new AttestationError(`the ${what} quote is not a TDX report`);
  return td;
}

/** The checks of verifyHybridEnclave, on a report already fetched for `nonce`. */
export async function checkHybridReport(r: Record<string, any>, nonce: string, e2eeModel: string): Promise<Enclave> {
  const h = (r.e2ee_hybrid ?? {}) as Record<string, any>;
  if (h.version !== '3' || h.algo !== HYBRID_ALGO) throw new AttestationError('the report offers no E2EE v3 key');
  if (h.model !== e2eeModel) throw new AttestationError('the encryption key is for another model');
  const publicKey = String(h.public_key ?? '').toLowerCase();
  const keyId = String(h.key_id ?? '').toLowerCase();
  if (!/^[0-9a-f]{2432}$/.test(publicKey) || hybridKeyId(publicKey) !== keyId) throw new AttestationError('the key id is not the sha256 of the encryption key');

  const [proxy, key] = await Promise.all([intelQuote(r.intel_quote, 'enclave'), intelQuote(h.intel_quote, 'encryption key')]);
  const signer = String(r.signing_address ?? '').toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(signer) || hexOf(proxy.reportData) !== signer + '0'.repeat(24) + nonce) throw new AttestationError('the enclave quote does not cover its signing key and our nonce');
  if (hexOf(key.reportData) !== keyId + nonce) throw new AttestationError('the key quote does not cover this key and our nonce');
  for (const m of ['mrTd', 'rtMr0', 'rtMr1', 'rtMr2', 'rtMr3'] as const) {
    if (hexOf(proxy[m]) !== hexOf(key[m])) throw new AttestationError(`the key quote is from another machine or launch file (${m} differs)`);
  }

  const tcb = (r.info?.tcb_info ?? {}) as Record<string, any>;
  const compose = typeof tcb.app_compose === 'string' ? tcb.app_compose : '';
  // The docker-compose file sits inside the launch file's JSON.
  const services = (() => {
    try {
      return String(JSON.parse(compose).docker_compose_file ?? '');
    } catch {
      return '';
    }
  })();
  const log = Array.isArray(tcb.event_log) ? JSON.stringify(tcb.event_log) : String(tcb.event_log ?? '[]');
  const code = await verifyComposeMeasurement({
    attestation: { tee_type: 'tdx', evidence: { quote: String(r.intel_quote).toLowerCase(), app_compose: compose, event_log: log } },
  } as unknown as AttestationReport);
  if (!code.ok) throw new AttestationError(`the boot measurement does not match: ${failed(code.checks) || 'no reason given'}`);
  if (!/^\s*image: docker\.io\/offrouter\/locksley-e2ee@sha256:[0-9a-f]{64}\b/m.test(services)) throw new AttestationError('the measured launch file does not run the encryption sidecar');

  return {
    key: { key_id: keyId, algo: HYBRID_ALGO, public_key: publicKey },
    keyset: `launch file ${createHash('sha256').update(compose).digest('hex')}`,
    notAfter: Math.floor(Date.now() / 1000) + HYBRID_TTL_SEC,
    commit: null,
    repo: null,
    verifiedAt: Date.now(),
  };
}

/**
 * Keeps one verified enclave key around so we don't re-run the full check on
 * every call. It is dropped when the key set is close to expiring, or when the
 * enclave rejects a request (which usually means the key rotated).
 */
export class EnclaveCache {
  private current: Promise<Enclave> | null = null;

  constructor(private baseUrl: string, private verify: (baseUrl: string) => Promise<Enclave> = verifyEnclave) {}

  get(): Promise<Enclave> {
    if (this.current) {
      return this.current.then((e) => (e.notAfter * 1000 - Date.now() > 60_000 ? e : this.refresh()));
    }
    return this.refresh();
  }

  refresh(): Promise<Enclave> {
    const next = this.verify(this.baseUrl);
    this.current = next;
    // A failed check should not stick around and poison later calls.
    next.catch(() => {
      if (this.current === next) this.current = null;
    });
    return next;
  }
}
