import type { VaultLog } from "./activity";

/**
 * Smooth EPoS governor and delegator compensation, as an estimate for display (design:
 * governor workspace `output/smooth-epos-compensation-2026-11-04/README.md`). Settlement
 * rules (certified square-root bounds, micro-USDT floors, carries) are out of scope.
 *
 * Times are Unix seconds. Vault and owner keys are lower-case addresses.
 */

export const QUARTER_USDT = 343_000;
/** The shared reference H, in ONE, fixed for the year. */
export const REFERENCE_ONE = 50_000_000;

const at = (y: number, m: number, d: number, h = 0) => Date.UTC(y, m - 1, d, h) / 1000;

export const PROGRAM_START = at(2026, 9, 10, 14);
/** Signatures before this (through 2026-10-01 UTC) earn from the program start; later ones from their own time. */
export const SIGNING_GRACE_END = at(2026, 10, 2);

export interface Quarter {
  number: number;
  /** Included. */
  start: number;
  /** Excluded. */
  end: number;
}

export const QUARTERS: readonly Quarter[] = [
  { number: 1, start: PROGRAM_START, end: at(2026, 12, 10, 14) },
  { number: 2, start: at(2026, 12, 10, 14), end: at(2027, 3, 10, 14) },
  { number: 3, start: at(2027, 3, 10, 14), end: at(2027, 6, 10, 14) },
  { number: 4, start: at(2027, 6, 10, 14), end: at(2027, 9, 10, 14) },
];

export function quarterAt(time: number): Quarter | null {
  return QUARTERS.find((q) => q.start <= time && time < q.end) ?? null;
}

export function earnsFrom(firstSigned: number): number {
  return firstSigned < SIGNING_GRACE_END ? PROGRAM_START : firstSigned;
}

const ATTO = 10n ** 18n;

export function oneFromAtto(atto: bigint): number {
  return Number(atto / ATTO) + Number(atto % ATTO) / 1e18;
}

/** w = S / sqrt(S + H), with S in ONE. */
export function weight(depositsOne: number): number {
  return depositsOne > 0 ? depositsOne / Math.sqrt(depositsOne + REFERENCE_ONE) : 0;
}

/** Nonzero on-chain fee in basis points, else the validator's Harmony commission at the cutoff ("0.07"). */
export function feeFraction(feeBps: number, commissionRate: string): number {
  return feeBps > 0 ? feeBps / 10_000 : Number(commissionRate);
}

export function split(usdt: number, fee: number): { governor: number; delegators: number } {
  return { governor: fee * usdt, delegators: (1 - fee) * usdt };
}

/** A depositor's part of a vault allocation: (1 − f) · d / S · V. */
export function depositorPart(usdt: number, fee: number, held: bigint, deposits: bigint): number {
  return deposits > 0n && held > 0n ? (1 - fee) * (oneFromAtto(held) / oneFromAtto(deposits)) * usdt : 0;
}

// ---- Vault state from events --------------------------------------------------------------

export type Change =
  | { vault: string; kind: "credit"; owner: string; amount: bigint; fromReserve: boolean }
  /** `receiver` gets the tokens; absent means the owner. */
  | { vault: string; kind: "debit"; owner: string; amount: bigint; receiver?: string }
  | { vault: string; kind: "fee"; feeBps: number }
  | { vault: string; kind: "governor"; governor: string };

export type TimedChange = Change & { time: number };

/** A vault event from a read over several vaults. */
export type AddressedLog = VaultLog & { address: string };

