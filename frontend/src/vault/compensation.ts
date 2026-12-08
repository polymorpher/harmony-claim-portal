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
  | { vault: string; kind: "debit"; owner: string; amount: bigint }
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
        return { ...base, kind: "debit", owner: log.args.caller.toLowerCase(), amount: log.args.assets };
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
  /** Lower case. Its reserve credits that fund the starting deposit count from the program start. */
  account?: string;
  quarter: Quarter;
  /** Accrue over [quarter.start, min(until, quarter.end)). */
  until: number;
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

/**
 * The account's reserve credits that fund `vault`'s starting deposit: the reserve's first credits
 * to the vault, in chain order, up to the starting deposit. Like the starting deposit itself, they
 * count from the program start.
 */
function startingCredits(changes: readonly TimedChange[], vault: string, starting: bigint, account: string): Map<TimedChange, bigint> {
  const out = new Map<TimedChange, bigint>();
  let room = starting;
  for (const c of changes) {
    if (room <= 0n) break;
    if (c.vault !== vault || c.kind !== "credit" || !c.fromReserve) continue;
    const part = c.amount < room ? c.amount : room;
    room -= part;
    if (c.owner === account) out.set(c, part);
  }
  return out;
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
  const funding = account ? startingCredits(changes, vault, input.starting.get(vault) ?? 0n, account) : new Map<TimedChange, bigint>();
  let unfunded = [...funding.values()].reduce((sum, part) => sum + part, 0n);
  const state = new Map<string, VaultBook>();
  const weights = new Map<string, number>();
  const book = (v: string) => {
    let b = state.get(v);
    if (!b) state.set(v, (b = emptyBook()));
    return b;
  };
  const reweigh = (v: string, t: number) => {
    const start = input.earnsFrom.get(v);
    const eligible = start !== undefined && start <= t;
    weights.set(v, eligible ? weight(oneFromAtto(counted(state.get(v), input.starting.get(v) ?? 0n))) : 0);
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
      apply(book(changes[next].vault), changes[next]);
      unfunded -= funding.get(changes[next]) ?? 0n;
      touched.add(changes[next].vault);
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
          const held = (b.owners.get(account) ?? 0n) + unfunded;
          out.account += depositorPart(allocation, fee, held, counted(b, input.starting.get(vault) ?? 0n));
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
