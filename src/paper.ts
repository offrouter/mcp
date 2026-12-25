// Paper trading agents: the same sealed strategy, private model and live Private Swap prices as a funded
// OffRouter trading agent, with a pretend balance. Nothing is signed, sent or paid for here.
//
// An agent only spends its dollars on ETH, a little at a time, when its strategy says so. It never sells.
//
// The key that reads and controls an agent is shown once by the API. It is kept in
// ~/.offrouter/paper-agents.json, readable by you only, and never put into a tool answer.
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storeDir } from './store.js';

export type PaperRun = { at: number; action: 'swap' | 'hold'; amount?: string; receipt?: string; note?: string; fill?: { amount_out: string } };

/** An agent as the API shows it to the holder of its key. Its strategy is never sent back. */
export type PaperAgent = {
  id: string;
  status: string;
  paper: { start: string; balance_in: string; balance_out: string; price?: number; price_at?: number };
  decimals_in: number;
  decimals_out: number;
  symbol_in?: string;
  symbol_out?: string;
  model: string;
  interval_sec: number;
  max_per_run: string;
  max_per_day: string;
  next_run_at?: number;
  waiting_for?: string;
  created_at: number;
  runs: PaperRun[];
};

export type PaperInput = { strategy: string; name?: string; start_usd?: number; max_per_buy_usd?: number; max_per_day_usd?: number; every_hours?: number };

/** The API's limit on a strategy. */
export const MAX_STRATEGY_BYTES = 4000;

export type SavedAgent = { id: string; key: string; name: string; baseUrl: string; createdAt: string };

export const paperPath = () => join(storeDir(), 'paper-agents.json');

/** The agents made on this machine. A file that is there but cannot be read is an error, never an empty list: it holds keys. */
export async function readPaperAgents(): Promise<SavedAgent[]> {
  let raw: string;
  try {
    raw = await readFile(paperPath(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {}
  if (!Array.isArray(list)) throw new Error(`${paperPath()} is not readable JSON. It holds your agents' keys, so it was left as it is.`);
  return list as SavedAgent[];
}

async function write(list: SavedAgent[]): Promise<void> {
  await mkdir(storeDir(), { recursive: true, mode: 0o700 });
  // Written beside it and moved into place, so a crash cannot leave half a file of keys.
  const tmp = `${paperPath()}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, paperPath());
}

let queue: Promise<unknown> = Promise.resolve();
/** Change the saved list, one change at a time. */
export function updatePaperAgents(change: (list: SavedAgent[]) => SavedAgent[]): Promise<void> {
  const next = queue.then(async () => write(change(await readPaperAgents())));
  queue = next.catch(() => {});
  return next;
}

/** Dollars to the token's atomic units, without floating point dust. */
export function toAtomic(amount: number, decimals: number): string {
  const [whole, frac = ''] = amount.toFixed(Math.min(decimals, 6)).split('.');
  return BigInt(whole + frac.padEnd(decimals, '0')).toString();
}

const units = (atomic: string, decimals: number) => Number(BigInt(atomic)) / 10 ** decimals;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

const NOTES: Record<string, string> = {
  daily_limit: 'daily limit reached',
  below_minimum: 'wanted less than the smallest order',
  paper_unfunded: 'model credit ran out on our side',
  desk_unavailable: 'no live price',
  model_failed: 'the model did not answer',
};

/** What the agent holds, valued at the price it last saw. */
export function paperValue(a: PaperAgent): { cash: number; held: number; start: number; total: number | null; changePct: number | null } {
  const cash = units(a.paper.balance_in, a.decimals_in);
  const held = units(a.paper.balance_out, a.decimals_out);
  const start = units(a.paper.start, a.decimals_in);
  // `price` is how much of the bought token one dollar gets.
  const total = held === 0 ? cash : a.paper.price ? cash + held / a.paper.price : null;
  return { cash, held, start, total, changePct: total == null || !start ? null : (total / start - 1) * 100 };
}

export function describePaper(a: PaperAgent, name: string, baseUrl: string, runs = 5): string {
  const v = paperValue(a);
  const coin = a.symbol_out ?? 'ETH';
  const spent = a.waiting_for === 'paper_spent';
  const lines = [
    `## ${name}`,
    `id ${a.id} | ${spent && a.status === 'active' ? 'finished: its pretend balance is spent' : a.status} | model ${a.model}`,
    `Pretend balance: ${money(v.cash)} cash + ${v.held.toFixed(5)} ${coin}` +
      (v.total == null ? '' : ` = ${money(v.total)} (${v.changePct! >= 0 ? '+' : ''}${v.changePct!.toFixed(2)}% on ${money(v.start)})`),
  ];
  if (a.paper.price && a.paper.price_at) lines.push(`Valued at ${money(1 / a.paper.price)} per ${coin}, the price it saw ${when(a.paper.price_at)}`);
  lines.push(`Limits: ${money(units(a.max_per_run, a.decimals_in))} a buy, ${money(units(a.max_per_day, a.decimals_in))} a day. Looks every ${+(a.interval_sec / 3600).toFixed(2)}h.`);
  if (a.status === 'active' && a.next_run_at && !spent) lines.push(`Next look: ${when(a.next_run_at)}`);
  if (runs && a.runs.length) {
    lines.push('Recent looks:');
    for (const r of a.runs.slice(0, runs)) {
      const what = r.action === 'swap' ? `bought ${r.fill ? units(r.fill.amount_out, a.decimals_out).toFixed(5) : '?'} ${coin} for ${money(units(r.amount ?? '0', a.decimals_in))}` : `held${r.note ? ` (${NOTES[r.note] ?? r.note.replace(/_/g, ' ')})` : ''}`;
      lines.push(`- ${when(r.at)}: ${what}${r.receipt ? ` · receipt ${baseUrl}/v1/private/receipts/${r.receipt}` : ''}`);
    }
  } else if (runs) lines.push('It has not looked at the market yet.');
  return lines.join('\n');
}