/** Each `Deposit` credits `delegator`, each `Withdraw` debits `caller` (as `summarize` does), in chain order. */
export function changesFromLogs(logs: readonly AddressedLog[], reserve: string): (Change & { blockNumber: bigint })[] {
  const ordered = [...logs].sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );
  const reserveKey = reserve.toLowerCase();
  return ordered.map((log): Change & { blockNumber: bigint } => {
    const base = { vault: log.address.toLowerCase(), blockNumber: log.blockNumber };
    switch (log.eventName) {
      case "Deposit":
        return {
          ...base,
          kind: "credit",
          owner: log.args.delegator.toLowerCase(),
          amount: log.args.assets,
          fromReserve: log.args.caller.toLowerCase() === reserveKey,
        };
      case "Withdraw":
        return {
          ...base,
          kind: "debit",
          owner: log.args.caller.toLowerCase(),
          amount: log.args.assets,
          receiver: log.args.delegator.toLowerCase(),
        };
      case "FeeUpdated":
        return { ...base, kind: "fee", feeBps: log.args.newFeeBps };
      case "GovernorTransferred":
        return { ...base, kind: "governor", governor: log.args.next.toLowerCase() };
    }
  });
}

export interface VaultBook {
  /** Credited deposits: what `balanceOf` sums to. */
  credited: bigint;
  /** Everything the reserve has deposited, withdrawals not subtracted. */
  fromReserve: bigint;
  owners: Map<string, bigint>;
  feeBps: number;
  governor: string | null;
}

function emptyBook(): VaultBook {
  return { credited: 0n, fromReserve: 0n, owners: new Map(), feeBps: 0, governor: null };
}

function apply(book: VaultBook, c: Change): void {
  switch (c.kind) {
    case "credit":
      book.credited += c.amount;
      if (c.fromReserve) book.fromReserve += c.amount;
      book.owners.set(c.owner, (book.owners.get(c.owner) ?? 0n) + c.amount);
      break;
    case "debit":
      book.credited -= c.amount;
      book.owners.set(c.owner, (book.owners.get(c.owner) ?? 0n) - c.amount);
      break;
    case "fee":
      book.feeBps = c.feeBps;
      break;
    case "governor":
      book.governor = c.governor;
      break;
  }
}

/** Every vault's state after `changes`, applied in the given (chain) order. */
export function books(changes: readonly Change[]): Map<string, VaultBook> {
  const out = new Map<string, VaultBook>();
  for (const c of changes) {
    let book = out.get(c.vault);
    if (!book) out.set(c.vault, (book = emptyBook()));
    apply(book, c);
  }
  return out;
}

/**
 * The deposit counted for compensation: credited deposits, plus the vault's starting deposit
 * while the reserve has not credited it yet (counted once: funding replaces it).
 */
export function counted(book: VaultBook | undefined, starting: bigint): bigint {
  const credited = book?.credited ?? 0n;
  const waiting = starting - (book?.fromReserve ?? 0n);
  return credited + (waiting > 0n ? waiting : 0n);
}

// ---- Current rate --------------------------------------------------------------------------

export interface VaultNow {
  vault: string;
  /** Counted deposit S, atto-ONE. */
  deposits: bigint;
  eligible: boolean;
}

export interface VaultEstimate {
  weight: number;
  /** Share of the total eligible weight, 0 to 1. */
  share: number;
  /** USDT per quarter at current deposits, before the fee. */
  perQuarter: number;
  governor: number;
  delegators: number;
  /** What delegators earn per quarter per 1,000,000 ONE, after the fee; null for an empty vault. */
  perMillion: number | null;
  /** The account's depositor part per quarter, when a balance was given. */
  yours: number | null;
  deposits: bigint;
  held: bigint | null;
}

function totalWeight(vaults: readonly VaultNow[]): number {
  return vaults.reduce((sum, v) => sum + (v.eligible ? weight(oneFromAtto(v.deposits)) : 0), 0);
}

function estimateWith(total: number, now: VaultNow | undefined, fee: number, held: bigint | null): VaultEstimate {
  const deposits = now?.deposits ?? 0n;
  const w = now?.eligible ? weight(oneFromAtto(deposits)) : 0;
  const share = total > 0 ? w / total : 0;
  const perQuarter = QUARTER_USDT * share;
  const parts = split(perQuarter, fee);
  return {
    weight: w,
    share,
    perQuarter,
    ...parts,
    perMillion: deposits > 0n ? (parts.delegators * 1_000_000) / oneFromAtto(deposits) : null,
    yours: held === null ? null : depositorPart(perQuarter, fee, held, deposits),
    deposits,
    held,
  };
}

/** One vault's current rate, with every vault (including this one) at `vaults`. */
export function estimate(vaults: readonly VaultNow[], vault: string, fee: number, held?: bigint): VaultEstimate {
  return estimateWith(
    totalWeight(vaults),
    vaults.find((v) => v.vault === vault),
    fee,
    held ?? null,
  );
}

/**
 * The current rate if `delta` atto-ONE were deposited (positive) or withdrawn (negative) in
 * `vault`, every other vault unchanged. A withdrawal is capped at the account's balance when
 * one is given, else at the vault's deposits.
 */
export function whatIf(vaults: readonly VaultNow[], vault: string, fee: number, delta: bigint, held?: bigint): VaultEstimate {
  const current = vaults.find((v) => v.vault === vault);
  const deposits = current?.deposits ?? 0n;
  const floor = -(held ?? deposits);
  const applied = delta < floor ? floor : delta;
  const changed = vaults.map((v) => (v.vault === vault ? { ...v, deposits: v.deposits + applied } : v));
  return estimate(changed, vault, fee, held === undefined ? undefined : held + applied);
}

// ---- Quarter replay ------------------------------------------------------------------------

export interface AccrualInput {
  /** Every program vault's changes, in chain order. */
  changes: readonly TimedChange[];
  /** Program vault -> starting deposit (0 when it has none). Changes in other vaults are ignored. */
  starting: ReadonlyMap<string, bigint>;
  /** Program vaults with a signed agreement -> earning start. */
  earnsFrom: ReadonlyMap<string, number>;
  vault: string;
  /** The fee while `feeBps` is 0 or the vault is not deployed: the Harmony commission at the cutoff. */
  fallbackFee: number;
  /** Who governs before the deployment event sets the governor: the catalog's initial governor. */
  initialGovernor: string;
  /** Lower case; its planned starting deposit counts for it until funded, as far as the plan counts it. */
  account?: string;
  quarter: Quarter;
  /** Accrue over [quarter.start, min(until, quarter.end)). */
  until: number;
  /** What of each starting deposit counts before funding; by default every planned deposit in full. */
  plan?: StartingPlan;
}

export interface Accrual {
  from: number;
  to: number;
  /** The vault's allocation, before the fee. */
  vault: number;
  /** Fees by the governor of each period. */
  governors: Map<string, number>;
  delegators: number;
  account: number;
  /** Budget of periods without eligible weight, kept in reserve. */
  reserved: number;
}

// ---- Starting deposits before funding --------------------------------------------------------

/** ONE withdrawn and deposited again into a signed vault within this long counts as kept. */
export const TRANSIT = 7 * 86_400;

/** Each delegator's starting deposit, planned before its vault was funded, and how much of it counts. */
export interface StartingPlan {
  /** Vault -> the part of its starting deposit no reserve credit has funded yet; it counts in full. */
  untraced: Map<string, bigint>;
  /** A reserve credit that funds part of a starting deposit -> the part of it that counts before funding. */
  counts: Map<TimedChange, bigint>;
  /** Vault -> delegator -> its planned starting deposit and the part of it that counts. */
  planned: Map<string, Map<string, { planned: bigint; counted: bigint }>>;
}

/** Lowest running credited balance after each timestamp in [start, stop); `skip` amounts are left out. */
function lowest(seq: readonly TimedChange[], start: number, stop: number, skip?: Map<TimedChange, bigint>): bigint {
  let balance = 0n;
  let low: bigint | null = null;
  let i = 0;
  while (i < seq.length && seq[i].time < stop) {
    const t = seq[i].time;
    while (i < seq.length && seq[i].time === t) {
      const c = seq[i++];
      const amount = c.kind === "credit" || c.kind === "debit" ? c.amount - (skip?.get(c) ?? 0n) : 0n;
      balance += c.kind === "credit" ? amount : c.kind === "debit" ? -amount : 0n;
    }
    if (t >= start) low = low === null || balance < low ? balance : low;
  }
  return low !== null && low > 0n ? low : 0n;
}

/**
 * Who planned the starting deposits and what of each counts before funding.
 *
 * A vault's starting deposit is funded by the reserve's first credits to it, in chain order, up to
 * that amount; each such credit names a delegator's planned deposit. Without `kept`, every planned
 * deposit counts in full. With `kept`, one counts only up to the lowest amount its delegator kept
 * across the signed vaults from its funding until `kept.end`: the delegator's own address plus any
 * address that received withdrawals only from it and planned nothing itself; ONE withdrawn and
 * deposited again (not by the reserve) within TRANSIT counts as kept. What the delegator kept beyond
 * each vault's own lowest balance tops up the vaults it left, in proportion to what each is short.
 */
export function startingPlan(
  changes: readonly TimedChange[],
  starting: ReadonlyMap<string, bigint>,
  kept?: { signed: ReadonlySet<string>; end: number },
): StartingPlan {
  const ordered = changes
    .map((c, i) => ({ c, i }))
    .sort((a, b) => a.c.time - b.c.time || a.i - b.i)
    .map(({ c }) => c);
  const index = new Map(ordered.map((c, i) => [c, i]));
  const rows: { c: TimedChange; vault: string; owner: string; part: bigint }[] = [];
  const untraced = new Map<string, bigint>();
  const planned = new Map<string, Map<string, { planned: bigint; counted: bigint }>>();
  const fundedAt = new Map<string, number>();
  for (const [vault, amount] of starting) {
    let room = amount;
    for (const c of ordered) {
      if (room <= 0n) break;
      if (c.vault !== vault || c.kind !== "credit" || !c.fromReserve) continue;
      const part = c.amount < room ? c.amount : room;
      room -= part;
      rows.push({ c, vault, owner: c.owner, part });
      let owners = planned.get(vault);
      if (!owners) planned.set(vault, (owners = new Map()));
      const entry = owners.get(c.owner) ?? { planned: 0n, counted: 0n };
      entry.planned += part;
      entry.counted = entry.planned;
      owners.set(c.owner, entry);
      const key = `${vault}:${c.owner}`;
      fundedAt.set(key, Math.max(fundedAt.get(key) ?? 0, c.time));
    }
    untraced.set(vault, room);
  }

  if (kept) {
    const byOwner = new Map<string, TimedChange[]>();
    const add = (key: string, c: TimedChange) => {
      const list = byOwner.get(key);
      if (list) list.push(c);
      else byOwner.set(key, [c]);
    };
    for (const c of ordered) if (c.kind === "credit" || c.kind === "debit") add(`${c.vault}:${c.owner}`, c);
    for (const [vault, owners] of planned) {
      for (const [owner, entry] of owners) {
        const lowIn = lowest(byOwner.get(`${vault}:${owner}`) ?? [], fundedAt.get(`${vault}:${owner}`)!, kept.end);
        entry.counted = lowIn < entry.planned ? lowIn : entry.planned;
      }
    }

    const planners = new Set([...planned.values()].flatMap((owners) => [...owners.keys()]));
    const senders = new Map<string, Set<string>>();
    for (const c of ordered) {
      if (c.kind !== "debit" || !c.receiver || c.receiver === c.owner) continue;
      let s = senders.get(c.receiver);
      if (!s) senders.set(c.receiver, (s = new Set()));
      s.add(c.owner);
    }
    const holders = new Map<string, string[]>();
    for (const [receiver, s] of senders) {
      if (s.size !== 1 || planners.has(receiver)) continue;
      const sender = [...s][0];
      holders.set(sender, [...(holders.get(sender) ?? []), receiver]);
    }
    const held = new Map<string, TimedChange[]>();
    for (const c of ordered) {
      if ((c.kind !== "credit" && c.kind !== "debit") || !kept.signed.has(c.vault)) continue;
      const list = held.get(c.owner);
      if (list) list.push(c);
      else held.set(c.owner, [c]);
    }
    const vaultsOf = new Map<string, string[]>();
    for (const [vault, owners] of planned) for (const owner of owners.keys()) vaultsOf.set(owner, [...(vaultsOf.get(owner) ?? []), vault]);

    for (const [owner, vaults] of vaultsOf) {
      const start = Math.max(...vaults.map((v) => fundedAt.get(`${v}:${owner}`)!));
      const seq = [owner, ...(holders.get(owner) ?? [])]
        .flatMap((a) => held.get(a) ?? [])
        .sort((a, b) => a.time - b.time || index.get(a)! - index.get(b)!);
      const skip = new Map<TimedChange, bigint>();
      const credits = seq.filter((c) => c.kind === "credit" && !c.fromReserve);
      const left = new Map(credits.map((c) => [c, c.kind === "credit" ? c.amount : 0n]));
      for (const d of seq) {
        if (d.kind !== "debit") continue;
        let need = d.amount;
        for (const c of credits) {
          if (need === 0n || c.time > d.time + TRANSIT) break;
          const room = left.get(c)!;
          if (room > 0n && (c.time > d.time || (c.time === d.time && index.get(c)! > index.get(d)!))) {
            const m = room < need ? room : need;
            left.set(c, room - m);
            need -= m;
            skip.set(c, (skip.get(c) ?? 0n) + m);
            skip.set(d, (skip.get(d) ?? 0n) + m);
          }
        }
      }
      const inProgram = lowest(seq, start, kept.end, skip);
      const own = vaults.filter((v) => kept.signed.has(v)).map((v) => planned.get(v)!.get(owner)!);
      const extra = inProgram - own.reduce((sum, e) => sum + e.counted, 0n);
      const totalShort = own.reduce((sum, e) => sum + (e.planned - e.counted), 0n);
      if (extra > 0n && totalShort > 0n) {
        for (const e of own) {
          const short = e.planned - e.counted;
          if (short === 0n) continue;
          const topUp = (extra * short) / totalShort;
          e.counted += topUp < short ? topUp : short;
        }
      }
    }
  }

  const counts = new Map<TimedChange, bigint>();
  const remaining = new Map<string, bigint>();
  for (const [vault, owners] of planned) for (const [owner, e] of owners) remaining.set(`${vault}:${owner}`, e.counted);
  for (const row of rows) {
    const key = `${row.vault}:${row.owner}`;
    const left = remaining.get(key)!;
    const part = row.part < left ? row.part : left;
    remaining.set(key, left - part);
    counts.set(row.c, part);
  }
  return { untraced, counts, planned };
}

/**
 * Splits the quarter at every change (any vault's balance, an earning start, this vault's fee or
 * governor) and adds each period's allocation. Changes with the same timestamp apply together.
 */
export function accrue(input: AccrualInput): Accrual {
  const { quarter, vault, account } = input;
  const from = quarter.start;
  const to = Math.max(from, Math.min(input.until, quarter.end));
  const length = quarter.end - quarter.start;
  const changes = input.changes
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => input.starting.has(c.vault))
    .sort((a, b) => a.c.time - b.c.time || a.i - b.i)
    .map(({ c }) => c);
  const plan = input.plan ?? startingPlan(changes, input.starting);
  // Starting deposit still counted before funding, per vault: what no credit has funded yet plus the
  // counted parts of the funding credits not applied yet.
  const waiting = new Map(plan.untraced);
  for (const [c, part] of plan.counts) waiting.set(c.vault, (waiting.get(c.vault) ?? 0n) + part);
  let mine = 0n;
  if (account) for (const [c, part] of plan.counts) if (c.vault === vault && c.kind === "credit" && c.owner === account) mine += part;
  const state = new Map<string, VaultBook>();
  const weights = new Map<string, number>();
  const book = (v: string) => {
    let b = state.get(v);
    if (!b) state.set(v, (b = emptyBook()));
    return b;
  };
  const deposits = (v: string) => (state.get(v)?.credited ?? 0n) + (waiting.get(v) ?? 0n);
  const reweigh = (v: string, t: number) => {
    const start = input.earnsFrom.get(v);
    const eligible = start !== undefined && start <= t;
    weights.set(v, eligible ? weight(oneFromAtto(deposits(v))) : 0);
  };
  for (const v of input.starting.keys()) reweigh(v, from);

  const out: Accrual = { from, to, vault: 0, governors: new Map(), delegators: 0, account: 0, reserved: 0 };
  const starts = [...new Set(input.earnsFrom.values())].filter((t) => t > from && t < to).sort((a, b) => a - b);
  let next = 0;
  let nextStart = 0;
  let t = from;
  for (;;) {
    const touched = new Set<string>();
    while (next < changes.length && changes[next].time <= t) {
      const c = changes[next];
      apply(book(c.vault), c);
      const part = plan.counts.get(c);
      if (part !== undefined) {
        waiting.set(c.vault, waiting.get(c.vault)! - part);
        if (c.vault === vault && c.kind === "credit" && c.owner === account) mine -= part;
      }
      touched.add(c.vault);
      next++;
    }
    while (nextStart < starts.length && starts[nextStart] <= t) nextStart++;
    for (const [v, start] of input.earnsFrom) if (start === t) touched.add(v);
    for (const v of touched) reweigh(v, t);
    if (t >= to) break;

    const end = Math.min(to, next < changes.length ? changes[next].time : to, nextStart < starts.length ? starts[nextStart] : to);
    const budget = (QUARTER_USDT * (end - t)) / length;
    let total = 0;
    for (const w of weights.values()) total += w;
    if (total === 0) {
      out.reserved += budget;
    } else {
      const allocation = (budget * (weights.get(vault) ?? 0)) / total;
      if (allocation > 0) {
        const b = book(vault);
        const fee = b.feeBps > 0 ? b.feeBps / 10_000 : input.fallbackFee;
        out.vault += allocation;
        const governor = b.governor ?? input.initialGovernor.toLowerCase();
        out.governors.set(governor, (out.governors.get(governor) ?? 0) + fee * allocation);
        out.delegators += (1 - fee) * allocation;
        if (account) {
          out.account += depositorPart(allocation, fee, (b.owners.get(account) ?? 0n) + mine, deposits(vault));
        }
      }
    }
    t = end;
  }
  return out;
}

export interface QuarterTotal {
  vault: number;
  governors: Map<string, number>;
  delegators: number;
  account: number;
}

/** The quarter so far plus the rest of it at the current rate, with the rest of the fee to the current governor. */
export function projectQuarter(soFar: Accrual, now: VaultEstimate, quarter: Quarter, governor: string | null): QuarterTotal {
  const rest = Math.max(0, quarter.end - soFar.to) / (quarter.end - quarter.start);
  const governors = new Map(soFar.governors);
  const key = governor?.toLowerCase() ?? "";
  if (now.governor > 0) governors.set(key, (governors.get(key) ?? 0) + rest * now.governor);
  return {
    vault: soFar.vault + rest * now.perQuarter,
    governors,
    delegators: soFar.delegators + rest * now.delegators,
    account: soFar.account + rest * (now.yours ?? 0),
  };
}

// ---- Display -------------------------------------------------------------------------------

/** "≈ 10,290" from 1,000 up, "≈ 950.00" below. */
export function formatUsdt(usdt: number): string {
  const whole = Math.abs(usdt) >= 1_000;
  return `≈ ${usdt.toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 })}`;
}

export function formatShare(share: number): string {
  return `${(share * 100).toFixed(2)}%`;
}

export function formatWeight(w: number): string {
  return Math.round(w).toLocaleString("en-US");
}
